import { NextResponse } from 'next/server';
import { requireAdmin } from '../../../../../lib/adminAuth';
import { applyDiscountsNow, getApplyStatus } from '../../../../../lib/discountApply';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST — re-apply all discounts to Shopify now (runs in the background). */
export async function POST(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  applyDiscountsNow('manual');
  return NextResponse.json(getApplyStatus());
}

/** GET — progress / result of the current or last run. */
export async function GET(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  return NextResponse.json(getApplyStatus());
}
