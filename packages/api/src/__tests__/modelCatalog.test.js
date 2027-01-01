const request = require('supertest');
const { app } = require('../index');
const { resetDb, createOrg, pool } = require('./helpers');
const { parseCatalog, setCatalog, refreshCatalog, repriceUnpriced } = require('../services/modelCatalog');
const { costForProviderUsage, isKnownModel } = require('../services/pricingBridge');

beforeEach(async () => { await resetDb(); setCatalog([]); });
afterAll(() => setCatalog([]));

const NEW_MODEL = 'claude-brand-new-9';

describe('parseCatalog', () => {
  it('maps LiteLLM providers/prefixes to ours and converts to $/1M tokens', () => {
    const rows = parseCatalog({
      'claude-x':        { litellm_provider: 'anthropic', input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 },
      'xai/grok-9':      { litellm_provider: 'xai', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
      'moonshot/kimi-9': { litellm_provider: 'moonshot', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
      'deepinfra/meta-llama/L-70B': { litellm_provider: 'deepinfra', input_cost_per_token: 2e-7, output_cost_per_token: 4e-7 },
      'azure/gpt-x':     { litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
      'gpt-image-9':     { litellm_provider: 'openai', input_cost_per_token: 5e-6 },   // no output price
      'mistral/m':       { litellm_provider: 'mistral', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
      sample_spec:       'not an entry',
    });
    expect(rows).toEqual([
      { provider: 'anthropic', model: 'claude-x', input: 4, output: 20 },
      { provider: 'grok', model: 'grok-9', input: 1, output: 2 },
      { provider: 'kimi', model: 'kimi-9', input: 1, output: 1 },
      { provider: 'deepinfra', model: 'meta-llama/L-70B', input: expect.closeTo(0.2), output: expect.closeTo(0.4) },
    ]);
  });

  it('skips image models, whose image tokens cost more than the listed text rate', () => {
    expect(parseCatalog({
      'gpt-image-1.5':      { litellm_provider: 'openai', mode: 'image_generation', input_cost_per_token: 5e-6, output_cost_per_token: 1e-5, output_cost_per_image_token: 3.2e-5 },
      'gemini/gemini-9-image': { litellm_provider: 'gemini', mode: 'image_generation', input_cost_per_token: 3e-6, output_cost_per_token: 1.2e-5 },
      'gpt-chat-with-images':  { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 1e-5, output_cost_per_image_token: 3e-5 },
    })).toEqual([]);
  });
});

describe('pricingBridge catalog fallback', () => {
  it('prices a model only the catalog knows, snapshot suffix included', () => {
    expect(isKnownModel('anthropic', NEW_MODEL)).toBe(false);
    setCatalog([{ provider: 'anthropic', model: NEW_MODEL, input: 4, output: 20 }]);
    expect(isKnownModel('anthropic', NEW_MODEL)).toBe(true);
    expect(costForProviderUsage('anthropic', NEW_MODEL, { uncachedInput: 1e6, output: 1e6 })).toBeCloseTo(24);
    expect(costForProviderUsage('anthropic', `${NEW_MODEL}-20261201`, { uncachedInput: 1e6 })).toBeCloseTo(4);
  });

  it('never lets the catalog override a curated SDK price', () => {
    const before = costForProviderUsage('anthropic', 'claude-sonnet-5', { uncachedInput: 1e6, output: 1e6 });
    setCatalog([{ provider: 'anthropic', model: 'claude-sonnet-5', input: 999, output: 999 }]);
    expect(costForProviderUsage('anthropic', 'claude-sonnet-5', { uncachedInput: 1e6, output: 1e6 })).toBeCloseTo(before);
  });
});

describe('POST /api/metrics prices what the client SDK could not', () => {
  const metric = (extra = {}) => ({
    provider: 'anthropic', model: NEW_MODEL, input_tokens: 1000, output_tokens: 500, total_tokens: 1500,
    cost_usd: 0, latency_ms: 100, status_code: 200, ...extra,
  });

  it('computes cost from the catalog and marks it known', async () => {
    setCatalog([{ provider: 'anthropic', model: NEW_MODEL, input: 4, output: 20 }]);
    const { obsToken } = await createOrg('Catalog Org');
    const res = await request(app).post('/api/metrics').set('Authorization', `Bearer ${obsToken}`)
      .send(metric({ cost_confidence: 'unknown' }));
    expect(res.status).toBe(201);
    expect(Number(res.body.data.cost_usd)).toBeCloseTo(0.004 + 0.01, 6);
    expect(res.body.data.cost_confidence).toBe('known');
  });

  it('leaves an unpriced model at $0 flagged unknown', async () => {
    const { obsToken } = await createOrg('Unknown Org');
    const res = await request(app).post('/api/metrics').set('Authorization', `Bearer ${obsToken}`).send(metric());
    expect(Number(res.body.data.cost_usd)).toBe(0);
    expect(res.body.data.cost_confidence).toBe('unknown');
  });

  it('a failed call still books $0', async () => {
    setCatalog([{ provider: 'anthropic', model: NEW_MODEL, input: 4, output: 20 }]);
    const { obsToken } = await createOrg('Failed Org');
    const res = await request(app).post('/api/metrics').set('Authorization', `Bearer ${obsToken}`)
      .send(metric({ status_code: 500 }));
    expect(Number(res.body.data.cost_usd)).toBe(0);
  });
});

describe('refreshCatalog + repriceUnpriced', () => {
  const catalogJson = () => {
    const j = { [NEW_MODEL]: { litellm_provider: 'anthropic', input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 } };
    for (let i = 0; i < 60; i++) j[`filler-${i}`] = { litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 };
    return j;
  };
  const fakeFetch = (json) => async () => ({ ok: true, json: async () => json });

  it('stores prices, keeps manual rows, then reprices $0 rows', async () => {
    const { orgId, obsToken } = await createOrg('Reprice Org');
    await request(app).post('/api/metrics').set('Authorization', `Bearer ${obsToken}`).send({
      provider: 'anthropic', model: NEW_MODEL, input_tokens: 1e6, output_tokens: 0, total_tokens: 1e6,
      cost_usd: 0, latency_ms: 1, status_code: 200,
    });
    await pool.query(`INSERT INTO model_prices (provider, model, input_per_mtok, output_per_mtok, source)
                      VALUES ('openai', 'filler-1', 7, 7, 'manual')`);

    await refreshCatalog({ fetchImpl: fakeFetch(catalogJson()) });
    const manual = await pool.query(`SELECT input_per_mtok FROM model_prices WHERE model = 'filler-1'`);
    expect(Number(manual.rows[0].input_per_mtok)).toBe(7);

    const r = await repriceUnpriced();
    expect(r.updated).toBe(1);
    const row = await pool.query(`SELECT cost_usd, cost_confidence FROM api_calls WHERE org_id = $1`, [orgId]);
    expect(Number(row.rows[0].cost_usd)).toBeCloseTo(4);
    expect(row.rows[0].cost_confidence).toBe('known');
  });

  it('removes image-model prices stored earlier (not manual ones) and leaves those calls unknown', async () => {
    const image = (provider) => ({ litellm_provider: provider, mode: 'image_generation',
      input_cost_per_token: 5e-6, output_cost_per_token: 1e-5, output_cost_per_image_token: 3.2e-5 });
    await pool.query(`INSERT INTO model_prices (provider, model, input_per_mtok, output_per_mtok, source) VALUES
      ('openai', 'gpt-image-1.5', 5, 10, 'catalog'),
      ('gemini', 'gemini-9-image', 3, 12, 'catalog'),
      ('openai', 'chatgpt-image-latest', 5, 32, 'manual')`);

    await refreshCatalog({ fetchImpl: fakeFetch({ ...catalogJson(),
      'gpt-image-1.5': image('openai'), 'chatgpt-image-latest': image('openai'),
      'gemini/gemini-9-image': image('gemini') }) });

    const left = await pool.query(`SELECT model FROM model_prices WHERE model LIKE '%image%'`);
    expect(left.rows).toEqual([{ model: 'chatgpt-image-latest' }]);

    const { obsToken } = await createOrg('Image Org');
    const res = await request(app).post('/api/metrics').set('Authorization', `Bearer ${obsToken}`).send({
      provider: 'openai', model: 'gpt-image-1.5', input_tokens: 50, output_tokens: 4000, total_tokens: 4050,
      cost_usd: 0, cost_confidence: 'unknown', latency_ms: 1, status_code: 200,
    });
    expect(Number(res.body.data.cost_usd)).toBe(0);
    expect(res.body.data.cost_confidence).toBe('unknown');
    expect((await repriceUnpriced()).updated).toBe(0);
  });

  it('refuses a suspiciously small catalog', async () => {
    await expect(refreshCatalog({ fetchImpl: fakeFetch({}) })).rejects.toThrow(/suspiciously small/);
  });
});
