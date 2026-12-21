// Daily reconciliation job (jobs/reconciliation.js) against a mocked provider
// API and real Postgres.
const pool = require('../db/pool');
const { encrypt } = require('../db/crypto');
const { resetDb, createOrg } = require('./helpers');
const { runReconciliation } = require('../jobs/reconciliation');

const NOW = Date.parse('2026-12-21T03:52:36Z');

const json = (body, status = 200) => ({
  ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body),
});

const addAdminKey = (orgId, provider) => pool.query(
  `INSERT INTO provider_credentials (org_id, provider, key_type, api_key_encrypted, key_hint, label)
   VALUES ($1, $2, 'admin', $3, 'sk-admin…test', 'admin')`,
  [orgId, provider, encrypt('sk-admin-test')]
);

const addCall = (orgId, timestamp, cost) => pool.query(
  `INSERT INTO api_calls (org_id, provider, model, input_tokens, output_tokens, total_tokens, cost_usd, latency_ms, status_code, timestamp)
   VALUES ($1, 'anthropic', 'claude-haiku-4-5', 1, 1, 2, $2, 1, 200, $3)`,
  [orgId, cost, timestamp]
);

const runs = async () => (await pool.query('SELECT * FROM reconciliation_runs ORDER BY id')).rows;

let urls;
beforeEach(async () => {
  await resetDb();
  urls = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    urls.push(new URL(url));
    return json({ data: [{ results: [{ amount: '100' }] }], has_more: false }); // cents → $1
  });
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => pool.end());

describe('runReconciliation', () => {
  it('compares the previous full UTC day, on both sides', async () => {
    const { orgId } = await createOrg();
    await addAdminKey(orgId, 'anthropic');
    await addCall(orgId, '2026-12-20T00:00:00Z', 0.4);
    await addCall(orgId, '2026-12-20T23:59:59Z', 0.6);
    await addCall(orgId, '2026-12-19T23:59:59Z', 5); // day before
    await addCall(orgId, '2026-12-21T01:00:00Z', 7); // today

    await runReconciliation({ now: NOW });

    expect(urls[0].searchParams.get('starting_at')).toBe('2026-12-20T00:00:00Z');
    expect(urls[0].searchParams.get('ending_at')).toBe('2026-12-21T00:00:00Z');
    const [run] = await runs();
    expect(run).toMatchObject({ org_id: orgId, status: 'ok', source: 'provider_costs_api' });
    expect(Number(run.client_reported_usd)).toBe(1);
    expect(Number(run.provider_computed_usd)).toBe(1);
  });

  it('ignores a legacy credential that belongs to no org', async () => {
    const { orgId } = await createOrg();
    await addAdminKey(orgId, 'anthropic');
    await addAdminKey(null, 'anthropic');

    await runReconciliation({ now: NOW });

    expect((await runs()).map(r => r.org_id)).toEqual([orgId]);
    expect(urls).toHaveLength(1);
  });

  it('keeps going after a run that cannot be saved, then fails the job', async () => {
    const a = await createOrg('Org A');
    const b = await createOrg('Org B');
    await addAdminKey(a.orgId, 'anthropic');
    await addAdminKey(b.orgId, 'anthropic');
    const query = pool.query.bind(pool);
    jest.spyOn(pool, 'query').mockImplementation((sql, params) => (
      /INSERT INTO reconciliation_runs/.test(sql) && params[0] === a.orgId
        ? Promise.reject(new Error('boom')) : query(sql, params)
    ));

    await expect(runReconciliation({ now: NOW })).rejects.toThrow(/1 reconciliation.*boom/);
    expect((await runs()).map(r => r.org_id)).toEqual([b.orgId]);
  });
});
