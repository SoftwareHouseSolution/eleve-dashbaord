import { getShopifyToken } from './shopify';
import { shopifyGraphql } from './shopifyProductLookup';
import { normalizeRule } from './discounts';

/**
 * Dashboard settings and discount rules, stored as JSON metafields on the
 * Shopify SHOP (namespace "eleve"). Shopify is already the source the
 * dashboard depends on, so this needs no database, survives redeploys, and
 * every dashboard instance reads the same values.
 *
 *   eleve.discounts  -> [rule, ...]              (lib/discounts.js)
 *   eleve.settings   -> { diamondSyncMinutes }
 *
 * Reads are cached briefly; every write clears the cache.
 */

const NAMESPACE = 'eleve';
const CACHE_MS = 30 * 1000;

export const DEFAULT_SETTINGS = { diamondSyncMinutes: 5 };
export const SYNC_MINUTE_OPTIONS = [0, 1, 2, 5, 10, 15, 30, 60];

const C = (globalThis.__eleveStoreCache ||= { values: new Map(), shopId: null });

const READ_QUERY = `
  query EleveStore($key: String!) {
    shop {
      id
      metafield(namespace: "${NAMESPACE}", key: $key) { value }
    }
  }
`;

const WRITE_MUTATION = `
  mutation EleveStoreWrite($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      userErrors { field message }
    }
  }
`;

async function readJson(key, fallback) {
  const hit = C.values.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const { token, domain } = await getShopifyToken();
  const data = await shopifyGraphql(domain, token, READ_QUERY, { key });
  C.shopId = data?.shop?.id || C.shopId;
  let value = fallback;
  const raw = data?.shop?.metafield?.value;
  if (raw) {
    try { value = JSON.parse(raw); } catch { value = fallback; }
  }
  C.values.set(key, { at: Date.now(), value });
  return value;
}

async function writeJson(key, value) {
  const { token, domain } = await getShopifyToken();
  if (!C.shopId) {
    const data = await shopifyGraphql(domain, token, READ_QUERY, { key });
    C.shopId = data?.shop?.id;
  }
  const data = await shopifyGraphql(domain, token, WRITE_MUTATION, {
    metafields: [{
      ownerId: C.shopId,
      namespace: NAMESPACE,
      key,
      type: 'json',
      value: JSON.stringify(value),
    }],
  });
  const errors = data?.metafieldsSet?.userErrors;
  if (errors?.length) throw new Error(errors.map((e) => e.message).join('; '));
  C.values.set(key, { at: Date.now(), value });
  return value;
}

export async function getDiscountRules() {
  const list = await readJson('discounts', []);
  return Array.isArray(list) ? list.map(normalizeRule) : [];
}

export async function saveDiscountRules(rules) {
  return writeJson('discounts', rules.map(normalizeRule));
}

export async function getSettings() {
  const s = await readJson('settings', {});
  return { ...DEFAULT_SETTINGS, ...(s && typeof s === 'object' ? s : {}) };
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  if (!SYNC_MINUTE_OPTIONS.includes(Number(next.diamondSyncMinutes))) {
    throw new Error(`diamondSyncMinutes must be one of ${SYNC_MINUTE_OPTIONS.join(', ')}`);
  }
  next.diamondSyncMinutes = Number(next.diamondSyncMinutes);
  return writeJson('settings', next);
}

/**
 * Rules for the price writers. A short Shopify hiccup must not wipe every
 * discount off the store, so on error this falls back to the last rules it
 * read (however old). Only a fresh process that has never read them gets [].
 */
export async function getDiscountRulesSafe() {
  try {
    return await getDiscountRules();
  } catch (err) {
    console.error('[discounts] could not read rules, using last known:', err?.message || err);
    const last = C.values.get('discounts')?.value;
    return Array.isArray(last) ? last.map(normalizeRule) : [];
  }
}
