import { Fragment, useCallback, useEffect, useState } from 'react';
import { endpoints } from '../../api/endpoints';
import type { Admission } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import type { Me } from '../../api/types';
import {
  type Administration, type DoseStatus, FREQUENCIES, type Frequency, type Mar, type MarItem, ROUTES, type Route, ward,
} from '../../api/ward';
import { OVERRIDE_MIN_LENGTH } from '../../emr/cdss';
import { charted, doseProblems, doseState, regimen } from '../../emr/ward';
import { Badge, label } from '../ui';

interface Props {
  admission: Admission;
  me: Me | null;
  doctor: boolean;
  onError(error: unknown): void;
  onDone(text: string): void;
}

const STATUSES: DoseStatus[] = ['GIVEN', 'HELD', 'REFUSED', 'MISSED', 'NOT_AVAILABLE'];
export const istToday = (now = new Date()) => now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const shift = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
/** A Date as the value of a datetime-local input (the browser's clock, the hospital's zone). */
export const localInput = (d = new Date()) => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });

/**
 * The medication administration record for a day: each issued inpatient prescription line with
 * the doses charted against it. Nurses chart a dose (or why it was not given); a wrong entry is
 * marked entered in error and charted again, never edited. Doctors order medicines here.
 */
export function MarPanel({ admission, me, doctor, onError, onDone }: Props) {
  const [date, setDate] = useState(istToday);
  const [mar, setMar] = useState<Mar | null>(null);
  const [charting, setCharting] = useState<string | null>(null);
  const [ordering, setOrdering] = useState(false);
  const load = useCallback(async () => {
    try {
      setMar(await ward.mar(admission.admissionId, date));
    } catch (error) {
      onError(error);
    }
  }, [admission.admissionId, date, onError]);
  useEffect(() => {
    void load();
  }, [load]);

  const today = date === istToday();
  const canChart = Boolean(mar?.stayOpen && today && me?.linked);
  const active = mar?.items.filter((i) => i.active) ?? [];
  const stopped = mar?.items.filter((i) => !i.active) ?? [];

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1">
        <h3 className="section-title mr-2">Medication administration</h3>
        <button type="button" className="btn-ghost h-6" aria-label="Previous day" onClick={() => setDate((d) => shift(d, -1))}>◀</button>
        <input type="date" aria-label="MAR date" className="field h-6 w-36" value={date} max={istToday()} onChange={(e) => e.target.value && setDate(e.target.value)} />
        <button type="button" className="btn-ghost h-6" aria-label="Next day" disabled={today} onClick={() => setDate((d) => shift(d, 1))}>▶</button>
        {!today && <button type="button" className="btn-ghost h-6" onClick={() => setDate(istToday())}>Today</button>}
        {mar && !mar.stayOpen && <Badge tone="slate">Stay closed: record is read-only</Badge>}
        {doctor && mar?.stayOpen && (
          <button type="button" className="btn-secondary ml-auto h-6" onClick={() => setOrdering((o) => !o)}>Order medicines</button>
        )}
      </div>
      {ordering && (
        <OrderForm admission={admission} onCancel={() => setOrdering(false)} onError={onError}
          onOrdered={async (n) => { setOrdering(false); onDone(`${n} medicine${n === 1 ? '' : 's'} ordered for ${admission.patientName}`); await load(); }} />
      )}
      {mar === null ? <p className="text-slate-400">Loading…</p> : mar.items.length === 0 ? (
        <p className="rounded border border-dashed border-slate-300 p-4 text-center text-slate-500">
          No inpatient medicines ordered{doctor ? ' — use “Order medicines”' : ''}.
        </p>
      ) : (
        <table className="w-full rounded border border-slate-200 bg-white text-[12px]">
          <thead>
            <tr><th className="th">Medicine</th><th className="th">{today ? 'Today' : date}</th><th className="th w-20">Status</th><th className="th w-16" /></tr>
          </thead>
          <tbody>
            {[...active, ...stopped].map((item) => {
              const s = doseState(item);
              return (
                <Fragment key={item.prescriptionItemId}>
                  <tr className={`border-t border-slate-100 align-top ${item.active ? '' : 'text-slate-400'}`}>
                    <td className="td py-1">
                      <div className="font-medium">{item.drugText}</div>
                      <div className="text-slate-600">{regimen(item)}{item.durationDays ? ` · ${item.durationDays} d` : ''}</div>
                      {item.instructions && <div className="text-slate-500">{item.instructions}</div>}
                      <div className="text-[11px] text-slate-400">{item.prescribedBy}{item.endsOn ? ` · until ${item.endsOn}` : ''}</div>
                    </td>
                    <td className="td py-1">
                      <div className="flex flex-wrap gap-1">
                        {item.administrations.length === 0 && <span className="text-slate-400">—</span>}
                        {item.administrations.map((x) => (
                          <DoseChip key={x.id} dose={x} canCorrect={canChart} admissionId={admission.admissionId} onError={onError}
                            onCorrected={async () => { onDone(`Dose at ${time(x.administeredAt)} marked entered in error`); await load(); }} />
                        ))}
                      </div>
                    </td>
                    <td className="td py-1">
                      {s.state === 'STOPPED' ? <Badge>Stopped</Badge>
                        : s.state === 'PRN' ? <Badge tone="sky">PRN · {s.given}</Badge>
                          : <Badge tone={s.state === 'DONE' ? 'emerald' : 'amber'}>{charted(item).length}/{s.scheduled}</Badge>}
                    </td>
                    <td className="td py-1 text-right">
                      {canChart && item.active && (
                        <button type="button" className="btn-secondary h-6" aria-expanded={charting === item.prescriptionItemId}
                          onClick={() => setCharting((c) => (c === item.prescriptionItemId ? null : item.prescriptionItemId))}>
                          Chart
                        </button>
                      )}
                    </td>
                  </tr>
                  {charting === item.prescriptionItemId && (
                    <tr><td colSpan={4} className="bg-slate-50 p-2">
                      <ChartDoseForm item={item} admissionId={admission.admissionId} onCancel={() => setCharting(null)} onError={onError}
                        onCharted={async (x) => {
                          setCharting(null);
                          onDone(`${item.drugText}: ${label(x.status)} at ${time(x.administeredAt)}`);
                          await load();
                        }} />
                    </td></tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
      {mar && mar.stayOpen && today && !me?.linked && (
        <p className="text-[12px] text-amber-700">Your login is not linked to a staff record, so you cannot chart doses.</p>
      )}
    </div>
  );
}

function DoseChip({ dose, canCorrect, admissionId, onCorrected, onError }: {
  dose: Administration;
  canCorrect: boolean;
  admissionId: string;
  onCorrected(): Promise<void>;
  onError(error: unknown): void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const tone = dose.enteredInError ? 'border-slate-200 bg-slate-50 text-slate-400 line-through'
    : dose.status === 'GIVEN' ? 'border-emerald-300 bg-emerald-50 text-emerald-800' : 'border-amber-300 bg-amber-50 text-amber-800';
  const title = [dose.status === 'GIVEN' ? 'Given' : label(dose.status), dose.doseGiven, dose.reason, `by ${dose.administeredBy}`,
    dose.enteredInError ? `entered in error: ${dose.errorReason ?? ''}` : undefined].filter(Boolean).join(' · ');
  const mark = async () => {
    if (!reason.trim()) return;
    setBusy(true);
    try {
      await ward.doseInError(admissionId, dose.id, reason.trim());
      setOpen(false);
      await onCorrected();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex flex-col">
      <button type="button" title={title} disabled={!canCorrect || dose.enteredInError} onClick={() => setOpen((o) => !o)}
        className={`rounded border px-1 text-[11px] tabular-nums disabled:cursor-default ${tone}`}>
        {time(dose.administeredAt)} {dose.status === 'GIVEN' ? '✓' : label(dose.status)}
      </button>
      {open && (
        <span className="mt-1 flex gap-1">
          <input aria-label="Why this entry is wrong" className="field h-6 w-40" placeholder="Why is it wrong?" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
          <button type="button" className="btn-secondary h-6" disabled={busy || !reason.trim()} onClick={() => void mark()}>Entered in error</button>
        </span>
      )}
    </span>
  );
}

function ChartDoseForm({ item, admissionId, onCharted, onCancel, onError }: {
  item: MarItem;
  admissionId: string;
  onCharted(x: Administration): Promise<void>;
  onCancel(): void;
  onError(error: unknown): void;
}) {
  const [status, setStatus] = useState<DoseStatus>('GIVEN');
  const [at, setAt] = useState(localInput);
  const [doseGiven, setDoseGiven] = useState(item.dose ?? '');
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [repeat, setRepeat] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (confirmRepeat: boolean) => {
    const found = doseProblems(status, reason, at);
    setProblems(found);
    if (found.length > 0) return;
    setBusy(true);
    try {
      await onCharted(await ward.chartDose(admissionId, {
        prescriptionItemId: item.prescriptionItemId, status, administeredAt: new Date(at).toISOString(),
        doseGiven: status === 'GIVEN' ? doseGiven.trim() || undefined : undefined, reason: reason.trim() || undefined,
      }, confirmRepeat));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'REPEAT_DOSE') setRepeat(error.message);
      else if (error instanceof ApiError && error.status === 422) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form aria-label={`Chart ${item.drugText}`} onSubmit={(e) => { e.preventDefault(); void save(false); }} className="space-y-1">
      <div className="flex flex-wrap items-end gap-1">
        <label className="text-[11px] text-slate-500">Dose
          <select className="field w-32" value={status} disabled={busy} onChange={(e) => { setStatus(e.target.value as DoseStatus); setRepeat(null); }}>
            {STATUSES.map((s) => <option key={s} value={s}>{s === 'GIVEN' ? 'Given' : label(s)}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">At
          <input type="datetime-local" className="field w-48" value={at} disabled={busy} onChange={(e) => setAt(e.target.value)} />
        </label>
        {status === 'GIVEN' ? (
          <label className="text-[11px] text-slate-500">Amount given
            <input className="field w-28" maxLength={40} value={doseGiven} disabled={busy} onChange={(e) => setDoseGiven(e.target.value)} />
          </label>
        ) : (
          <label className="flex-1 text-[11px] text-slate-500">Reason
            <input className="field" maxLength={300} value={reason} disabled={busy} placeholder="e.g. NPO for surgery, BP 90/60" onChange={(e) => setReason(e.target.value)} />
          </label>
        )}
        <button type="submit" className="btn-primary" disabled={busy}>Save</button>
        <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {repeat && (
        <div role="alert" className="flex items-center gap-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-[12px] text-amber-900">
          <span>{repeat}</span>
          <button type="button" className="btn-secondary ml-auto h-6" disabled={busy} onClick={() => void save(true)}>Chart anyway</button>
        </div>
      )}
    </form>
  );
}

interface OrderLine { drugText: string; dose: string; route: Route | ''; frequency: Frequency | ''; days: string; instructions: string }
interface ServerAlert { alertType: string; severity: string; ruleCode: string; message: string; management?: string }

const blankLine = (): OrderLine => ({ drugText: '', dose: '', route: 'ORAL', frequency: 'BD', days: '', instructions: '' });

/**
 * An inpatient medicine order: signed as a prescription on the stay's encounter, through the same
 * drug-safety (CDSS) check as the OPD — a serious alert needs a reason before it is signed.
 */
function OrderForm({ admission, onOrdered, onCancel, onError }: {
  admission: Admission;
  onOrdered(count: number): Promise<void>;
  onCancel(): void;
  onError(error: unknown): void;
}) {
  const [lines, setLines] = useState<OrderLine[]>([blankLine()]);
  const [alerts, setAlerts] = useState<ServerAlert[]>([]);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const setLine = (i: number, patch: Partial<OrderLine>) => setLines((cur) => cur.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const sign = async () => {
    const filled = lines.filter((l) => l.drugText.trim());
    const found: string[] = [];
    if (filled.length === 0) found.push('Add at least one medicine');
    filled.forEach((l, i) => {
      if (!l.dose.trim()) found.push(`Line ${i + 1}: dose`);
      if (!l.frequency) found.push(`Line ${i + 1}: frequency`);
      if (l.days.trim() && !/^\d{1,3}$/.test(l.days.trim())) found.push(`Line ${i + 1}: days as a number`);
    });
    alerts.forEach((a) => {
      if ((overrides[a.ruleCode] ?? '').trim().length < OVERRIDE_MIN_LENGTH) found.push(`Give a reason to override: ${a.message}`);
    });
    setProblems(found);
    if (found.length > 0) return;
    setBusy(true);
    try {
      await endpoints.signConsultation(admission.encounterId, {
        dictationSessions: [], complaints: [], diagnoses: [], completeVisit: false,
        prescription: {
          items: filled.map((l) => ({
            drugText: l.drugText.trim(), dose: l.dose.trim(), route: l.route || undefined, frequency: l.frequency || undefined,
            durationDays: l.days.trim() ? Number(l.days) : undefined, instructions: l.instructions.trim() || undefined,
          })),
        },
        cdssOverrides: alerts.map((a) => ({ ruleCode: a.ruleCode, reason: overrides[a.ruleCode]!.trim() })),
      });
      await onOrdered(filled.length);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'CDSS_OVERRIDE_REQUIRED') {
        setAlerts((error.problem?.alerts as ServerAlert[] | undefined) ?? []);
        setProblems(['Drug-safety check: a serious alert needs a reason before the order is signed']);
      } else if (error instanceof ApiError && (error.status === 422 || error.status === 503)) {
        setProblems([error.message]);
      } else {
        onError(error);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Order medicines" className="space-y-1 rounded border border-indigo-200 bg-indigo-50/40 p-2">
      <table className="w-full text-[12px]">
        <thead><tr><th className="th">Medicine</th><th className="th w-20">Dose</th><th className="th w-24">Route</th><th className="th w-20">Freq</th><th className="th w-12">Days</th><th className="th">Instructions</th><th /></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td className="td"><input aria-label={`Medicine ${i + 1}`} className="field" maxLength={200} value={l.drugText} disabled={busy} onChange={(e) => setLine(i, { drugText: e.target.value })} placeholder="Inj Ceftriaxone 1 g" /></td>
              <td className="td"><input aria-label={`Dose ${i + 1}`} className="field" maxLength={40} value={l.dose} disabled={busy} onChange={(e) => setLine(i, { dose: e.target.value })} /></td>
              <td className="td"><select aria-label={`Route ${i + 1}`} className="field" value={l.route} disabled={busy} onChange={(e) => setLine(i, { route: e.target.value as Route })}>{ROUTES.map((r) => <option key={r} value={r}>{r}</option>)}</select></td>
              <td className="td"><select aria-label={`Frequency ${i + 1}`} className="field" value={l.frequency} disabled={busy} onChange={(e) => setLine(i, { frequency: e.target.value as Frequency })}>{FREQUENCIES.map((f) => <option key={f} value={f}>{f}</option>)}</select></td>
              <td className="td"><input aria-label={`Days ${i + 1}`} className="field" inputMode="numeric" value={l.days} disabled={busy} onChange={(e) => setLine(i, { days: e.target.value })} /></td>
              <td className="td"><input aria-label={`Instructions ${i + 1}`} className="field" maxLength={300} value={l.instructions} disabled={busy} onChange={(e) => setLine(i, { instructions: e.target.value })} /></td>
              <td className="td"><button type="button" className="btn-ghost h-6" aria-label={`Remove line ${i + 1}`} disabled={busy || lines.length === 1} onClick={() => setLines((cur) => cur.filter((_, j) => j !== i))}>×</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {alerts.length > 0 && (
        <ul aria-label="Drug-safety alerts" className="space-y-1">
          {alerts.map((a) => (
            <li key={a.ruleCode} className="rounded border border-red-200 bg-red-50 p-1 text-[12px]">
              <div className="font-medium text-red-800">{a.severity}: {a.message}</div>
              {a.management && <div className="text-red-700">{a.management}</div>}
              <input aria-label={`Override reason for ${a.ruleCode}`} className="field mt-1" placeholder="Reason to override (required)" maxLength={500}
                value={overrides[a.ruleCode] ?? ''} onChange={(e) => setOverrides((cur) => ({ ...cur, [a.ruleCode]: e.target.value }))} />
            </li>
          ))}
        </ul>
      )}
      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <div className="flex gap-2">
        <button type="button" className="btn-ghost" disabled={busy || lines.length >= 20} onClick={() => setLines((cur) => [...cur, blankLine()])}>+ Line</button>
        <button type="button" className="btn-ghost ml-auto" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void sign()}>Sign order</button>
      </div>
    </section>
  );
}
