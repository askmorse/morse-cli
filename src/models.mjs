// Only these fields are kept from the model list, cached or printed: nothing
// about who hosts a model.
const MODEL_FIELDS = ['id', 'name', 'label', 'type', 'created', 'uncensored', 'superseded_by', 'supported_parameters'];
const TIER_FIELDS = ['tier', 'price', 'context_tokens'];

function pick(obj, fields) {
  const out = {};
  for (const f of fields) if (obj && obj[f] !== undefined) out[f] = obj[f];
  return out;
}

export function publicModel(m) {
  const out = pick(m, MODEL_FIELDS);
  if (Array.isArray(m.tiers)) out.tiers = m.tiers.map((t) => pick(t, TIER_FIELDS));
  return out;
}

// Reading the live model list. Nothing here hard-codes a model name: the
// default is picked from what the API lists today.

function tiersOf(m) {
  return Array.isArray(m.tiers) ? m.tiers.map((t) => t.tier) : [];
}

export function hasTee(m) {
  return tiersOf(m).includes('tee');
}

function cheapestOutput(m) {
  const prices = (m.tiers || [])
    .map((t) => t.price && t.price.completion_micros_per_mtok)
    .filter((p) => typeof p === 'number');
  return prices.length ? Math.min(...prices) : Number.POSITIVE_INFINITY;
}

export function isCurrentChat(m) {
  return (!m.type || m.type === 'chat') && !m.superseded_by;
}

// The default: an uncensored chat model that can call tools, preferring one
// served both on Private and in a TEE (so --tee works with it), then the
// lowest output price. Falls back to the first chat model listed.
export function pickDefault(models) {
  const chat = models.filter(isCurrentChat);
  const uncensored = chat.filter((m) => m.uncensored);
  const pool = uncensored.length ? uncensored : chat;
  const ranked = [...pool].sort((a, b) => {
    const tools = (m) => ((m.supported_parameters || []).includes('tools') ? 0 : 1);
    const both = (m) => (hasTee(m) && tiersOf(m).includes('private') ? 0 : 1);
    return tools(a) - tools(b) || both(a) - both(b) || cheapestOutput(a) - cheapestOutput(b) || a.id.localeCompare(b.id);
  });
  return ranked[0] ? ranked[0].id : '';
}

// The newest standard (not uncensored) chat model, for accounts that can't
// call uncensored ones yet. Ties go to tools, then Private + TEE, then price.
export function pickStandard(models) {
  const pool = models.filter((m) => isCurrentChat(m) && !m.uncensored);
  const ranked = [...pool].sort((a, b) => {
    const tools = (m) => ((m.supported_parameters || []).includes('tools') ? 0 : 1);
    const both = (m) => (hasTee(m) && tiersOf(m).includes('private') ? 0 : 1);
    return (b.created || 0) - (a.created || 0) || tools(a) - tools(b) || both(a) - both(b) || cheapestOutput(a) - cheapestOutput(b) || a.id.localeCompare(b.id);
  });
  return ranked[0] ? ranked[0].id : '';
}

// Uncensored models are paid only: a plan, or credits you bought. The key
// endpoint says so in unlocks.uncensored where it's given; otherwise more than
// the $1 sign-up credit to spend counts as yes. Unknown counts as yes, and a
// refusal on the first call falls back anyway.
const SIGNUP_CREDIT_MICROS = 1_000_000;
export function canUseUncensored(key) {
  if (!key) return true;
  if (key.unlocks && typeof key.unlocks.uncensored === 'boolean') return key.unlocks.uncensored;
  const amounts = [];
  if (key.account && typeof key.account.balance_micros === 'number') amounts.push(key.account.balance_micros);
  if (key.spend_remaining && typeof key.spend_remaining.micros === 'number') amounts.push(key.spend_remaining.micros);
  if (!amounts.length) return true;
  return Math.min(...amounts) > SIGNUP_CREDIT_MICROS;
}

function money(micros) {
  if (typeof micros !== 'number') return '';
  const d = micros / 1e6;
  if (Number.isInteger(d)) return `$${d}`;
  const s = d.toFixed(4).replace(/0+$/, '');
  return `$${s.split('.')[1].length < 2 ? d.toFixed(2) : s}`;
}

function ctx(m) {
  const c = Math.max(0, ...(m.tiers || []).map((t) => t.context_tokens || 0));
  if (!c) return '';
  return c >= 1e6 ? `${Math.round(c / 1048576)}M` : `${Math.round(c / 1024)}K`;
}

// One row per model: id, uncensored flag, privacy tiers, context, price.
// Provider details in the list are never shown.
export function formatModels(models, { uncensoredOnly = false, teeOnly = false, color = false, defaultId = '' } = {}) {
  let rows = models.filter(isCurrentChat);
  if (uncensoredOnly) rows = rows.filter((m) => m.uncensored);
  if (teeOnly) rows = rows.filter(hasTee);
  rows.sort((a, b) => Number(!!b.uncensored) - Number(!!a.uncensored) || a.id.localeCompare(b.id));
  const dim = (s) => (color ? `\x1b[2m${s}\x1b[22m` : s);
  const bold = (s) => (color ? `\x1b[1m${s}\x1b[22m` : s);
  const idW = Math.max(8, ...rows.map((m) => m.id.length));
  const lines = [dim(`${'MODEL'.padEnd(idW)}  ${'UNCENSORED'.padEnd(10)}  ${'PRIVACY'.padEnd(12)}  ${'CONTEXT'.padEnd(7)}  PER 1M IN / OUT`)];
  for (const m of rows) {
    const tiers = tiersOf(m).map((t) => (t === 'tee' ? 'TEE' : t[0].toUpperCase() + t.slice(1))).join(', ');
    const p = (m.tiers || []).find((t) => t.price) || {};
    const price = p.price ? `${money(p.price.prompt_micros_per_mtok)} / ${money(p.price.completion_micros_per_mtok)}` : '';
    const id = m.id === defaultId ? bold(m.id.padEnd(idW)) : m.id.padEnd(idW);
    lines.push(`${id}  ${(m.uncensored ? 'yes' : '').padEnd(10)}  ${tiers.padEnd(12)}  ${ctx(m).padEnd(7)}  ${price}`);
  }
  if (!rows.length) lines.push('(no models match)');
  return lines.join('\n');
}
