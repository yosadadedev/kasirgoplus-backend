import { adminSql } from "../dbAdmin";

// Keeps admin_daily_gmv in step with transactions. The trigger from migration 030 queues every
// (store, day) a write touched; this job recomputes exactly those days from transactions, using
// the existing (tenant_id, timestamp) index. Recomputing (rather than adding deltas) means a
// missed or repeated run can never leave a wrong total behind.

const RUN_INTERVAL_MS = 60 * 1000;
const BATCH_SIZE = 2000;
const MAX_BATCHES_PER_RUN = 20;
// Arbitrary constant for pg_try_advisory_xact_lock: only one runner at a time, even with replicas.
const LOCK_KEY = 730_300_301;

export const GMV_TIMEZONE = "Asia/Jakarta";

/** One batch. Returns how many queued entries it consumed (0 = queue empty or another runner busy). */
export const processGmvDirtyBatch = async (batchSize = BATCH_SIZE) => {
  return adminSql.begin(async (tx: any) => {
    await tx`SET LOCAL statement_timeout = '30s'`;
    const [lock] = (await tx`SELECT pg_try_advisory_xact_lock(${LOCK_KEY}) AS ok`) as { ok: boolean }[];
    if (!lock?.ok) return 0;

    // One statement, one snapshot: an entry queued by a transaction that commits after this
    // snapshot is not deleted here, so the next batch picks it up.
    const [row] = (await tx`
      WITH picked AS (
        DELETE FROM admin_gmv_dirty
        WHERE id IN (SELECT id FROM admin_gmv_dirty ORDER BY id LIMIT ${batchSize})
        RETURNING tenant_id, day
      ),
      pairs AS (
        SELECT DISTINCT tenant_id, day FROM picked
      ),
      agg AS (
        SELECT
          p.tenant_id,
          p.day,
          COALESCE(SUM(t.total), 0)::bigint AS gmv,
          COUNT(t.id)::int AS tx_count
        FROM pairs p
        LEFT JOIN transactions t
          ON t.tenant_id = p.tenant_id
          AND t."timestamp" >= (p.day::timestamp AT TIME ZONE ${GMV_TIMEZONE})
          AND t."timestamp" < ((p.day + 1)::timestamp AT TIME ZONE ${GMV_TIMEZONE})
          AND t.deleted_at IS NULL
        GROUP BY p.tenant_id, p.day
      ),
      removed AS (
        DELETE FROM admin_daily_gmv g
        USING agg
        WHERE g.tenant_id = agg.tenant_id AND g.day = agg.day AND agg.tx_count = 0
        RETURNING 1
      ),
      upserted AS (
        INSERT INTO admin_daily_gmv (tenant_id, day, gmv, tx_count, updated_at)
        SELECT tenant_id, day, gmv, tx_count, now() FROM agg WHERE tx_count > 0
        ON CONFLICT (tenant_id, day) DO UPDATE
          SET gmv = EXCLUDED.gmv, tx_count = EXCLUDED.tx_count, updated_at = now()
        RETURNING 1
      )
      SELECT
        (SELECT count(*) FROM picked)::int AS consumed,
        (SELECT count(*) FROM removed)::int AS removed,
        (SELECT count(*) FROM upserted)::int AS upserted
    `) as { consumed: number; removed: number; upserted: number }[];
    return row?.consumed ?? 0;
  });
};

export const drainGmvDirty = async () => {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
    const consumed = await processGmvDirtyBatch();
    total += consumed;
    if (consumed < BATCH_SIZE) break;
  }
  return total;
};

/** Queues every day a store has sales on (or has a stale rollup row for). The job does the rest. */
export const queueTenantRecalc = async (tx: any, tenantId: string) => {
  const [row] = (await tx`
    WITH days AS (
      SELECT DISTINCT ("timestamp" AT TIME ZONE ${GMV_TIMEZONE})::date AS day
      FROM transactions
      WHERE tenant_id = ${tenantId}
      UNION
      SELECT day FROM admin_daily_gmv WHERE tenant_id = ${tenantId}
    ),
    ins AS (
      INSERT INTO admin_gmv_dirty (tenant_id, day)
      SELECT ${tenantId}::uuid, day FROM days
      RETURNING 1
    )
    SELECT count(*)::int AS queued FROM ins
  `) as { queued: number }[];
  return row?.queued ?? 0;
};

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let missingTableLogged = false;

/** Never throws: a failure is logged and retried on the next tick. The POS never waits on this. */
export const startAdminGmvScheduler = () => {
  if (timer) return;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const consumed = await drainGmvDirty();
      if (consumed > 0) console.info("[admin-gmv]", { consumed });
      missingTableLogged = false;
    } catch (error: any) {
      // Before migration 030 runs the tables don't exist yet: say so once, not every minute.
      if (error?.code === "42P01") {
        if (!missingTableLogged) console.warn("[admin-gmv] tables missing; run migrations (030)");
        missingTableLogged = true;
      } else {
        console.error("[admin-gmv] run failed", error);
      }
    } finally {
      running = false;
    }
  };
  setTimeout(() => void run(), 15_000);
  timer = setInterval(() => void run(), RUN_INTERVAL_MS);
};
