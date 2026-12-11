import { getShopifyToken } from './shopify';
import { shopifyGraphql } from './shopifyProductLookup';
import { fetchFn6ByMco, roundedFn6Price } from './fn6Server';
import { putShopifyVariantPrice } from './refreshVariantPrice';
import { setVariantMetafields } from './diamondServer';
import { processOrderLineForChains, setVariantAvailability } from './codeChainService';

/**
 * Keep GOLD items on Shopify in line with GWEB between gold-rate changes.
 * No GWEB change needed.
 *
 * Why: GWEB pushes gold prices to the dashboard only when the gold or
 * dollar RATE changes (Cod/signals.py -> full sweep). When the admin edits
 * one item (making charge, weight, price) or sells it in the shop, GWEB
 * sends that to its old ECOMMERCE_URL, which is not this dashboard — so
 * the site kept the old price and kept selling sold pieces.
 *
 * What: every run (same interval as the diamond sync, admin setting) we
 * take each gold variant on Shopify and ask GWEB's public lookup
 * /Sup/api/fn6/by-mco/<code>/ (only items still for sale answer 200):
 *   200 -> price differs from what we last wrote? write it (discounts kept).
 *          Hidden earlier by this sync? make it available again.
 *   404 -> sold / taken off sale in GWEB. After 2 runs in a row (one GWEB
 *          hiccup must not hide stock): if the code is the active code of a
 *          code chain, advance to the next piece (same as an online sale);
 *          otherwise mark the variant sold out. Remembered in the variant's
 *          eleve.pricing metafield (gwebSold: true) so it can be restocked.
 * Safety: if more than 30% of checked items answer 404 in one run, GWEB is
 * treated as unreliable and nothing is hidden that run.
 */

const CONCURRENCY = 4;
const MISSES_TO_HIDE = 2;
const MAX_MISS_SHARE = 0.3;
const PAUSE_MS = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const G = (globalThis.__eleveGoldSync ||= { running: null, lastRun: null, misses: new Map() });

const VARIANTS_QUERY = `
  query GoldSyncVariants($first: Int!, $after: String) {
    productVariants(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        sku
        price
        inventoryQuantity
        product { id status }
        pricing: metafield(namespace: "eleve", key: "pricing") { value }
      }
    }
  }
`;

const DIAMOND_RE = /^D-/i;
const numericId = (gid) => String(gid).split('/').pop();

async function listGoldVariants(domain, token) {
  const out = [];
  let after = null;
  for (;;) {
    const data = await shopifyGraphql(domain, token, VARIANTS_QUERY, { first: 250, after });
    const conn = data?.productVariants;
    for (const v of conn?.nodes || []) {
      const sku = String(v.sku || '').trim();
      if (!sku || DIAMOND_RE.test(sku)) continue;
      let meta = {};
      try { meta = v.pricing?.value ? JSON.parse(v.pricing.value) : {}; } catch { meta = {}; }
      out.push({ ...v, sku, meta });
    }
    if (!conn?.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return out;
}

async function setPricingMeta(domain, token, v, patch) {
  const value = { ...v.meta, ...patch };
  await setVariantMetafields(domain, token, numericId(v.id), [{
    namespace: 'eleve', key: 'pricing', type: 'json', value: JSON.stringify(value),
  }]);
}

async function runGoldSync() {
  const summary = {
    startedAt: new Date().toISOString(),
    checked: 0, priceUpdated: 0, soldOut: 0, advanced: 0, restocked: 0,
    notForSale: 0, skippedHiding: false, errors: [],
  };
  const { token, domain } = await getShopifyToken();
  const variants = await listGoldVariants(domain, token);

  // 1) Ask GWEB about every code.
  const results = new Map();
  let next = 0;
  const worker = async () => {
    while (next < variants.length) {
      const v = variants[next++];
      try {
        const { item } = await fetchFn6ByMco(v.sku);
        results.set(v.sku, { ok: true, item });
      } catch (err) {
        results.set(v.sku, { ok: false, error: err?.message || String(err) });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const answered = [...results.values()].filter((r) => r.ok);
  const missing = answered.filter((r) => !r.item).length;
  summary.checked = answered.length;
  summary.notForSale = missing;
  const gwebLooksBroken = answered.length === 0 || missing / answered.length > MAX_MISS_SHARE;
  if (gwebLooksBroken) summary.skippedHiding = true;

  // 2) Apply what changed.
  for (const v of variants) {
    const r = results.get(v.sku);
    if (!r?.ok) {
      if (r?.error) summary.errors.push({ sku: v.sku, error: r.error });
      continue;
    }
    try {
      if (r.item) {
        G.misses.delete(v.sku);
        const gwebPrice = roundedFn6Price(r.item);
        const lastBase = Number(v.meta?.base) > 0 ? Number(v.meta.base) : Number(v.price);
        if (gwebPrice && Math.abs(Number(gwebPrice) - lastBase) >= 0.5) {
          await putShopifyVariantPrice(domain, token, v.id, gwebPrice, { sku: v.sku, karat: r.item.co });
          summary.priceUpdated += 1;
          await sleep(PAUSE_MS);
        }
        if (v.meta?.gwebSold) {
          await setVariantAvailability(domain, token, numericId(v.id), true);
          await setPricingMeta(domain, token, { ...v, meta: { ...v.meta, base: Number(gwebPrice || lastBase) } }, { gwebSold: false });
          summary.restocked += 1;
          await sleep(PAUSE_MS);
        }
        continue;
      }

      // Not for sale in GWEB.
      if (gwebLooksBroken || v.meta?.gwebSold) continue;
      if (Number(v.inventoryQuantity) <= 0) continue; // already sold out (e.g. sold online)
      const misses = (G.misses.get(v.sku) || 0) + 1;
      G.misses.set(v.sku, misses);
      if (misses < MISSES_TO_HIDE) continue;

      const productId = numericId(v.product?.id);
      let result = { advanced: false };
      try {
        result = await processOrderLineForChains(domain, token, productId, v.sku, v.sku);
      } catch (err) {
        result = { advanced: false, reason: err?.message };
      }
      if (result.advanced) {
        summary.advanced += 1; // listing now shows the next piece of the same design
      } else {
        await setVariantAvailability(domain, token, numericId(v.id), false);
        await setPricingMeta(domain, token, v, { gwebSold: true });
        summary.soldOut += 1;
      }
      G.misses.delete(v.sku);
      await sleep(PAUSE_MS);
    } catch (err) {
      summary.errors.push({ sku: v.sku, error: err?.message || String(err) });
    }
  }

  summary.finishedAt = new Date().toISOString();
  console.log('[gold-sync]', JSON.stringify({ ...summary, errors: summary.errors.slice(0, 5) }));
  return summary;
}

/** Start (or join) a gold sync run. Never throws. */
export function goldSync() {
  if (!G.running) {
    G.running = runGoldSync()
      .then((s) => { G.lastRun = s; return s; })
      .catch((err) => {
        G.lastRun = { error: err?.message || String(err), finishedAt: new Date().toISOString() };
        console.error('[gold-sync] failed:', G.lastRun.error);
        return G.lastRun;
      })
      .finally(() => { G.running = null; });
  }
  return G.running;
}

export function getGoldSyncStatus() {
  return { running: Boolean(G.running), lastRun: G.lastRun };
}
