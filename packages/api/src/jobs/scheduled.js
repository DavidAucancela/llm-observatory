// Every scheduled job, in one place, runnable two ways:
//  - in-process: index.js registers each `cron` with node-cron (local dev, or
//    an always-on API). SCHEDULER_IN_PROCESS=false turns that off.
//  - out-of-process: scripts/run-scheduled.js, started hourly by a Railway Cron
//    service, runs the jobs whose `due(now)` is true and exits. This is what
//    keeps sync / key audit / alerts running while the API service sleeps.
// The runner fires once an hour, so `due` only looks at the UTC hour/weekday.
const pool = require('../db/pool');
const logger = require('../logger');
const { retentionDays } = require('../utils/retention');
const { refreshAll, autoSyncEnabled, AUTO_SYNC_CRON } = require('../services/syncRunner');
const { keyWatchAll, autoKeyWatchEnabled, KEY_WATCH_CRON } = require('../services/keyWatch');
const { checkAlerts } = require('./alertChecker');
const { runReconciliation } = require('./reconciliation');
const { seedDemo } = require('../db/seed-demo');
const { refreshCatalog, repriceUnpriced } = require('../services/modelCatalog');

const always = () => true;

const JOBS = [
  {
    name: 'revoked-tokens-cleanup',
    cron: '*/15 * * * *',
    due: always,
    run: () => pool.query('DELETE FROM revoked_tokens WHERE exp < NOW()'),
  },
  {
    name: 'alert-check',
    cron: '0 * * * *',
    due: always,
    run: () => checkAlerts(),
  },
  {
    name: 'key-watch',
    cron: KEY_WATCH_CRON,
    due: always,
    enabled: autoKeyWatchEnabled,
    run: async () => {
      const results = await keyWatchAll({ trigger: 'auto' });
      if (results.locked) return logger.info('Key watch: another instance is running it, skipped');
      const fresh = results.reduce((a, r) => a + (r.new_events || 0), 0);
      const failed = results.filter(r => r.status === 'error').length;
      logger.info(`Key watch: ${results.length} provider(s), ${fresh} new finding(s), ${failed} failed`);
    },
  },
  {
    name: 'auto-sync',
    cron: AUTO_SYNC_CRON,
    due: (d) => d.getUTCHours() % 6 === 0,
    enabled: autoSyncEnabled,
    run: async () => {
      const results = await refreshAll({ trigger: 'auto' });
      if (results.locked) return logger.info('Auto-sync: another instance is running it, skipped');
      const started = results.filter(r => r.status === 'started').length;
      logger.info(`Auto-sync: ${started} run(s), ${results.length - started} skipped`);
    },
  },
  {
    name: 'data-retention',
    cron: '0 2 * * *',
    due: (d) => d.getUTCHours() === 2,
    run: async () => {
      const days = retentionDays();
      const result = await pool.query(
        `DELETE FROM api_calls WHERE timestamp < NOW() - ($1 || ' days')::interval`, [days]);
      if (result.rowCount > 0) logger.info(`Data retention: deleted ${result.rowCount} records older than ${days} days`);
      // Key audit: hourly usage and findings follow the same retention; run
      // logs are only operational, 90 days is plenty.
      await pool.query(`DELETE FROM key_usage_hourly WHERE hour < NOW() - ($1 || ' days')::interval`, [days]);
      await pool.query(`DELETE FROM key_events WHERE day < (NOW() - ($1 || ' days')::interval)::date`, [days]);
      await pool.query(`DELETE FROM key_watch_runs WHERE started_at < NOW() - INTERVAL '90 days'`);
    },
  },
  {
    name: 'cost-reconciliation',
    cron: '30 3 * * *',
    due: (d) => d.getUTCHours() === 3,
    run: () => runReconciliation(),
  },
  {
    // New models get a price without an SDK release: refresh the public price
    // catalog, then cost the $0 rows whose model is now priced.
    name: 'pricing-catalog',
    cron: '10 4 * * *',
    due: (d) => d.getUTCHours() === 4,
    run: async () => {
      await refreshCatalog();
      await repriceUnpriced();
    },
  },
  {
    name: 'demo-refresh',
    cron: '0 5 * * 1',
    due: (d) => d.getUTCDay() === 1 && d.getUTCHours() === 5,
    run: async () => {
      const demo = await pool.query(`SELECT 1 FROM organizations WHERE slug = 'demo'`);
      if (demo.rowCount === 0) return;
      await seedDemo();
      logger.info('Demo org data refreshed');
    },
  },
];

const isEnabled = (job) => !job.enabled || job.enabled();

async function runJob(job) {
  const t0 = Date.now();
  try {
    await job.run();
    logger.info(`[scheduled] ${job.name} ok (${Date.now() - t0} ms)`);
    return { name: job.name, ok: true };
  } catch (err) {
    logger.error(`[scheduled] ${job.name} failed: ${err.message}`);
    return { name: job.name, ok: false, error: err.message };
  }
}

// One job's failure never stops the others.
async function runDueJobs(now = new Date(), { only = null } = {}) {
  const jobs = JOBS.filter(j => isEnabled(j) && (only ? only.includes(j.name) : j.due(now)));
  const results = [];
  for (const job of jobs) results.push(await runJob(job));
  return results;
}

function scheduleInProcess(cron) {
  if (process.env.SCHEDULER_IN_PROCESS === 'false') {
    logger.info('In-process scheduler off (SCHEDULER_IN_PROCESS=false) — jobs run from the cron service');
    return;
  }
  for (const job of JOBS.filter(isEnabled)) cron.schedule(job.cron, () => { runJob(job); });
}

module.exports = { JOBS, runDueJobs, scheduleInProcess };
