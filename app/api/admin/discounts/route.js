import { NextResponse } from 'next/server';
import { requireAdmin } from '../../../../lib/adminAuth';
import { getDiscountRules, saveDiscountRules } from '../../../../lib/eleveStore';
import { normalizeRule, validateRule } from '../../../../lib/discounts';
import { applyDiscountsNow, getApplyStatus } from '../../../../lib/discountApply';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET — all discount rules + the last apply run. */
export async function GET(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  try {
    const rules = await getDiscountRules();
    return NextResponse.json({ rules, apply: getApplyStatus() });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 502 });
  }
}

/**
 * PUT { rules: [...] } — save the full list, then apply it to every product
 * on Shopify in the background (old price crossed out, new price charged).
 */
export async function PUT(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!Array.isArray(body?.rules)) {
    return NextResponse.json({ error: 'rules must be a list' }, { status: 400 });
  }
  const rules = body.rules.map((r) => normalizeRule({ ...r, updatedAt: new Date().toISOString() }));
  for (const rule of rules) {
    const problem = validateRule(rule);
    if (problem) return NextResponse.json({ error: `${rule.name}: ${problem}` }, { status: 400 });
  }
  try {
    const saved = await saveDiscountRules(rules);
    applyDiscountsNow('saved');
    return NextResponse.json({ rules: saved, apply: getApplyStatus() });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 502 });
  }
}
