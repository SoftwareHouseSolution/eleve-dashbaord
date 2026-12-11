import { NextResponse } from 'next/server';
import { watchDiamonds, getDiamondWatchStatus } from '../../../../lib/diamondWatch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * GET — run one diamond watch cycle now and return what changed
 * (price updates, sold out, back in stock). Safe to call often: cycles
 * closer than 15s apart are skipped. ?status=1 only returns the last run.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  if (searchParams.get('status')) return NextResponse.json(getDiamondWatchStatus());
  const result = await watchDiamonds();
  return NextResponse.json(result || getDiamondWatchStatus());
}
