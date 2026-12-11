import { NextResponse, after } from 'next/server';
import { syncGoldSku } from '../../../../../lib/goldSync';
import { watchDiamonds } from '../../../../../lib/diamondWatch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * GWEB instant hook. GWEB's Sup/signals.py already POSTs here on every
 * Fn6 save (price edit, sale, return) as soon as its ECOMMERCE_URL setting
 * points at this dashboard. The path and spelling ("prouduct") are GWEB's,
 * kept as-is so GWEB needs no code change.
 *
 * Safe to be public: it only makes the dashboard re-read this code from
 * GWEB's own public lookup; nothing in the request body is trusted.
 */
async function handle(_request, { params }) {
  const { mco } = await params;
  const result = await syncGoldSku(decodeURIComponent(String(mco || '')));
  // Any GWEB activity is also a good moment to look at the diamonds
  // (at most once per 15s; matters on hosts with no background timers).
  after(() => watchDiamonds());
  return NextResponse.json(result);
}

export const POST = handle;
export const GET = handle;
