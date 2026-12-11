'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Loader2, Pencil, Percent, Plus, RefreshCw, Trash2, TriangleAlert, X } from 'lucide-react';
import DashboardShell from '../../components/DashboardShell';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Checkbox } from '../../components/ui/checkbox';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { Switch } from '../../components/ui/switch';
import { Textarea } from '../../components/ui/textarea';
import { adminFetch } from '../../lib/adminFetch';
import {
  applyRule, describeRule, normalizeRule, parseCodes, ruleStatus, validateRule,
} from '../../lib/discounts';

const STATUS_BADGE = {
  active: { label: 'Live', variant: 'success' },
  scheduled: { label: 'Scheduled', variant: 'warning' },
  expired: { label: 'Ended', variant: 'secondary' },
  off: { label: 'Off', variant: 'secondary' },
};

const EMPTY_FORM = {
  id: null, name: '', type: 'percent', value: '', scope: 'all', codesText: '',
  karats: [], active: true, startsAt: '', endsAt: '',
};

// <input type="datetime-local"> works in local time without a zone.
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(v) {
  return v ? new Date(v).toISOString() : null;
}
function when(rule) {
  const f = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  if (rule.startsAt && rule.endsAt) return `${f(rule.startsAt)} → ${f(rule.endsAt)}`;
  if (rule.startsAt) return `From ${f(rule.startsAt)}`;
  if (rule.endsAt) return `Until ${f(rule.endsAt)}`;
  return 'No end date';
}
const egp = (n) => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })} EGP`;

function ruleFromForm(form) {
  return normalizeRule({
    id: form.id || undefined,
    name: form.name,
    type: form.type,
    value: form.value === '' ? NaN : Number(form.value),
    scope: form.scope,
    codes: form.scope === 'codes' ? parseCodes(form.codesText) : [],
    karats: form.karats,
    active: form.active,
    startsAt: fromLocalInput(form.startsAt),
    endsAt: fromLocalInput(form.endsAt),
  });
}

function ApplyStatus({ apply, onReapply, busy }) {
  if (!apply) return null;
  if (apply.running) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 size={14} className="animate-spin" />
        Updating the store… {apply.checked || 0} products checked, {apply.changed || 0} prices changed
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 flex-wrap text-sm">
      {apply.error ? (
        <span className="inline-flex items-center gap-1.5 text-amber-700">
          <TriangleAlert size={14} /> Last update failed: {apply.error}
        </span>
      ) : apply.finishedAt ? (
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <CheckCircle2 size={14} className="text-emerald-600" />
          Store up to date · {new Date(apply.finishedAt).toLocaleTimeString()} · {apply.changed} prices changed
          {apply.errors?.length ? ` · ${apply.errors.length} could not be updated` : ''}
        </span>
      ) : null}
      <Button size="sm" variant="outline" onClick={onReapply} disabled={busy} className="gap-1.5">
        <RefreshCw size={13} /> Apply to store again
      </Button>
    </div>
  );
}

export default function DiscountsPage() {
  const [rules, setRules] = useState([]);
  const [apply, setApply] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState(null); // null = closed
  const [formError, setFormError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await adminFetch('/api/admin/discounts');
      setRules(data.rules || []);
      setApply(data.apply);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Follow the store update while it runs.
  useEffect(() => {
    if (!apply?.running) return undefined;
    const t = setInterval(async () => {
      try { setApply(await adminFetch('/api/admin/discounts/apply')); } catch { /* keep polling */ }
    }, 2000);
    return () => clearInterval(t);
  }, [apply?.running]);

  const saveAll = async (next) => {
    setSaving(true);
    setError('');
    try {
      const data = await adminFetch('/api/admin/discounts', { method: 'PUT', body: { rules: next } });
      setRules(data.rules || []);
      setApply({ ...(data.apply || {}), running: true });
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const submitForm = async () => {
    const rule = ruleFromForm(form);
    const problem = validateRule(rule);
    if (problem) { setFormError(problem); return; }
    const next = form.id ? rules.map((r) => (r.id === form.id ? rule : r)) : [...rules, rule];
    if (await saveAll(next)) { setForm(null); setFormError(''); }
  };

  const edit = (r) => {
    setFormError('');
    setForm({
      id: r.id, name: r.name, type: r.type, value: String(r.value), scope: r.scope,
      codesText: r.codes.join('\n'), karats: r.karats, active: r.active,
      startsAt: toLocalInput(r.startsAt), endsAt: toLocalInput(r.endsAt),
    });
  };

  const remove = async (r) => {
    if (!window.confirm(`Delete "${r.name}"? Prices go back to GWEB's price on the store.`)) return;
    await saveAll(rules.filter((x) => x.id !== r.id));
  };

  const toggle = (r) => saveAll(rules.map((x) => (x.id === r.id ? { ...x, active: !x.active } : x)));

  const reapply = async () => {
    try { setApply(await adminFetch('/api/admin/discounts/apply', { method: 'POST' })); } catch (err) { setError(err.message); }
  };

  const preview = useMemo(() => {
    if (!form || form.value === '') return null;
    const rule = ruleFromForm(form);
    if (validateRule({ ...rule, name: rule.name || 'x', codes: rule.codes.length ? rule.codes : ['x'] })) return null;
    const example = 100000;
    return `Example: a ${egp(example)} piece shows ${egp(example)} crossed out and sells for ${egp(applyRule(example, rule))}.`;
  }, [form]);

  return (
    <DashboardShell>
      <div className="space-y-5 max-w-5xl">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <div className="flex items-center gap-2">
              <Percent size={20} />
              <h1 className="text-xl font-bold tracking-tight">Discounts</h1>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5 max-w-2xl">
              Discounts apply on top of GWEB&apos;s price. On the store the GWEB price shows crossed out and the
              customer pays the discounted price. When GWEB&apos;s price changes, the discount follows it. If more than
              one discount fits a piece, the biggest one is used.
            </p>
          </div>
          {!form && (
            <Button onClick={() => { setForm({ ...EMPTY_FORM }); setFormError(''); }} className="gap-1.5">
              <Plus size={14} /> New discount
            </Button>
          )}
        </div>

        <ApplyStatus apply={apply} onReapply={reapply} busy={saving || apply?.running} />
        {error && <div className="scan-error"><TriangleAlert size={15} className="shrink-0" /><span>{error}</span></div>}

        {form && (
          <div className="border rounded-xl bg-card p-4 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">{form.id ? 'Edit discount' : 'New discount'}</h2>
              <Button size="sm" variant="ghost" onClick={() => setForm(null)} aria-label="Close"><X size={14} /></Button>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="d-name">Name</Label>
                <Input id="d-name" value={form.name} placeholder="e.g. Eid offer" onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="d-value">Discount</Label>
                <div className="flex gap-2">
                  <Input id="d-value" type="number" min="0" step="any" value={form.value}
                    onChange={(e) => setForm({ ...form, value: e.target.value })} className="flex-1" />
                  <select aria-label="Discount type" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}
                    className="h-9 rounded-lg border border-input bg-transparent px-3 text-sm">
                    <option value="percent">% off</option>
                    <option value="amount">EGP off each piece</option>
                  </select>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="d-scope">Applies to</Label>
                <select id="d-scope" value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}
                  className="h-9 w-full rounded-lg border border-input bg-transparent px-3 text-sm">
                  <option value="all">All products</option>
                  <option value="gold">Gold products only</option>
                  <option value="diamond">Diamond pieces only</option>
                  <option value="codes">Specific product codes</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <span className="text-sm font-medium">Karat (optional)</span>
                <div className="flex gap-4 h-9 items-center">
                  {[18, 21, 24].map((k) => (
                    <label key={k} className="flex items-center gap-1.5 text-sm cursor-pointer">
                      <Checkbox checked={form.karats.includes(k)}
                        onCheckedChange={(v) => setForm({ ...form, karats: v ? [...form.karats, k] : form.karats.filter((x) => x !== k) })} />
                      {k}K
                    </label>
                  ))}
                  <span className="text-[11px] text-muted-foreground">none ticked = any karat</span>
                </div>
              </div>

              {form.scope === 'codes' && (
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="d-codes">Product codes</Label>
                  <Textarea id="d-codes" rows={4} value={form.codesText} className="font-mono text-xs"
                    placeholder={'One per line or comma-separated. Gold: the GWEB code (e.g. 22000100). Diamonds: D-1045.'}
                    onChange={(e) => setForm({ ...form, codesText: e.target.value })} />
                  <p className="text-[11px] text-muted-foreground">{parseCodes(form.codesText).length} codes</p>
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="d-start">Starts (optional)</Label>
                <Input id="d-start" type="datetime-local" value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="d-end">Ends (optional)</Label>
                <Input id="d-end" type="datetime-local" value={form.endsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })} />
              </div>
            </div>

            <label className="flex items-center gap-2 text-sm">
              <Switch checked={form.active} onCheckedChange={(v) => setForm({ ...form, active: v })} />
              Discount is on
            </label>

            {preview && <p className="text-xs text-muted-foreground">{preview}</p>}
            {formError && <p className="text-xs text-red-600">{formError}</p>}

            <div className="flex gap-2">
              <Button onClick={submitForm} disabled={saving} className="gap-1.5">
                {saving && <Loader2 size={13} className="animate-spin" />} Save and apply to store
              </Button>
              <Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
            </div>
          </div>
        )}

        <div className="border rounded-xl overflow-x-auto bg-card">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="text-left p-3 font-medium">Discount</th>
                <th className="text-left p-3 font-medium">When</th>
                <th className="text-left p-3 font-medium">Status</th>
                <th className="text-left p-3 font-medium">On</th>
                <th className="p-3" />
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={5} className="p-8 text-center text-muted-foreground"><Loader2 size={16} className="animate-spin inline mr-2" />Loading…</td></tr>
              ) : rules.length === 0 ? (
                <tr><td colSpan={5} className="p-8 text-center text-muted-foreground">No discounts yet. Prices on the store are GWEB&apos;s prices.</td></tr>
              ) : rules.map((r) => {
                const st = STATUS_BADGE[ruleStatus(r)];
                return (
                  <tr key={r.id} className="border-t">
                    <td className="p-3">
                      <div className="font-medium">{r.name}</div>
                      <div className="text-xs text-muted-foreground">{describeRule(r)}</div>
                    </td>
                    <td className="p-3 text-xs">{when(r)}</td>
                    <td className="p-3"><Badge variant={st.variant}>{st.label}</Badge></td>
                    <td className="p-3"><Switch checked={r.active} disabled={saving} onCheckedChange={() => toggle(r)} aria-label={`Turn ${r.name} on or off`} /></td>
                    <td className="p-3 text-right whitespace-nowrap">
                      <Button size="sm" variant="ghost" onClick={() => edit(r)} aria-label={`Edit ${r.name}`}><Pencil size={14} /></Button>
                      <Button size="sm" variant="ghost" onClick={() => remove(r)} disabled={saving} aria-label={`Delete ${r.name}`}><Trash2 size={14} /></Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </DashboardShell>
  );
}
