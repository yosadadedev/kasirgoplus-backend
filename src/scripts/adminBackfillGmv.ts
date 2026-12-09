// One-off after migration 030: fills admin_daily_gmv from existing transactions.
//   bun run admin:backfill-gmv
//   bun run admin:backfill-gmv -- --sleep-ms 200     (gentler on a busy server)
//
// It does not write GMV itself. Per store it queues every day that has sales, then drains the
// queue with the same job the backend runs every minute (one runner at a time, via an advisory
// lock). So a sale made while this runs can never be overwritten by an older total, and it is
// safe to run while the app is live and safe to re-run.
import { adminSql } from "../dbAdmin";
import { processGmvDirtyBatch, queueTenantRecalc } from "../services/adminGmv";

const args = process.argv.slice(2);
const sleepIdx = args.indexOf("--sleep-ms");
const sleepMs = sleepIdx >= 0 ? Math.max(0, Number(args[sleepIdx + 1]) || 0) : 50;

const drain = async () => {
  let total = 0;
  for (;;) {
    const consumed = await processGmvDirtyBatch(1000);
    total += consumed;
    if (consumed === 0) {
      const [q] = (await adminSql`SELECT count(*)::int AS c FROM admin_gmv_dirty`) as unknown as { c: number }[];
      // 0 consumed with a non-empty queue = the backend's own job holds the lock right now.
      if (!q?.c) return total;
      await Bun.sleep(1000);
      continue;
    }
    if (sleepMs) await Bun.sleep(sleepMs);
  }
};

const tenants = (await adminSql`SELECT id FROM tenants ORDER BY created_at`) as unknown as { id: string }[];
console.log(`Backfill GMV untuk ${tenants.length} toko...`);
const started = Date.now();

let done = 0;
let queuedDays = 0;
for (const t of tenants) {
  queuedDays += await adminSql.begin(async (tx: any) => {
    await tx`SET LOCAL statement_timeout = '60s'`;
    return queueTenantRecalc(tx, t.id);
  });
  done++;
  // Drain as we go so the queue never grows large.
  if (done % 20 === 0 || done === tenants.length) {
    await drain();
    console.log(`  ${done}/${tenants.length} toko, ${queuedDays} hari-toko dihitung`);
  }
}
await drain();

const [sum] = (await adminSql`
  SELECT count(*)::int AS rows, COALESCE(SUM(gmv), 0)::text AS gmv FROM admin_daily_gmv
`) as unknown as { rows: number; gmv: string }[];
console.log(`Selesai dalam ${((Date.now() - started) / 1000).toFixed(1)} detik. ${sum?.rows} baris, total GMV ${sum?.gmv}.`);
await adminSql.end({ timeout: 5 });
