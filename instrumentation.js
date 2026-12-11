/**
 * Next.js runs register() once when the server starts. It starts the
 * background jobs so the store stays current without anyone opening the
 * dashboard:
 *   - diamond stock sync with GWEB (lib/diamondStock.js), on the admin's
 *     chosen interval;
 *   - discount schedule watcher (lib/discountApply.js): re-applies when a
 *     scheduled discount starts or ends.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startDiamondStockSync } = await import('./lib/diamondStock');
    startDiamondStockSync();
    const { startDiscountScheduler } = await import('./lib/discountApply');
    startDiscountScheduler();
  }
}
