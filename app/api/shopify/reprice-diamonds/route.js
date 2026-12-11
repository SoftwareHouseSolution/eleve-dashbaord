import { NextResponse } from 'next/server';
import { getLastDiamondReprice, repriceListedDiamonds } from '../../../../lib/diamondReprice';
import { goldSync, getGoldSyncStatus } from '../../../../lib/goldSync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST — "Sync with GWEB now": diamonds (prices, sold) then gold (prices,
 * sold in GWEB, back in stock). Runs in the background.
 */
export async function POST() {
  const state = getLastDiamondReprice();
  if (!state.running) {
    repriceListedDiamonds()
      .catch((err) => console.error('[diamond-reprice] failed:', err))
      .finally(() => goldSync());
  } else {
    goldSync();
  }
  return NextResponse.json({ started: true });
}

/** GET — status of the current / last runs. */
export async function GET() {
  return NextResponse.json({ ...getLastDiamondReprice(), gold: getGoldSyncStatus() });
}
