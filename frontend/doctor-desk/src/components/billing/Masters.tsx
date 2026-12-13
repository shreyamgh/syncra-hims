import { useCallback, useEffect, useState } from 'react';
import { type BillingPackage, type PackageDefinition, type Payer, type PayerType, billing } from '../../api/billing';
import { type Rate, type TariffPlan, rupees } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import { packageProblems } from '../../emr/billing';
import { Badge, label } from '../ui';

interface Props {
  admin: boolean;
  onError(error: unknown): void;
  onDone(text: string): void;
}

const WARD_CLASSES = ['ALL', 'GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU'];

/**
 * Fixed-price packages (what each covers, for how long, at what price under each tariff) and the
 * payers (schemes, insurers, TPAs, corporates). Everyone at the counter reads; administrators edit.
 */
export function Masters({ admin, onError, onDone }: Props) {
  const [plans, setPlans] = useState<TariffPlan[]>([]);
  const [plan, setPlan] = useState('');
  const [wardClass, setWardClass] = useState('ALL');
  const [packages, setPackages] = useState<BillingPackage[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [payers, setPayers] = useState<Payer[]>([]);

  useEffect(() => {
    billing.plans().then((p) => { setPlans(p); setPlan((cur) => cur || (p.find((x) => x.isDefault)?.code ?? '')); }, onError);
  }, [onError]);
  const loadPackages = useCallback(async () => {
    if (!plan) return;
    try {
      setPackages(await billing.packages(plan, wardClass, admin));
    } catch (error) {
      onError(error);
    }
  }, [plan, wardClass, admin, onError]);
  const loadPayers = useCallback(() => billing.payers(admin).then(setPayers, onError), [admin, onError]);
  useEffect(() => {
    void loadPackages();
  }, [loadPackages]);
  useEffect(() => {
    void loadPayers();
  }, [loadPayers]);

  const pkg = packages?.find((p) => p.code === selected) ?? null;
  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,34rem)]">
      <section aria-label="Packages" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white p-2">
        <div className="mb-2 flex flex-wrap items-end gap-2">
          <h2 className="text-[15px] font-semibold">Packages</h2>
          <label className="text-[11px] text-slate-500">Tariff
            <select className="field h-6 w-48" value={plan} onChange={(e) => setPlan(e.target.value)}>
              {plans.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
            </select>
          </label>
          <label className="text-[11px] text-slate-500">Ward class
            <select className="field h-6 w-32" value={wardClass} onChange={(e) => setWardClass(e.target.value)}>
              {WARD_CLASSES.map((c) => <option key={c} value={c}>{c === 'ALL' ? 'Any' : label(c)}</option>)}
            </select>
          </label>
          {admin && <button type="button" className="btn-primary ml-auto h-6" onClick={() => { setCreating(true); setSelected(null); }}>New package</button>}
        </div>
        <table className="w-full text-[12px]" aria-label="Package list">
          <thead><tr><th className="th">Package</th><th className="th">Department</th><th className="th w-16 text-right">Days</th><th className="th w-28 text-right">Price</th></tr></thead>
          <tbody className="divide-y divide-slate-100">
            {(packages ?? []).map((p) => (
              <tr key={p.code} aria-selected={selected === p.code} onClick={() => { setSelected(p.code); setCreating(false); }}
                className={`cursor-pointer hover:bg-indigo-50 ${selected === p.code ? 'bg-indigo-50' : ''} ${p.active ? '' : 'text-slate-400'}`}>
                <td className="td"><span className="font-medium">{p.name}</span> <span className="font-mono text-[11px] text-slate-500">{p.code}</span>{!p.active && <Badge>Inactive</Badge>}</td>
                <td className="td">{p.department ?? ''}</td>
                <td className="td text-right tabular-nums">{p.validityDays}</td>
                <td className="td text-right tabular-nums">{p.price === undefined ? <span className="text-slate-400">no price</span> : rupees(p.price)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2 className="mb-1 mt-4 text-[15px] font-semibold">Payers</h2>
        <table className="w-full text-[12px]" aria-label="Payer list">
          <thead><tr><th className="th">Payer</th><th className="th">Type</th><th className="th">Tariff</th><th className="th">Pre-auth</th><th className="th text-right">Co-pay</th></tr></thead>
          <tbody className="divide-y divide-slate-100">
            {payers.map((p) => (
              <tr key={p.code} className={p.active ? '' : 'text-slate-400'}>
                <td className="td"><span className="font-medium">{p.name}</span> <span className="font-mono text-[11px] text-slate-500">{p.code}</span></td>
                <td className="td">{p.scheme ?? label(p.payerType)}</td>
                <td className="td">{p.tariffPlanName}</td>
                <td className="td">{p.requiresPreauth ? 'Required' : 'No'}</td>
                <td className="td text-right tabular-nums">{p.copayPercent}%</td>
              </tr>
            ))}
          </tbody>
        </table>
        {admin && <PayerForm plans={plans} onError={onError} onSaved={async (p) => { onDone(`Payer ${p.name} added`); await loadPayers(); }} />}
      </section>
      <aside aria-label="Package detail" className="min-h-0 overflow-y-auto bg-slate-50 p-3">
        {creating ? (
          <PackageForm plans={plans} onCancel={() => setCreating(false)} onError={onError}
            onSaved={async (p) => { setCreating(false); onDone(`Package ${p.name} created`); await loadPackages(); setSelected(p.code); }} />
        ) : pkg ? (
          <PackageDetail key={pkg.code} pkg={pkg} plans={plans} admin={admin} onError={onError}
            onChanged={async (text) => { onDone(text); await loadPackages(); }} />
        ) : <p className="m-6 text-center text-slate-400">Choose a package to see what it covers.</p>}
      </aside>
    </div>
  );
}

function PackageDetail({ pkg, plans, admin, onChanged, onError }: {
  pkg: BillingPackage;
  plans: TariffPlan[];
  admin: boolean;
  onChanged(text: string): Promise<void>;
  onError(error: unknown): void;
}) {
  const [price, setPrice] = useState({ planCode: plans[0]?.code ?? 'GENERAL', amount: '', validFrom: '' });
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const reprice = async () => {
    const amount = Number(price.amount);
    if (!price.amount.trim() || !(amount >= 0)) {
      setProblems(['Enter the new price']);
      return;
    }
    setBusy(true);
    setProblems([]);
    try {
      await billing.repricePackage(pkg.code, { planCode: price.planCode, amount }, price.validFrom || undefined);
      await onChanged(`${pkg.name}: new ${price.planCode} price ${rupees(amount)}${price.validFrom ? ` from ${price.validFrom}` : ''}`);
      setPrice((p) => ({ ...p, amount: '', validFrom: '' }));
    } catch (error) {
      if (error instanceof ApiError && [409, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 text-[12px]">
      <h2 className="text-[15px] font-semibold">{pkg.name} <span className="font-mono text-[12px] text-slate-500">{pkg.code}</span></h2>
      <p>{pkg.validityDays} days{pkg.department ? ` · ${pkg.department}` : ''}{pkg.price !== undefined ? ` · ${rupees(pkg.price)}` : ''}</p>
      <p><b>Includes:</b> {pkg.inclusions}</p>
      {pkg.exclusions && <p><b>Excludes:</b> {pkg.exclusions}</p>}
      <table className="w-full rounded border border-slate-200 bg-white" aria-label="Covered services">
        <thead><tr><th className="th">Covered service</th><th className="th text-right">Allowance</th></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {pkg.services.map((s) => (
            <tr key={s.serviceCode}><td className="td">{s.serviceName} <span className="font-mono text-[11px] text-slate-500">{s.serviceCode}</span></td>
              <td className="td text-right">{s.maxQuantity ? `${s.maxQuantity}` : ['BED', 'NURSING'].includes(s.category) ? 'each day in the package' : 'all'}</td></tr>
          ))}
        </tbody>
      </table>
      {admin && (
        <div role="group" aria-label="New price" className="flex flex-wrap items-end gap-2">
          <label className="text-[11px] text-slate-500">Tariff
            <select className="field w-40" value={price.planCode} disabled={busy} onChange={(e) => setPrice({ ...price, planCode: e.target.value })}>
              {plans.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
            </select>
          </label>
          <label className="text-[11px] text-slate-500">New price (₹)
            <input className="field w-28 text-right" inputMode="decimal" value={price.amount} disabled={busy} onChange={(e) => setPrice({ ...price, amount: e.target.value })} />
          </label>
          <label className="text-[11px] text-slate-500">From
            <input type="date" className="field w-36" value={price.validFrom} disabled={busy} onChange={(e) => setPrice({ ...price, validFrom: e.target.value })} />
          </label>
          <button type="button" className="btn-secondary h-7" disabled={busy} onClick={() => void reprice()}>Set price</button>
        </div>
      )}
      {problems.length > 0 && <ul role="alert" className="text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
    </div>
  );
}

function PackageForm({ plans, onSaved, onCancel, onError }: {
  plans: TariffPlan[];
  onSaved(pkg: BillingPackage): Promise<void>;
  onCancel(): void;
  onError(error: unknown): void;
}) {
  const [services, setServices] = useState<Rate[]>([]);
  const [d, setD] = useState({ code: '', name: '', departmentCode: '', validityDays: '3', inclusions: '', exclusions: '' });
  const [covered, setCovered] = useState<{ serviceCode: string; max: string }[]>([]);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [pick, setPick] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    billing.rates('GENERAL').then((r) => setServices(r.filter((x) => x.category !== 'PACKAGE')), () => setServices([]));
  }, []);
  const set = (patch: Partial<typeof d>) => setD((cur) => ({ ...cur, ...patch }));
  const save = async () => {
    const definition: PackageDefinition = {
      code: d.code.trim().toUpperCase(), name: d.name.trim(), departmentCode: d.departmentCode.trim().toUpperCase() || undefined,
      validityDays: Number(d.validityDays), inclusions: d.inclusions.trim(), exclusions: d.exclusions.trim() || undefined,
      services: covered.map((c) => ({ serviceCode: c.serviceCode, maxQuantity: c.max.trim() ? Number(c.max) : undefined })),
      prices: Object.entries(prices).filter(([, v]) => v.trim()).map(([planCode, v]) => ({ planCode, amount: Number(v) })),
    };
    const found = packageProblems(definition, true);
    setProblems(found);
    if (found.length > 0) return;
    setBusy(true);
    try {
      await onSaved(await billing.createPackage(definition));
    } catch (error) {
      if (error instanceof ApiError && [400, 404, 409, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form aria-label="New package" onSubmit={(e) => { e.preventDefault(); void save(); }} className="space-y-2 text-[12px]">
      <h2 className="text-[15px] font-semibold">New package</h2>
      <div className="grid grid-cols-[8rem_1fr_6rem_5rem] gap-2">
        <label className="text-[11px] text-slate-500">Code<input className="field font-mono uppercase" maxLength={16} value={d.code} onChange={(e) => set({ code: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Name<input className="field" maxLength={150} value={d.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Department<input className="field uppercase" maxLength={8} value={d.departmentCode} placeholder="GSUR" onChange={(e) => set({ departmentCode: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Days<input className="field text-right" inputMode="numeric" value={d.validityDays} onChange={(e) => set({ validityDays: e.target.value })} /></label>
      </div>
      <label className="block text-[11px] text-slate-500">Includes
        <textarea className="field h-14 py-1" maxLength={2000} value={d.inclusions} onChange={(e) => set({ inclusions: e.target.value })} />
      </label>
      <label className="block text-[11px] text-slate-500">Excludes
        <textarea className="field h-10 py-1" maxLength={2000} value={d.exclusions} onChange={(e) => set({ exclusions: e.target.value })} />
      </label>
      <div className="rounded border border-slate-200 bg-white p-2">
        <div className="flex items-end gap-2">
          <label className="flex-1 text-[11px] text-slate-500">Covered service
            <select className="field" value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">Choose…</option>
              {services.filter((s) => !covered.some((c) => c.serviceCode === s.serviceCode)).map((s) => (
                <option key={s.serviceCode} value={s.serviceCode}>{s.serviceName} ({s.serviceCode})</option>
              ))}
            </select>
          </label>
          <button type="button" className="btn-secondary h-7" disabled={!pick}
            onClick={() => { setCovered((c) => [...c, { serviceCode: pick, max: '' }]); setPick(''); }}>Add</button>
        </div>
        {covered.map((c, i) => (
          <div key={c.serviceCode} className="mt-1 flex items-center gap-2">
            <span className="flex-1">{services.find((s) => s.serviceCode === c.serviceCode)?.serviceName ?? c.serviceCode}</span>
            <label className="text-[11px] text-slate-500">Allowance
              <input aria-label={`Allowance of ${c.serviceCode}`} className="field ml-1 inline-block h-6 w-16 text-right" placeholder="all" value={c.max}
                onChange={(e) => setCovered((cur) => cur.map((x, j) => (j === i ? { ...x, max: e.target.value } : x)))} />
            </label>
            <button type="button" aria-label={`Remove ${c.serviceCode}`} className="text-slate-400 hover:text-red-600" onClick={() => setCovered((cur) => cur.filter((_, j) => j !== i))}>×</button>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        {plans.map((p) => (
          <label key={p.code} className="text-[11px] text-slate-500">Price · {p.name} (₹)
            <input className="field w-28 text-right" inputMode="decimal" value={prices[p.code] ?? ''} onChange={(e) => setPrices((cur) => ({ ...cur, [p.code]: e.target.value }))} />
          </label>
        ))}
      </div>
      {problems.length > 0 && <ul role="alert" className="text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy}>Create package</button>
      </div>
    </form>
  );
}

const PAYER_TYPES: PayerType[] = ['INSURANCE', 'TPA', 'CORPORATE', 'GOVT_SCHEME'];

function PayerForm({ plans, onSaved, onError }: { plans: TariffPlan[]; onSaved(payer: Payer): Promise<void>; onError(error: unknown): void }) {
  const [p, setP] = useState({ code: '', name: '', payerType: 'INSURANCE' as PayerType, scheme: '', tariffPlanCode: '', requiresPreauth: true, copay: '0' });
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const found: string[] = [];
    if (!/^[A-Za-z0-9_]{2,16}$/.test(p.code)) found.push('Code: 2 to 16 letters, digits or _');
    if (!p.name.trim()) found.push('Name the payer');
    if (p.payerType === 'GOVT_SCHEME' && !p.scheme) found.push('Choose the scheme');
    setProblems(found);
    if (found.length > 0) return;
    setBusy(true);
    try {
      await onSaved(await billing.createPayer({
        code: p.code.toUpperCase(), name: p.name.trim(), payerType: p.payerType, scheme: p.payerType === 'GOVT_SCHEME' ? p.scheme : undefined,
        tariffPlanCode: p.tariffPlanCode || undefined, requiresPreauth: p.requiresPreauth, copayPercent: Number(p.copay || 0),
      }));
      setP({ code: '', name: '', payerType: 'INSURANCE', scheme: '', tariffPlanCode: '', requiresPreauth: true, copay: '0' });
    } catch (error) {
      if (error instanceof ApiError && [400, 409, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="group" aria-label="Add a payer" className="mt-2 flex flex-wrap items-end gap-2 rounded border border-slate-200 bg-slate-50 p-2 text-[12px]">
      <label className="text-[11px] text-slate-500">Code<input className="field w-28 font-mono uppercase" maxLength={16} value={p.code} onChange={(e) => setP({ ...p, code: e.target.value })} /></label>
      <label className="text-[11px] text-slate-500">Name<input className="field w-56" maxLength={150} value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })} /></label>
      <label className="text-[11px] text-slate-500">Type
        <select className="field w-32" value={p.payerType} onChange={(e) => setP({ ...p, payerType: e.target.value as PayerType })}>
          {PAYER_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
        </select>
      </label>
      {p.payerType === 'GOVT_SCHEME' && (
        <label className="text-[11px] text-slate-500">Scheme
          <select className="field w-28" value={p.scheme} onChange={(e) => setP({ ...p, scheme: e.target.value })}>
            <option value="">Choose…</option>{['CGHS', 'PMJAY', 'ECHS', 'ESIC', 'STATE'].map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
      )}
      <label className="text-[11px] text-slate-500">Tariff
        <select className="field w-40" value={p.tariffPlanCode} onChange={(e) => setP({ ...p, tariffPlanCode: e.target.value })}>
          <option value="">Default</option>{plans.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
        </select>
      </label>
      <label className="text-[11px] text-slate-500">Co-pay %<input className="field w-16 text-right" inputMode="decimal" value={p.copay} onChange={(e) => setP({ ...p, copay: e.target.value })} /></label>
      <label className="flex items-center gap-1"><input type="checkbox" checked={p.requiresPreauth} onChange={(e) => setP({ ...p, requiresPreauth: e.target.checked })} /> Pre-auth required</label>
      <button type="button" className="btn-secondary h-7" disabled={busy} onClick={() => void save()}>Add payer</button>
      {problems.length > 0 && <ul role="alert" className="w-full text-red-600">{problems.map((x) => <li key={x}>{x}</li>)}</ul>}
    </div>
  );
}
