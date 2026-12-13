import { useCallback, useEffect, useRef, useState } from 'react';
import { type ExtraItem, type OpdVisitRow, type PreviewKind, type SlipPreview, billing } from '../../api/billing';
import { type Bill, PAYMENT_MODES, type PaymentMode, type Rate, type TariffPlan, rupees } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import { deskServices, registrationText } from '../../emr/billing';
import { Badge, label } from '../ui';
import { BillWorkspace, type CounterRoles } from './BillWorkspace';

interface Props {
  roles: CounterRoles;
  onError(error: unknown): void;
  onDone(text: string): void;
}

const KIND: Record<PreviewKind, { text: string; tone: 'slate' | 'sky' | 'amber' | 'indigo' }> = {
  REGISTRATION: { text: 'Registration', tone: 'indigo' },
  CONSULTATION: { text: 'Consultation', tone: 'slate' },
  ORDER: { text: 'Ordered', tone: 'sky' },
  EXTRA: { text: 'Desk', tone: 'amber' },
};

const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

/**
 * OPD billing by token: the day's visits (unbilled first), and for the chosen one what the slip
 * will charge (registration when it has lapsed, consultation by visit type, tests already
 * ordered, desk extras) before it is issued, with or without taking the money at once.
 */
export function OpdCounter({ roles, onError, onDone }: Props) {
  const [date, setDate] = useState(istToday);
  const [query, setQuery] = useState('');
  const [visits, setVisits] = useState<OpdVisitRow[] | null>(null);
  const [selected, setSelected] = useState<OpdVisitRow | null>(null);
  const [issued, setIssued] = useState<Bill | null>(null);
  const search = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setVisits(await billing.opdVisits(date, query));
    } catch (error) {
      onError(error);
    }
  }, [date, query, onError]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 250);
    return () => window.clearTimeout(timer);
  }, [load]);

  const open = async (row: OpdVisitRow) => {
    setSelected(row);
    setIssued(null);
    if (row.billId) {
      try {
        setIssued(await billing.bill(row.billId));
      } catch (error) {
        onError(error);
      }
    }
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
      <section aria-label="OPD visits" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white p-2">
        <div className="mb-2 flex flex-wrap items-center gap-1">
          <input type="date" aria-label="Visit date" className="field h-6 w-36" value={date} max={istToday()} onChange={(e) => e.target.value && setDate(e.target.value)} />
          <input ref={search} type="search" aria-label="Find a visit" placeholder="UHID, name or token" className="field h-6 flex-1"
            value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="button" className="btn-ghost h-6" onClick={() => void load()}>Refresh</button>
        </div>
        {visits === null ? <p className="text-slate-400">Loading…</p> : visits.length === 0 ? (
          <p className="mt-6 text-center text-slate-400">No visits {query ? 'match' : 'on this day'}.</p>
        ) : (
          <table className="w-full text-[12px]" aria-label="Visits">
            <thead><tr><th className="th w-10">Token</th><th className="th">Patient</th><th className="th">Department</th><th className="th">Slip</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {visits.map((v) => (
                <tr key={v.visitId} aria-selected={selected?.visitId === v.visitId} onClick={() => void open(v)}
                  className={`cursor-pointer hover:bg-indigo-50 ${selected?.visitId === v.visitId ? 'bg-indigo-50' : ''} ${v.queueStatus === 'CANCELLED' ? 'text-slate-400 line-through' : ''}`}>
                  <td className="td font-mono tabular-nums">#{v.tokenNumber}</td>
                  <td className="td"><div className="font-medium">{v.patientName}</div><div className="font-mono text-[11px] text-slate-500">{v.uhid} · {v.ageYears ?? '?'}/{v.gender}</div></td>
                  <td className="td">{v.department}<div className="text-[11px] text-slate-500">{label(v.visitType)}</div></td>
                  <td className="td">{v.billNumber ? <span className="font-mono text-[11px]">{v.billNumber}</span> : <Badge tone="amber">To bill</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section aria-label="OPD slip" className="min-h-0 overflow-y-auto bg-slate-50 p-3">
        {issued ? (
          <BillWorkspace key={issued.billId} bill={issued} roles={roles} onError={onError}
            onChanged={async (text, next) => { onDone(text); setIssued(next ?? await billing.bill(issued.billId)); void load(); }} />
        ) : selected ? (
          <SlipForm key={selected.visitId} visit={selected} roles={roles} onError={onError}
            onIssued={async (bill) => { onDone(`Slip ${bill.billNumber} issued for token #${selected.tokenNumber}`); setIssued(bill); await load(); }} />
        ) : (
          <p className="m-6 text-center text-slate-400">Choose a visit to see what its slip will charge.</p>
        )}
      </section>
    </div>
  );
}

function SlipForm({ visit, roles, onIssued, onError }: {
  visit: OpdVisitRow;
  roles: CounterRoles;
  onIssued(bill: Bill): Promise<void>;
  onError(error: unknown): void;
}) {
  const [plans, setPlans] = useState<TariffPlan[]>([]);
  const [plan, setPlan] = useState('');
  const [rates, setRates] = useState<Rate[]>([]);
  const [extras, setExtras] = useState<ExtraItem[]>([]);
  const [extra, setExtra] = useState({ serviceCode: '', quantity: '1', discount: '' });
  const [preview, setPreview] = useState<SlipPreview | null>(null);
  const [pay, setPay] = useState({ now: true, mode: 'CASH' as PaymentMode, reference: '' });
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    billing.plans().then((p) => {
      setPlans(p);
      setPlan((cur) => cur || (p.find((x) => x.isDefault)?.code ?? ''));
    }, onError);
  }, [onError]);
  useEffect(() => {
    if (plan) billing.rates(plan).then((r) => setRates(deskServices(r)), () => setRates([]));
  }, [plan]);
  useEffect(() => {
    billing.previewSlip(visit.visitId, plan || undefined, extras).then(setPreview, (error) => {
      if (error instanceof ApiError && error.status === 422) setProblems([error.message]);
      else onError(error);
    });
  }, [visit.visitId, plan, extras, onError]);

  const addExtra = () => {
    const quantity = Number(extra.quantity);
    const discount = extra.discount.trim() ? Number(extra.discount) : 0;
    if (!extra.serviceCode || !(quantity > 0)) return;
    setExtras((cur) => [...cur, { serviceCode: extra.serviceCode, quantity, discountAmount: discount || undefined }]);
    setExtra({ serviceCode: '', quantity: '1', discount: '' });
  };
  const issue = async () => {
    const found: string[] = [];
    if (pay.now && pay.mode !== 'CASH' && !pay.reference.trim()) found.push('Enter the transaction reference');
    setProblems(found);
    if (found.length > 0 || !preview) return;
    setBusy(true);
    try {
      await onIssued(await billing.issueSlip(visit.visitId, plan || undefined, extras,
        pay.now ? { mode: pay.mode, amount: preview.payable, reference: pay.reference.trim() || undefined } : undefined));
    } catch (error) {
      if (error instanceof ApiError && [403, 409, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <header className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-[15px] font-semibold">Token #{visit.tokenNumber} · {visit.patientName}</h2>
        <span className="font-mono text-[12px] text-slate-600">{visit.uhid}</span>
        <span className="text-[12px] text-slate-600">{visit.department} · {label(visit.visitType)}</span>
      </header>
      {preview && (
        <p role="status" className={`rounded px-2 py-1 text-[12px] ${preview.registration.due ? 'bg-amber-50 text-amber-900' : 'bg-emerald-50 text-emerald-900'}`}>
          {registrationText(preview.registration)}
        </p>
      )}
      {preview?.alreadyBilled && <p role="alert" className="text-[12px] text-red-700">This visit is already billed on {preview.alreadyBilled}.</p>}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[11px] text-slate-500">Tariff
          <select className="field w-56" value={plan} disabled={busy} onChange={(e) => setPlan(e.target.value)}>
            {plans.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
          </select>
        </label>
      </div>

      <table className="w-full rounded border border-slate-200 bg-white text-[12px]" aria-label="Slip lines">
        <thead><tr><th className="th">Service</th><th className="th w-12 text-right">Qty</th><th className="th w-20 text-right">Rate</th><th className="th w-20 text-right">Discount</th><th className="th w-24 text-right">Amount</th><th className="th w-8" /></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {(preview?.lines ?? []).map((l, i) => (
            <tr key={`${l.serviceCode}-${i}`}>
              <td className="td">{l.description} <Badge tone={KIND[l.kind].tone}>{KIND[l.kind].text}</Badge></td>
              <td className="td text-right tabular-nums">{l.quantity}</td>
              <td className="td text-right tabular-nums">{rupees(l.unitPrice)}</td>
              <td className="td text-right tabular-nums">{l.discount ? rupees(l.discount) : ''}</td>
              <td className="td text-right tabular-nums">{rupees(l.amount)}</td>
              <td className="td text-right">
                {l.kind === 'EXTRA' && (
                  <button type="button" aria-label={`Remove ${l.description}`} className="text-slate-400 hover:text-red-600" disabled={busy}
                    onClick={() => {
                      const extraIndex = i - (preview!.lines.length - extras.length);
                      setExtras((cur) => cur.filter((_, j) => j !== extraIndex));
                    }}>×</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
        {preview && (
          <tfoot>
            <tr className="border-t border-slate-200 font-semibold">
              <td className="td" colSpan={4}>Payable{preview.payable !== preview.total ? ' (rounded)' : ''}</td>
              <td className="td text-right tabular-nums">{rupees(preview.payable)}</td><td />
            </tr>
          </tfoot>
        )}
      </table>

      <div role="group" aria-label="Add to the slip" className="flex flex-wrap items-end gap-2">
        <label className="text-[11px] text-slate-500">Add to the slip
          <select className="field w-72" value={extra.serviceCode} disabled={busy} onChange={(e) => setExtra({ ...extra, serviceCode: e.target.value })}>
            <option value="">Choose…</option>
            {rates.map((r) => <option key={r.serviceCode} value={r.serviceCode}>{r.serviceName} · {rupees(r.amount)}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Qty
          <input className="field w-14 text-right" inputMode="decimal" value={extra.quantity} disabled={busy} onChange={(e) => setExtra({ ...extra, quantity: e.target.value })} />
        </label>
        {roles.admin && (
          <label className="text-[11px] text-slate-500">Discount (₹)
            <input className="field w-20 text-right" inputMode="decimal" value={extra.discount} disabled={busy} onChange={(e) => setExtra({ ...extra, discount: e.target.value })} />
          </label>
        )}
        <button type="button" className="btn-secondary h-7" disabled={busy || !extra.serviceCode} onClick={addExtra}>Add</button>
      </div>

      <section aria-label="Collect" className="flex flex-wrap items-end gap-2 rounded border border-slate-200 bg-white p-2">
        <label className="flex items-center gap-1 text-[12px]">
          <input type="checkbox" checked={pay.now} disabled={busy} onChange={(e) => setPay({ ...pay, now: e.target.checked })} /> Collect now
        </label>
        {pay.now && (
          <>
            <label className="text-[11px] text-slate-500">Mode
              <select className="field w-32" value={pay.mode} disabled={busy} onChange={(e) => setPay({ ...pay, mode: e.target.value as PaymentMode })}>
                {PAYMENT_MODES.map((m) => <option key={m} value={m}>{label(m)}</option>)}
              </select>
            </label>
            {pay.mode !== 'CASH' && (
              <label className="text-[11px] text-slate-500">Reference
                <input className="field w-40" maxLength={64} value={pay.reference} disabled={busy} onChange={(e) => setPay({ ...pay, reference: e.target.value })} />
              </label>
            )}
          </>
        )}
        <button type="button" className="btn-primary ml-auto h-7" disabled={busy || !preview || !!preview.alreadyBilled} onClick={() => void issue()}>
          {pay.now && preview ? `Issue slip & collect ${rupees(preview.payable)}` : 'Issue slip'}
        </button>
      </section>
      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
    </div>
  );
}
