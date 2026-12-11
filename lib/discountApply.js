import { getShopifyToken } from './shopify';
import { shopifyGraphql } from './shopifyProductLookup';
import { priceWithDiscount, activeSignature } from './discounts';
import { getDiscountRules } from './eleveStore';

/**
 * Apply the admin's discount rules to every product ALREADY on Shopify,
 * right away — without waiting for the next GWEB price sync.
 *
 * Each variant's GWEB price ("base") comes from the eleve.pricing metafield
 * that every price writer stores next to the price. A product priced before
 * discounts existed has no metafield yet: its current price IS the GWEB
 * price, so that is used (and stored).
 *
 * For each variant: target = priceWithDiscount(base). Only variants whose
 * price or crossed-out price actually changes are written, grouped per
 * product (productVariantsBulkUpdate). Removing / ending a discount puts the
 * GWEB price back and clears the crossed-out price.
 *
 * Also runs on its own every minute when a scheduled discount starts or
 * ends (startDiscountScheduler, started from instrumentation.js).
 */

const PAGE = 250;
const PAUSE_MS = 150;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const J = (globalThis.__eleveDiscountApply ||= {
  running: null,
  again: false,
  status: null,
  schedulerStarted: false,
  lastSignature: null,
});

const VARIANTS_QUERY = `
  query DiscountVariants($first: Int!, $after: String) {
    productVariants(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        sku
        price
        compareAtPrice
        product { id }
        pricing: metafield(namespace: "eleve", key: "pricing") { value }
        karat: metafield(namespace: "custom", key: "gweb_karat") { value }
      }
    }
  }
`;

const UPDATE_MUTATION = `
  mutation DiscountApply($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price compareAtPrice }
      userErrors { field message }
    }
  }
`;

async function gql(domain, token, query, variables) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await shopifyGraphql(domain, token, query, variables);
    } catch (err) {
      const msg = String(err?.message || err);
      if (attempt < 5 && /throttl|429|5\d\d/i.test(msg)) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

const money = (n) => (n == null ? null : Number(n).toFixed(2));

/** What one variant should look like now. Exported for tests. */
export function planVariant(v, rules, now = Date.now()) {
  const sku = String(v.sku || '').trim();
  if (!sku) return null;
  let meta = null;
  if (v.pricing?.value) {
    try { meta = JSON.parse(v.pricing.value); } catch { meta = null; }
  }
  const base = Number(meta?.base) > 0 ? Number(meta.base) : Number(v.price);
  if (!(base > 0)) return null;
  const karat = meta?.karat ?? (v.karat?.value != null ? Number(v.karat.value) : null);
  const target = priceWithDiscount(base, rules, { sku, karat }, now);

  const wantPrice = money(target.price);
  const wantCompare = money(target.compareAtPrice);
  const curPrice = money(v.price);
  const curCompare = v.compareAtPrice != null && Number(v.compareAtPrice) > 0 ? money(v.compareAtPrice) : null;
  const needsMeta = !(Number(meta?.base) > 0);
  if (wantPrice === curPrice && wantCompare === curCompare && !needsMeta) return null;

  const input = { id: v.id, price: wantPrice, compareAtPrice: wantCompare };
  if (needsMeta) {
    input.metafields = [{
      namespace: 'eleve',
      key: 'pricing',
      type: 'json',
      value: JSON.stringify({ base, karat }),
    }];
  }
  return { sku, productId: v.product?.id, input, discounted: target.rule != null };
}

async function runApply(reason) {
  const status = {
    reason,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    checked: 0,
    changed: 0,
    discounted: 0,
    errors: [],
  };
  J.status = status;

  const { token, domain } = await getShopifyToken();
  const rules = await getDiscountRules(); // fresh: a failure here must stop, not wipe discounts
  J.lastSignature = activeSignature(rules);

  const byProduct = new Map();
  let after = null;
  for (;;) {
    const data = await gql(domain, token, VARIANTS_QUERY, { first: PAGE, after });
    const conn = data?.productVariants;
    for (const v of conn?.nodes || []) {
      status.checked += 1;
      const plan = planVariant(v, rules);
      if (!plan || !plan.productId) continue;
      if (!byProduct.has(plan.productId)) byProduct.set(plan.productId, []);
      byProduct.get(plan.productId).push(plan.input);
      if (plan.discounted) status.discounted += 1;
    }
    if (!conn?.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }

  for (const [productId, variants] of byProduct) {
    try {
      const data = await gql(domain, token, UPDATE_MUTATION, { productId, variants });
      const errs = data?.productVariantsBulkUpdate?.userErrors || [];
      if (errs.length) {
        status.errors.push({ productId, error: errs.map((e) => e.message).join('; ') });
      } else {
        status.changed += variants.length;
      }
    } catch (err) {
      status.errors.push({ productId, error: err?.message || String(err) });
    }
    await sleep(PAUSE_MS);
  }

  status.finishedAt = new Date().toISOString();
  console.log('[discounts] applied', JSON.stringify({ ...status, errors: status.errors.slice(0, 5) }));
  return status;
}

/** Start an apply run; calls during a run are merged into one follow-up run. */
export function applyDiscountsNow(reason = 'manual') {
  if (J.running) {
    J.again = true;
    return J.running;
  }
  J.running = (async () => {
    let last;
    do {
      J.again = false;
      try {
        last = await runApply(reason);
      } catch (err) {
        last = { reason, error: err?.message || String(err), finishedAt: new Date().toISOString() };
        J.status = last;
        console.error('[discounts] apply failed:', last.error);
      }
    } while (J.again);
    return last;
  })().finally(() => { J.running = null; });
  return J.running;
}

export function getApplyStatus() {
  return { running: Boolean(J.running), ...(J.status || {}) };
}

/** Re-apply when a scheduled discount starts or ends. */
export function startDiscountScheduler() {
  if (J.schedulerStarted) return;
  J.schedulerStarted = true;
  const tick = async () => {
    try {
      const rules = await getDiscountRules();
      const sig = activeSignature(rules);
      if (J.lastSignature == null) {
        // First check after a (re)deploy: a discount may have started or
        // ended while the server was down, so bring the store in line once.
        J.lastSignature = sig;
        if (rules.length) applyDiscountsNow('startup');
      } else if (sig !== J.lastSignature) {
        applyDiscountsNow('schedule');
      }
    } catch { /* Shopify hiccup — next tick retries */ }
  };
  const t = setInterval(tick, 60 * 1000);
  t.unref?.();
  tick();
}
