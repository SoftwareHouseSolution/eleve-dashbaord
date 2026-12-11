/**
 * Discount rules — pure logic, shared by the admin page and the server.
 *
 * A rule lowers the price GWEB gives us. On Shopify the discounted amount
 * goes to variant.price (what the cart and GoKwik checkout charge) and the
 * original GWEB price goes to compare_at_price, which the theme shows
 * crossed out. Rules are stored in a Shopify shop metafield (see
 * lib/eleveStore.js), so no database is needed.
 *
 * Rule shape:
 * {
 *   id, name,
 *   type:  'percent' | 'amount',     // amount = EGP off each piece
 *   value: number,
 *   scope: 'all' | 'gold' | 'diamond' | 'codes',
 *   codes: ['22000100', 'D-1045', ...],   // scope 'codes' only
 *   karats: [18, 21, 24],             // optional extra filter, [] = any
 *   active: boolean,
 *   startsAt: ISO string | null,      // optional schedule
 *   endsAt:   ISO string | null,
 * }
 *
 * When several rules fit one product, the one giving the LOWEST price wins
 * (rules never stack), so the customer always sees one clear discount.
 */

export const SCOPES = ['all', 'gold', 'diamond', 'codes'];
export const TYPES = ['percent', 'amount'];

const DIAMOND_RE = /^D-/i;

export function kindForSku(sku) {
  return DIAMOND_RE.test(String(sku || '').trim()) ? 'diamond' : 'gold';
}

/** Codes are compared without spaces and case; "d-12" == "D-12". */
export function normalizeCode(code) {
  return String(code || '').trim().toUpperCase();
}

export function parseCodes(text) {
  return [...new Set(
    String(text || '')
      .split(/[\s,;]+/)
      .map(normalizeCode)
      .filter(Boolean),
  )];
}

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/** Clean a rule coming from the admin form or from storage. */
export function normalizeRule(raw = {}) {
  const type = TYPES.includes(raw.type) ? raw.type : 'percent';
  const scope = SCOPES.includes(raw.scope) ? raw.scope : 'all';
  const karats = Array.isArray(raw.karats)
    ? [...new Set(raw.karats.map(Number).filter((k) => [18, 21, 24].includes(k)))]
    : [];
  return {
    id: String(raw.id || `d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`),
    name: String(raw.name || '').trim().slice(0, 80) || 'Discount',
    type,
    value: toNumber(raw.value),
    scope,
    codes: scope === 'codes'
      ? (Array.isArray(raw.codes) ? raw.codes.map(normalizeCode).filter(Boolean) : parseCodes(raw.codes))
      : [],
    karats,
    active: raw.active !== false,
    startsAt: raw.startsAt || null,
    endsAt: raw.endsAt || null,
    updatedAt: raw.updatedAt || null,
  };
}

/** Returns an error message, or null when the rule is valid. */
export function validateRule(rule) {
  if (!rule.name) return 'Give the discount a name.';
  if (!Number.isFinite(rule.value) || rule.value <= 0) return 'Enter a discount value above 0.';
  if (rule.type === 'percent' && rule.value >= 100) return 'A percentage discount must be below 100%.';
  if (rule.scope === 'codes' && rule.codes.length === 0) return 'Add at least one product code.';
  if (rule.startsAt && Number.isNaN(Date.parse(rule.startsAt))) return 'The start date is not valid.';
  if (rule.endsAt && Number.isNaN(Date.parse(rule.endsAt))) return 'The end date is not valid.';
  if (rule.startsAt && rule.endsAt && Date.parse(rule.endsAt) <= Date.parse(rule.startsAt)) {
    return 'The end date must be after the start date.';
  }
  return null;
}

/** 'active' | 'scheduled' | 'expired' | 'off' */
export function ruleStatus(rule, now = Date.now()) {
  if (!rule.active) return 'off';
  if (rule.startsAt && Date.parse(rule.startsAt) > now) return 'scheduled';
  if (rule.endsAt && Date.parse(rule.endsAt) <= now) return 'expired';
  return 'active';
}

export function ruleMatches(rule, { sku, karat } = {}) {
  const kind = kindForSku(sku);
  if (rule.scope === 'gold' && kind !== 'gold') return false;
  if (rule.scope === 'diamond' && kind !== 'diamond') return false;
  if (rule.scope === 'codes') {
    const code = normalizeCode(sku);
    // A diamond can be listed by its bare GWEB code too ("1045" == "D-1045").
    const bare = code.replace(DIAMOND_RE, '');
    const hit = rule.codes.some((c) => c === code || (kind === 'diamond' && c.replace(DIAMOND_RE, '') === bare));
    if (!hit) return false;
  }
  if (rule.karats.length) {
    const k = Number(karat);
    if (!rule.karats.includes(k)) return false;
  }
  return true;
}

const round2 = (n) => Math.round(n * 100) / 100;

export function applyRule(base, rule) {
  if (!(base > 0)) return base;
  const price = rule.type === 'amount' ? base - rule.value : base * (1 - rule.value / 100);
  // Never give a piece away or go negative: an amount bigger than the price
  // leaves the price unchanged instead.
  return price > 0 ? round2(price) : base;
}

/**
 * The price to write to Shopify for one product.
 * @returns {{ price: number, compareAtPrice: number|null, rule: object|null }}
 *   compareAtPrice is the GWEB price when a discount applies, else null
 *   (null clears an old crossed-out price on Shopify).
 */
export function priceWithDiscount(basePrice, rules, ctx = {}, now = Date.now()) {
  const base = round2(Number(basePrice));
  if (!(base > 0)) return { price: base, compareAtPrice: null, rule: null };
  let best = null;
  let bestPrice = base;
  for (const raw of rules || []) {
    const rule = raw.id && raw.karats ? raw : normalizeRule(raw);
    if (ruleStatus(rule, now) !== 'active') continue;
    if (!ruleMatches(rule, ctx)) continue;
    const p = applyRule(base, rule);
    if (p < bestPrice) {
      bestPrice = p;
      best = rule;
    }
  }
  return best
    ? { price: bestPrice, compareAtPrice: base, rule: best }
    : { price: base, compareAtPrice: null, rule: null };
}

/** Changes whenever a rule starts, ends, or is edited — used to know when to re-apply. */
export function activeSignature(rules, now = Date.now()) {
  return (rules || [])
    .map(normalizeRule)
    .filter((r) => ruleStatus(r, now) === 'active')
    .map((r) => `${r.id}:${r.type}:${r.value}:${r.scope}:${r.codes.join(',')}:${r.karats.join(',')}`)
    .sort()
    .join('|');
}

export function describeRule(rule) {
  const off = rule.type === 'percent' ? `${rule.value}% off` : `${Number(rule.value).toLocaleString('en-US')} EGP off`;
  const where = {
    all: 'all products',
    gold: 'gold products',
    diamond: 'diamond pieces',
    codes: `${rule.codes.length} selected code${rule.codes.length === 1 ? '' : 's'}`,
  }[rule.scope];
  const karats = rule.karats.length ? ` · ${rule.karats.map((k) => `${k}K`).join('/')}` : '';
  return `${off} · ${where}${karats}`;
}
