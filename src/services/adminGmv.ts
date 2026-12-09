import { adminSql } from "../dbAdmin";

// Keeps admin_daily_gmv in step with transactions. The trigger from migration 030 queues every
// (store, day) a write touched; syncGmv() recomputes exactly those days from transactions, using
// the existing (tenant_id, timestamp) index. Recomputing (rather than adding deltas) means a
// missed or repeated run can never leave a wrong total behind.
//
// Nothing runs on a timer: the dashboard calls POST /v1/admin/gmv/sync when it wants fresh
// numbers, so the server does no GMV work while nobody is looking.

const BATCH_SIZE = 2000;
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

/**
 * Works through the queue for at most `budgetMs`, so one request never runs long; whatever is
 * left is reported as `remaining` and the dashboard simply asks again.
 * `busy` = another sync (second tab, backfill script) holds the lock right now.
 */
export const syncGmv = async (budgetMs = 3000) => {
  const started = Date.now();
  let consumed = 0;
  let busy = false;
  while (Date.now() - started < budgetMs) {
    const n = await processGmvDirtyBatch();
    consumed += n;
    if (n === 0) {
      const [q] = (await adminSql`SELECT EXISTS (SELECT 1 FROM admin_gmv_dirty) AS any`) as unknown as { any: boolean }[];
      busy = Boolean(q?.any);
      break;
    }
    if (n < BATCH_SIZE) break;
  }
  const [r] = (await adminSql`SELECT count(*)::int AS c FROM admin_gmv_dirty`) as unknown as { c: number }[];
  return { consumed, remaining: r?.c ?? 0, busy };
};

/** Queues every day a store has sales on (or has a stale rollup row for). syncGmv() does the rest. */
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
