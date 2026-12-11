import { getPublicApiBaseUrl } from './publicEnv';
import { getShopifyToken } from './shopify';
import { findShopifyProduct } from './shopifyProductLookup';
import { fetchFn6ByMco } from './fn6Server';
import { isDiamondSku, resolveDiamondPrice, diamondMetafields } from './diamond';
import { fetchDiamondBySku, setVariantMetafields, setDiamondAvailability } from './diamondServer';
import { priceWithDiscount } from './discounts';
import { getDiscountRulesSafe } from './eleveStore';
import { resolveFn6Price, goldPriceForKarat } from './fn6Price';
import {
  formatGwebWeightDisplay,
  upsertVariantGwebWeightMetafield,
  upsertVariantGwebPrcMetafield,
  upsertVariantGwebPrcusMetafield,
  upsertVariantGwebPr18UsedMetafield,
} from './gwebWeightMetafield';

const DEFAULT_THROTTLE_MS = 5000;
const throttleMap = new Map();

function getThrottleMs() {
  const raw = process.env.SHOPIFY_REFRESH_PRICE_THROTTLE_MS;
  const n = raw != null && raw !== '' ? Number(raw) : DEFAULT_THROTTLE_MS;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_THROTTLE_MS;
}

function isThrottledPut(sku, suffix = '') {
  const key = suffix ? `${sku}:${suffix}` : sku;
  const lastPut = throttleMap.get(key);
  return lastPut != null && Date.now() - lastPut < getThrottleMs();
}

function markPut(sku, suffix = '') {
  const key = suffix ? `${sku}:${suffix}` : sku;
  throttleMap.set(key, Date.now());
}

/**
 * Write a GWEB price to one Shopify variant.
 *
 * With `ctx` ({ sku, karat }) the admin's discount rules are applied:
 *   variant.price            = discounted price (what cart/checkout charge)
 *   variant.compare_at_price = GWEB price, shown crossed out by the theme
 *                              (null when no discount -> clears an old one)
 *   eleve.pricing metafield  = { base, karat } so discounts can be
 *                              re-applied later without asking GWEB again.
 * Without ctx the price is written as-is (legacy behaviour).
 */
export async function putShopifyVariantPrice(domain, token, variantId, basePriceStr, ctx = null) {
  const numericId = String(variantId).replace(/^gid:\/\/shopify\/ProductVariant\//, '');
  let price = basePriceStr;
  let compareAt;
  if (ctx?.sku) {
    const rules = await getDiscountRulesSafe();
    const r = priceWithDiscount(Number(basePriceStr), rules, ctx);
    price = r.price.toFixed(2);
    compareAt = r.compareAtPrice != null ? r.compareAtPrice.toFixed(2) : null;
  }

  const res = await fetch(
    `https://${domain}/admin/api/2024-10/variants/${numericId}.json`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token,
      },
      body: JSON.stringify({
        variant: {
          id: Number(numericId),
          price,
          ...(compareAt !== undefined ? { compare_at_price: compareAt } : {}),
        },
      }),
    },
  );

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = typeof data.errors === 'object'
      ? JSON.stringify(data.errors)
      : (data.errors || 'Shopify API error');
    throw new Error(errMsg);
  }

  if (ctx?.sku) {
    try {
      await setVariantMetafields(domain, token, numericId, [{
        namespace: 'eleve',
        key: 'pricing',
        type: 'json',
        value: JSON.stringify({ base: Number(basePriceStr), karat: ctx.karat != null ? Number(ctx.karat) : null }),
      }]);
    } catch { /* non-fatal: the price itself landed */ }
  }
  return { price, compareAtPrice: compareAt ?? null };
}

/**
 * Fetch GWEB FN6 by MCO/SKU; sync Shopify variant price and custom.gweb_weight metafield.
 *
 * `force` bypasses the write throttle and turns a gold-rate fetch failure
 * into a thrown error instead of a silent no-op. The throttle exists to
 * protect the bulk catalog sweep from Shopify's rate limit; it must never
 * gate a just-in-time refresh for the 1-3 SKUs an actual customer is
 * checking out with — a caller (add-to-cart / checkout intercept) that
 * gets back `updated: false` there would otherwise let payment proceed on
 * a stale price. Pass `force: true` from any customer-facing price sync.
 *
 * @param {string} sku
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ found: boolean, price?: string, currency?: string, updated?: boolean, weight?: string|null }>}
 */
export async function refreshVariantPrice(sku, { force = false } = {}) {
  if (isDiamondSku(sku)) return refreshDiamondVariantPrice(sku, { force });

  const { item, normalizedSku } = await fetchFn6ByMco(sku);
  if (!item) {
    return { found: false };
  }

  const rawWeight = item?.go_cr;
  const weightStr = rawWeight != null && rawWeight !== ''
    ? `${Number(rawWeight).toFixed(3)} g`
    : null;

  const { token, domain } = await getShopifyToken();
  const shopify = await findShopifyProduct(domain, token, { sku: normalizedSku });

  if (!shopify.found || !shopify.variantId) {
    return { found: false };
  }

  // Fetch the gold rate so the per-karat rate can be recorded alongside the
  // price. A JIT/checkout call must not silently proceed without one —
  // better to fail the add-to-cart than let it through on an unverified price.
  const base = getPublicApiBaseUrl();
  let rates = null;
  try {
    const rateRes = await fetch(`${base}/Sup/api/gold-rate/`, { cache: 'no-store' });
    if (!rateRes.ok) {
      throw new Error(`gold-rate fetch failed: ${rateRes.status}`);
    }
    rates = await rateRes.json();
  } catch (err) {
    if (force) throw err;
    rates = null;
  }

  let priceStr = null;
  let priceUpdated = false;

  // GWEB's price, at the item's own karat — the same number the bulk sync
  // writes, so a single-SKU refresh can never disagree with a full sweep.
  const rounded = resolveFn6Price(item, rates);
  const goldUsed = goldPriceForKarat(rates, item?.co);

  if (rounded != null && rounded > 0) {
    priceStr = String(rounded);
    if (force || !isThrottledPut(normalizedSku, 'price')) {
      await putShopifyVariantPrice(domain, token, shopify.variantId, priceStr, { sku: normalizedSku, karat: item?.co });
      markPut(normalizedSku, 'price');
      priceUpdated = true;
      // Written atomically with the price so the recorded rate can
      // never disagree with what the price was actually computed from.
      try {
        await upsertVariantGwebPr18UsedMetafield(domain, token, shopify.variantId, goldUsed);
      } catch { /* non-fatal — price already landed */ }
    }
  } else if (force) {
    throw new Error('no usable price for this item — refusing to confirm');
  }

  if (force && !priceUpdated) {
    throw new Error(`price sync failed for ${normalizedSku} — could not confirm Shopify was updated`);
  }

  // Always write the gweb_* metafields so the theme can compute prices locally.
  // Failures are non-fatal — the response is still returned.
  const metafieldErrors = [];
  if (weightStr) {
    try {
      const w = formatGwebWeightDisplay(item?.go_cr);
      if (w) await upsertVariantGwebWeightMetafield(domain, token, shopify.variantId, w);
    } catch (e) {
      metafieldErrors.push({ key: 'gweb_weight', message: e.message });
    }
  }
  const prcRaw = item?.prc;
  if (prcRaw != null && prcRaw !== '' && Number(prcRaw) !== 0) {
    try {
      await upsertVariantGwebPrcMetafield(domain, token, shopify.variantId, prcRaw);
    } catch (e) {
      metafieldErrors.push({ key: 'gweb_prc', message: e.message });
    }
  }
  const prcusRaw = item?.prcus;
  if (prcusRaw != null && prcusRaw !== '' && Number(prcusRaw) !== 0) {
    try {
      await upsertVariantGwebPrcusMetafield(domain, token, shopify.variantId, prcusRaw);
    } catch (e) {
      metafieldErrors.push({ key: 'gweb_prcus', message: e.message });
    }
  }

  return {
    found: true,
    ...(priceStr != null ? { price: priceStr, currency: 'EGP', updated: priceUpdated } : {}),
    ...(weightStr != null ? { weight: weightStr } : {}),
    ...(metafieldErrors.length > 0 ? { metafieldErrors } : {}),
  };
}

/**
 * Diamond version of refreshVariantPrice: GWEB price (s_totus x USD, no
 * rounding) -> variant.price, plus the diamond spec metafields. Same
 * throttle / force semantics as gold.
 */
async function refreshDiamondVariantPrice(sku, { force = false } = {}) {
  const normalizedSku = String(sku || '').trim().toUpperCase();
  const { item } = await fetchDiamondBySku(normalizedSku);
  if (!item) return { found: false };

  const { token, domain } = await getShopifyToken();
  const shopify = await findShopifyProduct(domain, token, { sku: normalizedSku });
  if (!shopify.found || !shopify.variantId) return { found: false };

  const price = resolveDiamondPrice(item);
  if (price == null) {
    if (force) throw new Error('no usable price for this diamond — refusing to confirm');
    return { found: true };
  }

  const priceStr = price.toFixed(2);
  let priceUpdated = false;
  if (force || !isThrottledPut(normalizedSku, 'price')) {
    await putShopifyVariantPrice(domain, token, shopify.variantId, priceStr, { sku: normalizedSku, karat: item.karat });
    markPut(normalizedSku, 'price');
    priceUpdated = true;
  }
  if (force && !priceUpdated) {
    throw new Error(`price sync failed for ${normalizedSku} — could not confirm Shopify was updated`);
  }

  if (!item.available) {
    try {
      await setDiamondAvailability(domain, token, shopify.variantId, false);
    } catch { /* non-fatal */ }
  }

  const metafieldErrors = [];
  try {
    await setVariantMetafields(domain, token, shopify.variantId, diamondMetafields(item));
  } catch (e) {
    metafieldErrors.push({ key: 'diamond_specs', message: e.message });
  }

  return {
    found: true,
    price: priceStr,
    currency: 'EGP',
    updated: priceUpdated,
    ...(metafieldErrors.length > 0 ? { metafieldErrors } : {}),
  };
}
