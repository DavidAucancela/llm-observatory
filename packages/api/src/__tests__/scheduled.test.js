const { JOBS } = require('../jobs/scheduled');

const dueAt = (iso) => JOBS.filter(j => j.due(new Date(iso))).map(j => j.name);

describe('scheduled jobs — hourly runner (Railway Cron)', () => {
  test('hourly jobs run every hour', () => {
    expect(dueAt('2026-12-08T13:50:00Z')).toEqual(['revoked-tokens-cleanup', 'alert-check', 'key-watch']);
  });
  test('auto-sync every 6h, reconciliation 03 UTC, retention 02 UTC, demo Monday 05 UTC', () => {
    expect(dueAt('2026-12-08T06:50:00Z')).toContain('auto-sync');
    expect(dueAt('2026-12-08T03:50:00Z')).toContain('cost-reconciliation');
    expect(dueAt('2026-12-08T02:50:00Z')).toContain('data-retention');
    expect(dueAt('2026-12-07T05:50:00Z')).toContain('demo-refresh');   // Monday
    expect(dueAt('2026-12-08T05:50:00Z')).not.toContain('demo-refresh'); // Tuesday
  });
  test('every job has a cron for the in-process scheduler', () => {
    for (const j of JOBS) expect(typeof j.cron).toBe('string');
  });
});
