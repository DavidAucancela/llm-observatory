#!/usr/bin/env node
// Entry point of the Railway Cron service: runs the scheduled jobs due this
// hour (jobs/scheduled.js) against the DB and exits — the API service can
// sleep in the meantime. Schedule it hourly, e.g. `50 * * * *`.
//   node scripts/run-scheduled.js               # jobs due now (UTC hour)
//   node scripts/run-scheduled.js --only=auto-sync,key-watch
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../.env') });
const pool = require('../src/db/pool');
const { runDueJobs } = require('../src/jobs/scheduled');
const { loadCatalog } = require('../src/services/modelCatalog');

(async () => {
  const onlyArg = process.argv.find(a => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.slice(7).split(',').filter(Boolean) : null;
  await loadCatalog().catch(err => console.error('[run-scheduled] price catalog not loaded:', err.message));
  const results = await runDueJobs(new Date(), { only });
  console.log(`[run-scheduled] ${results.map(r => `${r.name}:${r.ok ? 'ok' : 'FAIL'}`).join(' ') || 'nothing due'}`);
  await pool.end().catch(() => {});
  process.exit(results.some(r => !r.ok) ? 1 : 0);
})().catch(async (err) => {
  console.error('[run-scheduled] fatal:', err.message);
  await pool.end().catch(() => {});
  process.exit(1);
});
