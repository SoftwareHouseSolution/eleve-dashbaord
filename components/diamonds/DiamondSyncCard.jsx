'use client';

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Loader2, RefreshCw, TriangleAlert } from 'lucide-react';
import { adminFetch } from '../../lib/adminFetch';
import { Button } from '../ui/button';

const LABELS = { 0: 'Off (sync with the button only)', 1: 'Every 1 minute', 2: 'Every 2 minutes', 5: 'Every 5 minutes', 10: 'Every 10 minutes', 15: 'Every 15 minutes', 30: 'Every 30 minutes', 60: 'Every hour' };

function time(iso) {
  return iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
}

/**
 * GWEB → dashboard → Shopify sync for diamond prices.
 * The admin picks how often it runs on its own, and can sync right away.
 */
export default function DiamondSyncCard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await adminFetch('/api/admin/settings'));
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  const changeInterval = async (value) => {
    setSaving(true);
    setMessage('');
    try {
      setData(await adminFetch('/api/admin/settings', { method: 'PUT', body: { diamondSyncMinutes: Number(value) } }));
      setMessage('Saved.');
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const syncNow = async () => {
    setSyncing(true);
    setMessage('');
    try {
      await fetch('/api/shopify/reprice-diamonds', { method: 'POST' });
      setMessage('Syncing with GWEB now… prices on the site update within a few minutes.');
      setTimeout(load, 3000);
    } catch (err) {
      setError(err.message);
    } finally {
      setSyncing(false);
    }
  };

  const s = data?.diamondSync;
  const last = data?.lastShopifySync?.lastRun;
  const gold = data?.gold?.lastRun;
  const minutes = data?.settings?.diamondSyncMinutes;

  return (
    <div className="border rounded-xl bg-card p-4 space-y-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold">GWEB sync (gold and diamonds)</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Price changes and pieces sold in GWEB reach the site automatically, for gold and diamonds.
          </p>
        </div>
        <Button size="sm" onClick={syncNow} disabled={syncing || s?.scanning} className="gap-1.5">
          {syncing || s?.scanning ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
          Sync with GWEB now
        </Button>
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        <label htmlFor="diamond-sync-interval" className="text-xs font-medium">Sync automatically</label>
        <select
          id="diamond-sync-interval"
          className="h-9 rounded-lg border border-input bg-transparent px-3 text-sm"
          value={minutes ?? ''}
          disabled={!data || saving}
          onChange={(e) => changeInterval(e.target.value)}
        >
          {(data?.options || [0, 1, 2, 5, 10, 15, 30, 60]).map((m) => (
            <option key={m} value={m}>{LABELS[m] || `Every ${m} minutes`}</option>
          ))}
        </select>
        {saving && <Loader2 size={13} className="animate-spin text-muted-foreground" />}
      </div>

      {s && (
        <div className="text-[11px] text-muted-foreground flex flex-wrap gap-x-4 gap-y-1">
          <span>Last check: {time(s.lastScanAt)}</span>
          <span>Next check: {minutes === 0 ? 'off' : time(s.nextScanAt)}</span>
          <span>{s.pieces} pieces in GWEB</span>
          {last?.finishedAt && !last.error && (
            <span className="inline-flex items-center gap-1">
              <CheckCircle2 size={11} className="text-emerald-600" />
              Diamonds updated {time(last.finishedAt)} ({last.updated || 0} prices, {last.soldOut || 0} sold out)
            </span>
          )}
          {gold?.finishedAt && !gold.error && (
            <span className="inline-flex items-center gap-1">
              <CheckCircle2 size={11} className="text-emerald-600" />
              Gold checked {time(gold.finishedAt)} ({gold.checked} items, {gold.priceUpdated} prices changed,
              {' '}{gold.soldOut + gold.advanced} sold in GWEB{gold.restocked ? `, ${gold.restocked} back in stock` : ''})
            </span>
          )}
        </div>
      )}
      {(s?.lastError || last?.error || gold?.error) && (
        <p className="text-[11px] text-amber-700 inline-flex items-center gap-1">
          <TriangleAlert size={11} /> Last sync had a problem: {s?.lastError || last?.error || gold?.error}. It retries automatically.
        </p>
      )}
      {gold?.skippedHiding && (
        <p className="text-[11px] text-amber-700 inline-flex items-center gap-1">
          <TriangleAlert size={11} /> GWEB answered oddly on the last gold check, so nothing was marked sold. It checks again on the next run.
        </p>
      )}
      {message && <p className="text-[11px] text-emerald-700">{message}</p>}
      {error && <p className="text-[11px] text-red-600">{error}</p>}
    </div>
  );
}
