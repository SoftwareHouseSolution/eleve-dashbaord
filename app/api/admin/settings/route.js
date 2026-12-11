import { NextResponse } from 'next/server';
import { requireAdmin } from '../../../../lib/adminAuth';
import { getSettings, saveSettings, SYNC_MINUTE_OPTIONS } from '../../../../lib/eleveStore';
import { getDiamondSyncStatus, rescheduleDiamondSync, startDiamondStockSync } from '../../../../lib/diamondStock';
import { getLastDiamondReprice } from '../../../../lib/diamondReprice';
import { getGoldSyncStatus } from '../../../../lib/goldSync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function payload(settings) {
  return {
    settings,
    options: SYNC_MINUTE_OPTIONS,
    diamondSync: getDiamondSyncStatus(),
    lastShopifySync: getLastDiamondReprice(),
    gold: getGoldSyncStatus(),
  };
}

/** GET — settings + live status of the diamond GWEB sync. */
export async function GET(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  startDiamondStockSync();
  try {
    return NextResponse.json(payload(await getSettings()));
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 502 });
  }
}

/** PUT { diamondSyncMinutes } — 0 = off; applies right away. */
export async function PUT(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  try {
    const settings = await saveSettings({ diamondSyncMinutes: Number(body?.diamondSyncMinutes) });
    rescheduleDiamondSync();
    return NextResponse.json(payload(settings));
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
