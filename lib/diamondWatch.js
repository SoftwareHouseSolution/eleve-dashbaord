import { getShopifyToken } from './shopify';
import { shopifyGraphql } from './shopifyProductLookup';
import { fetchDiamondBySku, setDiamondAvailability } from './diamondServer';
import { resolveDiamondPrice } from './diamond';
import { priceWithDiscount } from './discounts';
import { getDiscountRulesSafe } from './eleveStore';

/**
 * Fast watch of the DIAMONDS that are on the website (~20s cycle).
 *
 * GWEB sends nothing when a diamond changes, so every cycle we ask GWEB's
 * public lookup /Dim/api/fd2/by-code/<code>/ about each listed "D-<code>"
 * and only write to Shopify what actually changed:
 *   - price changed in GWEB      -> new price (admin discount kept), via one
 *                                   GraphQL call per product (fast, not the
 *                                   2-calls/sec REST limit)
 *   - sold / qty 0 / gone in GWEB -> sold out on the site (checked twice,
 *                                   1.5s apart, so a GWEB hiccup can't hide it)
 *   - back in stock after we hid it -> available again
 * If more than 30% of listed pieces look sold in one cycle, GWEB is treated
 * as unreliable and nothing is hidden.
 */

const CONCURRENCY = 4;
const MAX_MISS_SHARE = 0.3;
const RECHECK_MS = 1500;
const MIN_GAP_MS = 15 * 1000; // never two cycles closer than this
const PAUSE_MS = 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const numericId = (gid) => String(gid).split('/').pop();

const W = (globalThis.__eleveDiamondWatch ||= { running: null, lastRun: null, lastStart: 0 });

const VARIANTS_QUERY = `
  query DiamondWatchVariants($first: Int!, $after: String) {
    productVariants(first: $first, after: $after, query: "sku:D-*") {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        sku
        price
        inventoryQuantity
        product { id }
        pricing: metafield(namespace: "eleve", key: "pricing") { value }
      }
    }
  }
`;

const UPDATE_MUTATION = `
  mutation DiamondWatchPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      userErrors { field message }
    }
  }
`;

const META_MUTATION = `
  mutation DiamondWatchMeta($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message } }
  }
`;

async function listDiamondVariants(domain, token, query = VARIANTS_QUERY) {
  const out = [];
  let after = null;
  for (;;) {
    const data = await shopifyGraphql(domain, token, query, { first: 250, after });
    const conn = data?.productVariants;
    for (const v of conn?.nodes || []) {
      const sku = String(v.sku || '').trim();
      if (!/^D-\d+$/i.test(sku)) continue; // the search is fuzzy; keep exact diamond codes only
      let meta = {};
      try { meta = v.pricing?.value ? JSON.parse(v.pricing.value) : {}; } catch { meta = {}; }
      out.push({ ...v, sku, meta });
    }
    if (!conn?.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  // If Shopify's search ever ignores the "sku:D-*" filter shape and finds
  // nothing, fall back to reading every variant once.
  if (!out.length && query === VARIANTS_QUERY) {
    return listDiamondVariants(domain, token, VARIANTS_QUERY.replace(', query: "sku:D-*"', ''));
  }
  return out;
}

async function fetchState(sku) {
  const { item } = await fetchDiamondBySku(sku);
  return item;
}

const pricingMeta = (v, patch) => ({
  ownerId: v.id, namespace: 'eleve', key: 'pricing', type: 'json',
  value: JSON.stringify({ ...v.meta, ...patch }),
});

async function writePrice(domain, token, v, price, karat, rules) {
  const d = priceWithDiscount(price, rules, { sku: v.sku, karat });
  const data = await shopifyGraphql(domain, token, UPDATE_MUTATION, {
    productId: v.product.id,
    variants: [{
      id: v.id,
      price: d.price.toFixed(2),
      compareAtPrice: d.compareAtPrice != null ? d.compareAtPrice.toFixed(2) : null,
      metafields: [{
        namespace: 'eleve', key: 'pricing', type: 'json',
        value: JSON.stringify({ ...v.meta, base: price, karat: karat ?? v.meta?.karat ?? null }),
      }],
    }],
  });
  const errs = data?.productVariantsBulkUpdate?.userErrors || [];
  if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
}

async function runWatch() {
  const summary = {
    startedAt: new Date().toISOString(),
    checked: 0, priceUpdated: 0, soldOut: 0, restocked: 0, skippedHiding: false, errors: [],
  };
  const { token, domain } = await getShopifyToken();
  const [variants, rules] = await Promise.all([listDiamondVariants(domain, token), getDiscountRulesSafe()]);

  const results = new Map();
  let next = 0;
  const worker = async () => {
    while (next < variants.length) {
      const v = variants[next++];
      try {
        results.set(v.sku, { ok: true, item: await fetchState(v.sku) });
      } catch (err) {
        results.set(v.sku, { ok: false, error: err?.message || String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const answered = [...results.values()].filter((r) => r.ok);
  const unavailable = answered.filter((r) => !r.item?.available).length;
  summary.checked = answered.length;
  const gwebLooksBroken = answered.length === 0 || unavailable / answered.length > MAX_MISS_SHARE;
  summary.skippedHiding = gwebLooksBroken && unavailable > 0;

  for (const v of variants) {
    const r = results.get(v.sku);
    if (!r?.ok) {
      summary.errors.push({ sku: v.sku, error: r?.error });
      continue;
    }
    try {
      const item = r.item;
      if (item?.available) {
        const price = resolveDiamondPrice(item);
        const lastBase = Number(v.meta?.base) > 0 ? Number(v.meta.base) : Number(v.price);
        if (price != null && Math.abs(price - lastBase) >= 0.01) {
          await writePrice(domain, token, v, price, item.karat, rules);
          v.meta = { ...v.meta, base: price, karat: item.karat ?? v.meta?.karat ?? null };
          summary.priceUpdated += 1;
        }
        if (v.meta?.gwebSold) {
          await setDiamondAvailability(domain, token, numericId(v.id), true);
          await shopifyGraphql(domain, token, META_MUTATION, { metafields: [pricingMeta(v, { gwebSold: false })] });
          summary.restocked += 1;
          await sleep(PAUSE_MS);
        }
        continue;
      }

      // Sold / qty 0 / gone in GWEB.
      if (gwebLooksBroken || v.meta?.gwebSold) continue;
      if (Number(v.inventoryQuantity) <= 0) continue; // already sold out (e.g. sold online)
      await sleep(RECHECK_MS);
      const again = await fetchState(v.sku);
      if (again?.available) continue; // hiccup
      await setDiamondAvailability(domain, token, numericId(v.id), false);
      await shopifyGraphql(domain, token, META_MUTATION, { metafields: [pricingMeta(v, { gwebSold: true })] });
      summary.soldOut += 1;
      await sleep(PAUSE_MS);
    } catch (err) {
      summary.errors.push({ sku: v.sku, error: err?.message || String(err) });
    }
  }

  summary.finishedAt = new Date().toISOString();
  if (summary.priceUpdated || summary.soldOut || summary.restocked || summary.errors.length) {
    console.log('[diamond-watch]', JSON.stringify({ ...summary, errors: summary.errors.slice(0, 5) }));
  }
  return summary;
}

/**
 * Run one watch cycle (or join the one running). Skips if the last cycle
 * started less than 15s ago. Never throws.
 */
export function watchDiamonds({ force = false } = {}) {
  if (W.running) return W.running;
  if (!force && Date.now() - W.lastStart < MIN_GAP_MS) return Promise.resolve(W.lastRun);
  W.lastStart = Date.now();
  W.running = runWatch()
    .then((s) => { W.lastRun = s; return s; })
    .catch((err) => {
      W.lastRun = { error: err?.message || String(err), finishedAt: new Date().toISOString() };
      console.error('[diamond-watch] failed:', W.lastRun.error);
      return W.lastRun;
    })
    .finally(() => { W.running = null; });
  return W.running;
}

export function getDiamondWatchStatus() {
  return { running: Boolean(W.running), lastRun: W.lastRun };
}
