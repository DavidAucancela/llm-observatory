// Model price catalog: prices for models the SDK's curated tables don't know
// yet (a model released last week), so nobody has to publish an SDK to price it.
//
//   refreshCatalog()  — daily job: download the public catalog, upsert into
//                       model_prices (never touching source = 'manual' rows).
//   loadCatalog()     — read model_prices into the in-memory map pricingBridge
//                       consults synchronously; reloaded every 10 min.
//   repriceUnpriced() — after a refresh, give a cost to $0 rows whose model
//                       now has a price (only status < 400, tokens > 0).
//
// Source: LiteLLM's model_prices_and_context_window.json (maintained, updated
// within days of a release). Override with PRICING_CATALOG_URL. Precedence is
// decided in pricingBridge: SDK table > model_prices.
const pool = require('../db/pool');
const logger = require('../logger');

const CATALOG_URL = process.env.PRICING_CATALOG_URL
  || 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

// litellm_provider -> our provider id, and the key prefix LiteLLM puts on it.
const PROVIDER_MAP = {
  anthropic: { provider: 'anthropic', prefix: '' },
  openai:    { provider: 'openai',    prefix: '' },
  gemini:    { provider: 'gemini',    prefix: 'gemini/' },
  xai:       { provider: 'grok',      prefix: 'xai/' },
  moonshot:  { provider: 'kimi',      prefix: 'moonshot/' },
  deepinfra: { provider: 'deepinfra', prefix: 'deepinfra/' },
};

// Image models bill image tokens at their own rate (gpt-image-1.5: $32/1M vs
// $10 for text), but api_calls has no text/image split. Pricing them with the
// catalog's text rate would book a fraction of the real cost as 'known', so
// they get no catalog price and stay 'unknown'.
function isImageModel(entry) {
  return entry.mode === 'image_generation' || entry.output_cost_per_image_token != null;
}

// Catalog entry -> { provider, model } in our ids, or null if it isn't ours.
function toOurModel(key, entry) {
  const map = entry && typeof entry === 'object' && PROVIDER_MAP[entry.litellm_provider];
  if (!map) return null;
  const model = map.prefix && key.startsWith(map.prefix) ? key.slice(map.prefix.length) : key;
  // deepinfra ids are "org/model"; for everyone else a "/" is a regional or
  // routing alias (e.g. "azure/..."), not a model id the SDK would report.
  if (!model || (model.includes('/') && map.provider !== 'deepinfra')) return null;
  return { provider: map.provider, model };
}

// Pure: LiteLLM JSON -> [{provider, model, input, output}] (USD per 1M tokens).
// Keeps only entries with both an input and an output token price.
function parseCatalog(json) {
  const out = [];
  for (const [key, v] of Object.entries(json || {})) {
    const ours = toOurModel(key, v);
    if (!ours || isImageModel(v)) continue;
    if (v.input_cost_per_token == null || v.output_cost_per_token == null) continue;
    const inTok = Number(v.input_cost_per_token);
    const outTok = Number(v.output_cost_per_token);
    if (!Number.isFinite(inTok) || !Number.isFinite(outTok) || inTok < 0 || outTok < 0) continue;
    out.push({ ...ours, input: inTok * 1e6, output: outTok * 1e6 });
  }
  return out;
}

let tables = {}; // provider -> { model: { input, output } } — same shape as the SDK tables

function setCatalog(rows) {
  const next = {};
  for (const r of rows) {
    (next[r.provider] ||= {})[r.model] = { input: Number(r.input), output: Number(r.output) };
  }
  tables = next;
}

function catalogTable(provider) { return tables[provider] || null; }

async function loadCatalog() {
  const { rows } = await pool.query(
    `SELECT provider, model, input_per_mtok AS input, output_per_mtok AS output FROM model_prices`);
  setCatalog(rows);
  return rows.length;
}

let timer = null;
function startCatalogReload(everyMs = 10 * 60 * 1000) {
  loadCatalog().catch(err => logger.error(`[modelCatalog] load failed: ${err.message}`));
  if (timer) return;
  timer = setInterval(() => loadCatalog().catch(() => {}), everyMs);
  timer.unref();
}

async function refreshCatalog({ fetchImpl = fetch } = {}) {
  const res = await fetchImpl(CATALOG_URL, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`catalog HTTP ${res.status}`);
  const json = await res.json();
  const entries = parseCatalog(json);
  // A truncated or reshaped file must not wipe out prices we already have.
  if (entries.length < 50) throw new Error(`catalog suspiciously small (${entries.length} entries) — not applied`);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const e of entries) {
      await client.query(
        `INSERT INTO model_prices (provider, model, input_per_mtok, output_per_mtok, source, updated_at)
         VALUES ($1, $2, $3, $4, 'catalog', NOW())
         ON CONFLICT (provider, model) DO UPDATE
           SET input_per_mtok = EXCLUDED.input_per_mtok,
               output_per_mtok = EXCLUDED.output_per_mtok,
               updated_at = NOW()
         WHERE model_prices.source <> 'manual'`,
        [e.provider, e.model, e.input, e.output]);
    }
    // Drop image-model prices stored before parseCatalog skipped them.
    for (const [key, v] of Object.entries(json)) {
      const ours = toOurModel(key, v);
      if (!ours || !isImageModel(v)) continue;
      await client.query(
        `DELETE FROM model_prices WHERE provider = $1 AND model = $2 AND source = 'catalog'`,
        [ours.provider, ours.model]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await loadCatalog();
  logger.info(`[modelCatalog] ${entries.length} catalog prices upserted`);
  return entries.length;
}

// Rows recorded at $0 because their model had no price at ingest. Only calls
// that succeeded and used tokens; never sync/test/judge rows (sync rows carry
// their own bucket cost). Marks them 'known' once priced.
async function repriceUnpriced({ orgId = null } = {}) {
  const { costForProviderUsage, isKnownModel } = require('./pricingBridge');
  const params = [];
  let where = `cost_usd = 0 AND status_code < 400
    AND COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) > 0
    AND (prompt_preview IS NULL OR (prompt_preview NOT LIKE 'sync:%'
         AND prompt_preview NOT LIKE 'test:%' AND prompt_preview <> 'eval:judge'))`;
  if (orgId != null) { params.push(orgId); where = `org_id = $1 AND ${where}`; }
  const { rows } = await pool.query(
    `SELECT id, provider, model, input_tokens, output_tokens FROM api_calls WHERE ${where}`, params);
  let updated = 0;
  let recovered = 0;
  for (const r of rows) {
    if (!isKnownModel(r.provider, r.model)) continue;
    const cost = costForProviderUsage(r.provider, r.model,
      { uncachedInput: r.input_tokens, output: r.output_tokens });
    if (!(cost > 0)) continue;
    const u = await pool.query(
      `UPDATE api_calls SET cost_usd = $2, cost_confidence = 'known' WHERE id = $1 AND cost_usd = 0`,
      [r.id, cost]);
    updated += u.rowCount;
    recovered += u.rowCount ? cost : 0;
  }
  if (updated) logger.info(`[modelCatalog] repriced ${updated} row(s), +$${recovered.toFixed(4)}`);
  return { updated, recovered_usd: recovered };
}

module.exports = {
  parseCatalog, setCatalog, catalogTable, loadCatalog, startCatalogReload, refreshCatalog, repriceUnpriced,
  CATALOG_URL, PROVIDER_MAP,
};
