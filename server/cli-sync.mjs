import { runSync } from './sync.mjs';
import { getDb } from './db.mjs';

const forceFull = process.argv.includes('--full');
const refreshPricing = process.argv.includes('--refresh-pricing');

const res = await runSync({ forceFull, refreshPricing });
console.log('Sync complete:', JSON.stringify(res, null, 2));

const db = getDb();
const byDevTool = db.prepare(`
  SELECT device, tool,
         COUNT(*) as calls,
         COUNT(DISTINCT session_id) as sessions,
         MIN(date_local) as min_date,
         MAX(date_local) as max_date,
         ROUND(SUM(cost_usd), 2) as cost,
         ROUND(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning) / 1e6, 2) as total_m,
         ROUND(SUM(cache_read) / 1e6, 2) as cache_m,
         SUM(unpriced) as unpriced_calls
  FROM calls
  GROUP BY device, tool
  ORDER BY cost DESC
`).all();
console.table(byDevTool);

const unpriced = db.prepare(`
  SELECT model, raw_model, COUNT(*) as calls FROM calls WHERE unpriced = 1 GROUP BY model, raw_model
`).all();
if (unpriced.length > 0) {
  console.log('UNPRICED MODELS:', unpriced);
}
