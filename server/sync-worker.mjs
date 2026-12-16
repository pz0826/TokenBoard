import { closeDb, getDb } from './db.mjs';
import { materializeMenubarSnapshot } from './menubar.mjs';
import { compressExistingPricingSnapshots } from './pricing.mjs';
import { runSync } from './sync.mjs';

const args = new Set(process.argv.slice(2));
const forceFull = args.has('--full');
const refreshPricing = args.has('--refresh-pricing');
const menubarOnly = args.has('--menubar-only');
const compact = args.has('--compact');

try {
  const db = getDb();

  if (compact) {
    const before = db.prepare('SELECT COUNT(*) as calls, COALESCE(SUM(cost_usd), 0) as cost FROM calls').get();
    const comp = compressExistingPricingSnapshots(db);
    materializeMenubarSnapshot(db);
    db.exec('VACUUM;');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const after = db.prepare('SELECT COUNT(*) as calls, COALESCE(SUM(cost_usd), 0) as cost FROM calls').get();
    closeDb({ truncateWal: false });
    process.stdout.write(JSON.stringify({ ok: true, mode: 'compact', comp, before, after }) + '\n');
    process.exit(0);
  }

  if (menubarOnly) {
    const snap = materializeMenubarSnapshot(db);
    closeDb({ truncateWal: false });
    process.stdout.write(
      JSON.stringify({
        ok: true,
        mode: 'menubar-only',
        todayDate: snap.todayDate,
        todayTokens: snap.today.tokens,
        todayCostUsd: snap.today.costUsd,
      }) + '\n'
    );
    process.exit(0);
  }

  const status = await runSync({ forceFull, refreshPricing });
  // Ensure menubar_snapshot exists even if runSync was skipped due to concurrent lock
  if (status?.skipped) {
    materializeMenubarSnapshot(db);
  }
  closeDb({ truncateWal: false });
  process.stdout.write(JSON.stringify({ ok: true, mode: 'sync', ...status }) + '\n');
  process.exit(0);
} catch (err) {
  closeDb({ truncateWal: false });
  process.stderr.write(`[sync-worker] error: ${err?.message || err}\n`);
  process.exit(1);
}
