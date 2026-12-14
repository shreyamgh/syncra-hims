import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { type Admission, frontOffice } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import {
  ANAESTHESIA, ANAESTHESIA_LABEL, type Anaesthesia, type AnaesthesiaRecord, type BookingDetail, type BookingView,
  type ConsumableItem, type IntraopRecord, type Laterality, type NewPac, type OtDoctor, type OtPriority, type PacOutcome,
  type Theatre, ot,
} from '../../api/ot';
import type { Session } from '../../auth/session';
import type { DeskId } from '../../emr/diagnostics';
import { DeskHeader, type Notice } from '../DeskHeader';
import { Badge, label, when } from '../ui';

type Tab = 'board' | 'book';
const TABS: { id: Tab; label: string }[] = [
  { id: 'board', label: 'Day board' },
  { id: 'book', label: 'Book a slot' },
];

const IST = 'Asia/Kolkata';
export const todayIst = () => new Date().toLocaleDateString('en-CA', { timeZone: IST });
const hhmm = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString('en-IN', { timeZone: IST, hour: '2-digit', minute: '2-digit', hour12: false }) : '');
/** "2026-12-20T09:30" typed in the hospital's time → an ISO instant. */
export const istInstant = (local: string) => new Date(`${local}:00+05:30`).toISOString();
const shiftDay = (day: string, by: number) => {
  const d = new Date(`${day}T12:00:00+05:30`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toLocaleDateString('en-CA', { timeZone: IST });
};

const STATUS_TONE = { SCHEDULED: 'sky', IN_PROGRESS: 'amber', COMPLETED: 'emerald', CANCELLED: 'slate' } as const;
const PAC_TONE: Record<PacOutcome, 'emerald' | 'amber' | 'red'> = { FIT: 'emerald', FIT_WITH_RISK: 'amber', UNFIT: 'red', DEFERRED: 'red' };

interface Problems { list: string[]; set(list: string[]): void }
const useProblems = (): Problems => {
  const [list, set] = useState<string[]>([]);
  return { list, set };
};
const ProblemList = ({ problems }: { problems: string[] }) =>
  problems.length > 0 ? <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null;

/**
 * Operation theatre: the day's board across the two suites, slot booking for admitted patients,
 * the pre-anaesthesia check-up (doctors), wheels in/out and consumables (OT floor), and the
 * anaesthesia and intra-operative records (doctors), final once signed (Alt+1, Alt+2).
 */
export function OtDesk({ session, onDeskChange }: { session: Session; onDeskChange?(desk: DeskId): void }) {
  const isDoctor = session.roles.includes('DOCTOR');
  const onFloor = isDoctor || session.roles.includes('NURSE');
  const [tab, setTab] = useState<Tab>('board');
  const [day, setDay] = useState(todayIst());
  const [board, setBoard] = useState<BookingView[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<BookingDetail | null>(null);
  const [theatres, setTheatres] = useState<Theatre[]>([]);
  const [doctors, setDoctors] = useState<OtDoctor[]>([]);
  const [consumables, setConsumables] = useState<ConsumableItem[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const report = useCallback((e: unknown) => setNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Something went wrong' }), []);
  const done = useCallback((text: string) => setNotice({ kind: 'ok', text }), []);

  const load = useCallback(async () => {
    try {
      setBoard(await ot.schedule(day));
    } catch (e) {
      report(e);
    }
  }, [day, report]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    Promise.all([ot.theatres(), ot.doctors(), ot.consumables()])
      .then(([t, d, c]) => { setTheatres(t); setDoctors(d); setConsumables(c); }, report);
  }, [report]);
  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    ot.detail(selected).then(setDetail, report);
  }, [selected, report]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const i = e.altKey ? ['Digit1', 'Digit2'].indexOf(e.code) : -1;
      if (i >= 0) {
        e.preventDefault();
        setTab(TABS[i]!.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** Runs a booking action, shows the new state and refreshes the board. */
  const act = async (action: () => Promise<BookingDetail>, text: string) => {
    try {
      const next = await action();
      setDetail(next);
      done(text);
      void load();
      return true;
    } catch (e) {
      if (e instanceof ApiError && [400, 409, 422].includes(e.status)) setNotice({ kind: 'error', text: e.message });
      else report(e);
      return false;
    }
  };

  const byTheatre = useMemo(() => theatres.map((t) => ({ theatre: t, rows: (board ?? []).filter((b) => b.booking.theatreCode === t.code) })), [theatres, board]);

  return (
    <div className="flex h-full flex-col">
      <DeskHeader session={session} desk="ot" onDeskChange={onDeskChange} notice={notice} />
      <nav role="tablist" aria-label="Operation theatre" className="flex shrink-0 gap-1 border-b border-slate-200 bg-white px-2">
        {TABS.map((t, i) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} title={`${t.label} (Alt+${i + 1})`} onClick={() => setTab(t.id)}
            className={`-mb-px h-8 whitespace-nowrap border-b-2 px-2 text-[12px] font-medium ${tab === t.id ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>
            {t.label}
          </button>
        ))}
      </nav>
      {tab === 'book' ? (
        <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50 p-3">
          <BookForm theatres={theatres} doctors={doctors} onError={report} onBooked={(d) => {
            done(`${d.summary.booking.number}: ${d.summary.booking.theatreName}, ${when(d.summary.booking.scheduledStart)}`);
            setDay(new Date(d.summary.booking.scheduledStart).toLocaleDateString('en-CA', { timeZone: IST }));
            setSelected(d.summary.booking.id);
            setTab('board');
          }} />
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,32rem)]">
          <section aria-label="Day board" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white">
            <div className="flex items-center gap-1 border-b border-slate-200 px-2 py-1">
              <button type="button" className="btn-ghost h-6" aria-label="Previous day" onClick={() => setDay(shiftDay(day, -1))}>‹</button>
              <input type="date" aria-label="Day" className="field h-6 w-36" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
              <button type="button" className="btn-ghost h-6" aria-label="Next day" onClick={() => setDay(shiftDay(day, 1))}>›</button>
              <button type="button" className="btn-ghost h-6" onClick={() => setDay(todayIst())}>Today</button>
              <button type="button" className="btn-ghost ml-auto h-6" onClick={() => void load()}>Refresh</button>
            </div>
            {board === null && <p className="p-2 text-slate-400">Loading…</p>}
            {byTheatre.map(({ theatre, rows }) => (
              <table key={theatre.code} className="w-full border-collapse text-[12px]" aria-label={theatre.name}>
                <caption className="bg-slate-100 px-2 py-1 text-left text-[12px] font-semibold">{theatre.name}{!theatre.active && ' (not in use)'}</caption>
                <thead>
                  <tr className="border-b border-slate-200">
                    <th className="th w-24">Slot</th><th className="th">Patient</th><th className="th">Procedure</th><th className="th">Team</th>
                    <th className="th">PAC</th><th className="th">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {board !== null && rows.length === 0 && <tr><td colSpan={6} className="td py-1.5 text-slate-400">Free all day.</td></tr>}
                  {rows.map(({ booking: b, ageYears, pacClears }) => (
                    <tr key={b.id} aria-label={`${b.number} ${b.patientName}`} onClick={() => setSelected(b.id)}
                      className={`cursor-pointer hover:bg-slate-50 ${selected === b.id ? 'bg-indigo-50' : ''} ${b.status === 'CANCELLED' ? 'text-slate-400 line-through' : ''}`}>
                      <td className="td tabular-nums">{hhmm(b.scheduledStart)}–{hhmm(b.scheduledEnd)}{b.priority !== 'ELECTIVE' && <> <Badge tone="red">{label(b.priority)}</Badge></>}</td>
                      <td className="td"><b>{b.patientName}</b> <span className="text-[11px] text-slate-500">{ageYears ?? '?'} y/{b.gender} · <span className="font-mono">{b.uhid}</span>{b.bedCode && ` · ${b.bedCode}`}</span></td>
                      <td className="td">{b.procedure}{b.laterality !== 'NA' && <span className="text-[11px] font-semibold text-red-700"> ({label(b.laterality)})</span>}</td>
                      <td className="td text-[11px]">{b.surgeon}{b.anaesthetist && <div className="text-slate-500">Anaes: {b.anaesthetist}</div>}</td>
                      <td className="td">{b.pacOutcome ? <Badge tone={pacClears ? PAC_TONE[b.pacOutcome] : 'red'}>{pacClears ? label(b.pacOutcome) : b.pacOutcome === 'FIT' || b.pacOutcome === 'FIT_WITH_RISK' ? 'expired' : label(b.pacOutcome)}</Badge> : <Badge tone="slate">pending</Badge>}</td>
                      <td className="td"><Badge tone={STATUS_TONE[b.status]}>{label(b.status)}</Badge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}
          </section>
          <section aria-label="Surgery" className="min-h-0 overflow-y-auto bg-slate-50 p-3">
            {detail ? (
              <BookingPanel key={`${detail.summary.booking.id}-${detail.summary.booking.version}-${detail.pacs.length}-${detail.amendments.length}`}
                detail={detail} isDoctor={isDoctor} onFloor={onFloor} consumables={consumables} act={act} />
            ) : <p className="m-6 text-center text-slate-400">Choose a surgery on the board, or book a slot (Alt+2).</p>}
          </section>
        </div>
      )}
    </div>
  );
}

type Act = (action: () => Promise<BookingDetail>, text: string) => Promise<boolean>;

function BookingPanel({ detail, isDoctor, onFloor, consumables, act }: {
  detail: BookingDetail; isDoctor: boolean; onFloor: boolean; consumables: ConsumableItem[]; act: Act;
}) {
  const { booking: b, ageYears, pacClears } = detail.summary;
  const [cancelling, setCancelling] = useState<string | null>(null);
  return (
    <div className="space-y-3 text-[12px]">
      <header>
        <h2 className="text-[15px] font-semibold">{b.procedure}{b.laterality !== 'NA' && <span className="text-red-700"> — {label(b.laterality)} side</span>}</h2>
        <p className="text-slate-600"><span className="font-mono">{b.number}</span> · {b.theatreName} · {when(b.scheduledStart)}–{hhmm(b.scheduledEnd)} · <Badge tone={STATUS_TONE[b.status]}>{label(b.status)}</Badge></p>
        <p className="text-slate-600"><b>{b.patientName}</b> · {ageYears ?? '?'} y/{b.gender} · <span className="font-mono">{b.uhid}</span> · {b.admissionNumber}{b.bedCode && ` · bed ${b.bedCode}`}</p>
        <p className="text-slate-600">Surgeon {b.surgeon}{b.assistant && `, assisted by ${b.assistant}`}{b.anaesthetist && ` · anaesthetist ${b.anaesthetist}`}
          {b.plannedAnaesthesia && ` · planned ${ANAESTHESIA_LABEL[b.plannedAnaesthesia].toLowerCase()} anaesthesia`}</p>
        {(b.wheelsInAt || b.wheelsOutAt) && (
          <p className="text-slate-600">Wheels in {hhmm(b.wheelsInAt)}{b.incisionAt && ` · incision ${hhmm(b.incisionAt)}`}{b.closureAt && ` · closure ${hhmm(b.closureAt)}`}{b.wheelsOutAt && ` · wheels out ${hhmm(b.wheelsOutAt)}`}</p>
        )}
        {b.status === 'CANCELLED' && <p className="text-slate-600">Cancelled: {b.cancelReason}</p>}
      </header>

      <section aria-label="Pre-anaesthesia check-up" className="rounded border border-slate-200 bg-white p-2">
        <h3 className="section-title mb-1">Pre-anaesthesia check-up</h3>
        {detail.pacs.length === 0 ? <p className="text-slate-500">No PAC yet: surgery cannot start without a clearance.</p> : (
          <ul className="space-y-1">
            {detail.pacs.map((p, i) => (
              <li key={p.id} className={i > 0 ? 'text-slate-400' : ''}>
                <Badge tone={PAC_TONE[p.outcome]}>{label(p.outcome)}</Badge> ASA {p.asaClass}{p.asaEmergency && 'E'}{p.mallampati && ` · Mallampati ${p.mallampati}`}
                {' '}· {ANAESTHESIA_LABEL[p.plannedAnaesthesia]} · valid to {p.validUntil} · {p.assessedBy}, {when(p.assessedAt)}
                {p.riskNote && <div className="text-amber-800">{p.riskNote}</div>}
                {i === 0 && detail.pacs.length > 1 && <span className="text-[11px] text-slate-500"> (latest: this one decides)</span>}
              </li>
            ))}
          </ul>
        )}
        {b.status === 'SCHEDULED' && isDoctor && <PacForm plan={b.plannedAnaesthesia} onSave={(pac) => act(() => ot.pac(b.id, pac), `PAC recorded: ${label(pac.outcome)}`)} />}
      </section>

      {b.status === 'SCHEDULED' && (
        <div className="flex flex-wrap items-center gap-2">
          {onFloor && (
            <button type="button" className="btn-primary" disabled={!pacClears} title={pacClears ? undefined : 'Needs a valid PAC clearance'}
              onClick={() => void act(() => ot.start(b.id), `${b.number}: wheels in`)}>Wheels in (start surgery)</button>
          )}
          {!pacClears && <span className="text-amber-800">Waiting for a valid pre-anaesthesia clearance.</span>}
          {cancelling === null ? (
            <button type="button" className="btn-ghost ml-auto" onClick={() => setCancelling('')}>Cancel booking…</button>
          ) : (
            <span className="ml-auto flex gap-1">
              <input aria-label="Reason for cancelling" className="field h-7 w-56" maxLength={300} autoFocus value={cancelling} onChange={(e) => setCancelling(e.target.value)} />
              <button type="button" className="btn-secondary text-red-700" disabled={!cancelling.trim()}
                onClick={() => void act(() => ot.cancel(b.id, cancelling.trim()), `${b.number} cancelled`)}>Cancel booking</button>
            </span>
          )}
        </div>
      )}

      {b.status === 'IN_PROGRESS' && onFloor && (
        <section aria-label="During surgery" className="space-y-2 rounded border border-amber-200 bg-amber-50/40 p-2">
          <div className="flex flex-wrap gap-2">
            {!b.incisionAt && <button type="button" className="btn-secondary" onClick={() => void act(() => ot.times(b.id, new Date().toISOString()), 'Incision time recorded')}>Incision now</button>}
            {b.incisionAt && !b.closureAt && (
              <button type="button" className="btn-secondary" onClick={() => void act(() => ot.times(b.id, b.incisionAt, new Date().toISOString()), 'Closure time recorded')}>Closure now</button>
            )}
            <button type="button" className="btn-primary ml-auto" disabled={!b.intraopSigned} title={b.intraopSigned ? undefined : 'The surgeon signs the intra-operative record first'}
              onClick={() => void act(() => ot.complete(b.id), `${b.number}: wheels out, surgery closed`)}>Wheels out (close surgery)</button>
          </div>
          <Consumables detail={detail} catalogue={consumables} act={act} />
        </section>
      )}
      {b.status !== 'IN_PROGRESS' && detail.consumables.length > 0 && <Consumables detail={detail} catalogue={consumables} act={act} readOnly />}

      {(b.status === 'IN_PROGRESS' || b.status === 'COMPLETED') && (
        <>
          <AnaesthesiaPanel detail={detail} editable={isDoctor} act={act} />
          <IntraopPanel detail={detail} editable={isDoctor} act={act} />
        </>
      )}
      {detail.amendments.length > 0 && (
        <section aria-label="Amendments" className="rounded border border-slate-200 bg-white p-2">
          <h3 className="section-title mb-1">Amendments</h3>
          <ul className="space-y-1">{detail.amendments.map((a) => (
            <li key={a.id}><b>{a.recordKind === 'INTRAOP' ? 'Intra-operative' : 'Anaesthesia'}:</b> {a.content} <span className="text-slate-500">({a.reason}; {a.author}, {when(a.recordedAt)})</span></li>
          ))}</ul>
        </section>
      )}
      {isDoctor && (b.anaesthesiaSigned || b.intraopSigned) && (
        <AmendmentForm kinds={[...(b.intraopSigned ? ['INTRAOP' as const] : []), ...(b.anaesthesiaSigned ? ['ANAESTHESIA' as const] : [])]}
          onSave={(kind, reason, content) => act(() => ot.amend(b.id, kind, reason, content), 'Amendment recorded')} />
      )}
    </div>
  );
}

function PacForm({ plan, onSave }: { plan?: Anaesthesia; onSave(pac: NewPac): Promise<boolean> }) {
  const [form, setForm] = useState<NewPac>({
    asaClass: 1, asaEmergency: false, allergiesReviewed: false, investigationsReviewed: false, consentObtained: false,
    plannedAnaesthesia: plan ?? 'GA', outcome: 'FIT', validDays: 7,
  });
  const problems = useProblems();
  const set = (patch: Partial<NewPac>) => setForm((f) => ({ ...f, ...patch }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: string[] = [];
    const clears = form.outcome === 'FIT' || form.outcome === 'FIT_WITH_RISK';
    if (clears && !(form.allergiesReviewed && form.investigationsReviewed && form.consentObtained)) {
      found.push('To clear the patient: review allergies and investigations, and take anaesthesia consent');
    }
    if (form.outcome !== 'FIT' && !form.riskNote?.trim()) found.push('Say what the risk is, or why the patient is not fit now');
    problems.set(found);
    if (found.length === 0) await onSave({ ...form, riskNote: form.riskNote?.trim() || undefined, comorbidities: form.comorbidities?.trim() || undefined });
  };
  return (
    <form aria-label="Record the PAC" onSubmit={(e) => void submit(e)} className="mt-2 space-y-1.5 border-t border-slate-100 pt-2">
      <div className="grid grid-cols-4 gap-2">
        <label className="text-[11px] text-slate-500">ASA class
          <select className="field" value={form.asaClass} onChange={(e) => set({ asaClass: Number(e.target.value) })}>
            {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{['I', 'II', 'III', 'IV', 'V', 'VI'][n - 1]}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Mallampati
          <select className="field" value={form.mallampati ?? ''} onChange={(e) => set({ mallampati: e.target.value ? Number(e.target.value) : undefined })}>
            <option value="">—</option>{[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Anaesthesia
          <select className="field" value={form.plannedAnaesthesia} onChange={(e) => set({ plannedAnaesthesia: e.target.value as Anaesthesia })}>
            {ANAESTHESIA.map((a) => <option key={a} value={a}>{ANAESTHESIA_LABEL[a]}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Valid (days)
          <input className="field" type="number" min={0} max={30} value={form.validDays} onChange={(e) => set({ validDays: Number(e.target.value) })} />
        </label>
      </div>
      <label className="block text-[11px] text-slate-500">Comorbidities
        <input className="field" maxLength={500} value={form.comorbidities ?? ''} onChange={(e) => set({ comorbidities: e.target.value })} />
      </label>
      <fieldset className="flex flex-wrap gap-3">
        <legend className="sr-only">Checklist</legend>
        <label className="flex items-center gap-1"><input type="checkbox" checked={form.asaEmergency} onChange={(e) => set({ asaEmergency: e.target.checked })} />Emergency (E)</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={form.allergiesReviewed} onChange={(e) => set({ allergiesReviewed: e.target.checked })} />Allergies reviewed</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={form.investigationsReviewed} onChange={(e) => set({ investigationsReviewed: e.target.checked })} />Investigations reviewed</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={form.consentObtained} onChange={(e) => set({ consentObtained: e.target.checked })} />Anaesthesia consent taken</label>
      </fieldset>
      <div className="flex items-end gap-2">
        <div role="radiogroup" aria-label="Outcome" className="flex gap-1">
          {(['FIT', 'FIT_WITH_RISK', 'UNFIT', 'DEFERRED'] as PacOutcome[]).map((o) => (
            <label key={o} className={`btn h-6 cursor-pointer border ${form.outcome === o ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-600'}`}>
              <input type="radio" name="pac-outcome" className="sr-only" checked={form.outcome === o} onChange={() => set({ outcome: o })} />{label(o)}
            </label>
          ))}
        </div>
        {form.outcome !== 'FIT' && (
          <input aria-label="Risk or reason" className="field flex-1" maxLength={500} placeholder="Risk, or why not fit now" value={form.riskNote ?? ''} onChange={(e) => set({ riskNote: e.target.value })} />
        )}
        <button type="submit" className="btn-primary ml-auto">Record PAC</button>
      </div>
      <ProblemList problems={problems.list} />
    </form>
  );
}

function Consumables({ detail, catalogue, act, readOnly = false }: { detail: BookingDetail; catalogue: ConsumableItem[]; act: Act; readOnly?: boolean }) {
  const [code, setCode] = useState('');
  const [quantity, setQuantity] = useState('1');
  const id = detail.summary.booking.id;
  return (
    <div aria-label="Consumables" role="group">
      <h3 className="section-title mb-1">Consumables (billed on the IPD bill)</h3>
      {detail.consumables.length > 0 && (
        <table className="mb-1 w-full border-collapse bg-white text-[12px]" aria-label="Consumables used">
          <tbody className="divide-y divide-slate-100">
            {detail.consumables.map((c) => (
              <tr key={c.id}><td className="td">{c.name}</td><td className="td text-right tabular-nums">{c.quantity}</td><td className="td text-[11px] text-slate-500">{c.loggedBy}, {hhmm(c.loggedAt)}</td>
                <td className="td text-right">{!readOnly && <button type="button" className="btn-ghost h-6" aria-label={`Remove ${c.name}`} onClick={() => void act(() => ot.removeConsumable(id, c.id), `${c.name} removed`)}>Remove</button>}</td></tr>
            ))}
          </tbody>
        </table>
      )}
      {!readOnly && (
        <div className="flex gap-1">
          <select aria-label="Consumable" className="field h-7" value={code} onChange={(e) => setCode(e.target.value)}>
            <option value="">Choose…</option>{catalogue.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
          </select>
          <input aria-label="Consumable quantity" inputMode="decimal" className="field h-7 w-16 text-right" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
          <button type="button" className="btn-secondary" disabled={!code || !(Number(quantity) > 0)}
            onClick={() => void act(() => ot.addConsumable(id, code, Number(quantity)), 'Consumable logged').then((ok) => { if (ok) { setCode(''); setQuantity('1'); } })}>Log</button>
        </div>
      )}
    </div>
  );
}

const localNow = () => new Date().toLocaleString('sv-SE', { timeZone: IST }).slice(0, 16).replace(' ', 'T');
const toLocal = (iso?: string) => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: IST }).slice(0, 16).replace(' ', 'T') : '');

function AnaesthesiaPanel({ detail, editable, act }: { detail: BookingDetail; editable: boolean; act: Act }) {
  const r = detail.anaesthesia;
  const b = detail.summary.booking;
  const [form, setForm] = useState({
    technique: (r?.technique ?? b.plannedAnaesthesia ?? 'GA') as Anaesthesia, airway: r?.airway ?? '', agents: r?.agents ?? '',
    startedAt: toLocal(r?.startedAt ?? b.wheelsInAt) || localNow(), endedAt: toLocal(r?.endedAt), fluids: r?.fluids ?? '',
    bloodLossMl: r?.bloodLossMl?.toString() ?? '', events: r?.events ?? '', recoveryNote: r?.recoveryNote ?? '', aldreteScore: r?.aldreteScore?.toString() ?? '',
  });
  const problems = useProblems();
  if (r?.signedAt || !editable) {
    return r ? (
      <section aria-label="Anaesthesia record" className="rounded border border-slate-200 bg-white p-2">
        <h3 className="section-title mb-1">Anaesthesia record {r.signedAt ? <Badge tone="emerald">Signed {when(r.signedAt)}</Badge> : <Badge tone="amber">Draft</Badge>}</h3>
        <p>{ANAESTHESIA_LABEL[r.technique]} by {r.anaesthetist} · {hhmm(r.startedAt)}–{hhmm(r.endedAt)}{r.airway && ` · ${r.airway}`}{r.aldreteScore !== undefined && ` · Aldrete ${r.aldreteScore}`}</p>
        {r.agents && <p className="text-slate-600">Agents: {r.agents}</p>}
        {r.events && <p className="text-slate-600">Events: {r.events}</p>}
        {r.recoveryNote && <p className="text-slate-600">Recovery: {r.recoveryNote}</p>}
      </section>
    ) : null;
  }
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const save = (sign: boolean) => {
    const found: string[] = [];
    if (sign && !form.endedAt) found.push('Record when anaesthesia ended before signing');
    problems.set(found);
    if (found.length > 0) return;
    const record: AnaesthesiaRecord = {
      technique: form.technique, airway: form.airway.trim() || undefined, agents: form.agents.trim() || undefined,
      startedAt: istInstant(form.startedAt), endedAt: form.endedAt ? istInstant(form.endedAt) : undefined, fluids: form.fluids.trim() || undefined,
      bloodLossMl: form.bloodLossMl ? Number(form.bloodLossMl) : undefined, events: form.events.trim() || undefined,
      recoveryNote: form.recoveryNote.trim() || undefined, aldreteScore: form.aldreteScore ? Number(form.aldreteScore) : undefined,
    };
    void act(() => ot.anaesthesia(b.id, record, sign), sign ? 'Anaesthesia record signed' : 'Anaesthesia record saved');
  };
  return (
    <form aria-label="Anaesthesia record" onSubmit={(e) => { e.preventDefault(); save(false); }} className="space-y-1.5 rounded border border-slate-200 bg-white p-2">
      <h3 className="section-title">Anaesthesia record</h3>
      <div className="grid grid-cols-3 gap-2">
        <label className="text-[11px] text-slate-500">Technique
          <select className="field" value={form.technique} onChange={(e) => set({ technique: e.target.value as Anaesthesia })}>{ANAESTHESIA.map((a) => <option key={a} value={a}>{ANAESTHESIA_LABEL[a]}</option>)}</select>
        </label>
        <label className="text-[11px] text-slate-500">Started<input type="datetime-local" className="field" value={form.startedAt} onChange={(e) => set({ startedAt: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Ended<input type="datetime-local" className="field" value={form.endedAt} onChange={(e) => set({ endedAt: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Airway<input className="field" maxLength={100} placeholder="ETT 7.5 cuffed / LMA / natural" value={form.airway} onChange={(e) => set({ airway: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Blood loss (mL)<input className="field" inputMode="numeric" value={form.bloodLossMl} onChange={(e) => set({ bloodLossMl: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Aldrete (0–10)<input className="field" inputMode="numeric" value={form.aldreteScore} onChange={(e) => set({ aldreteScore: e.target.value })} /></label>
      </div>
      <label className="block text-[11px] text-slate-500">Agents (induction, maintenance, reversal)<input className="field" maxLength={500} value={form.agents} onChange={(e) => set({ agents: e.target.value })} /></label>
      <label className="block text-[11px] text-slate-500">Intra-operative events<input className="field" maxLength={2000} value={form.events} onChange={(e) => set({ events: e.target.value })} /></label>
      <label className="block text-[11px] text-slate-500">Recovery<input className="field" maxLength={1000} value={form.recoveryNote} onChange={(e) => set({ recoveryNote: e.target.value })} /></label>
      <ProblemList problems={problems.list} />
      <div className="flex justify-end gap-2">
        <button type="submit" className="btn-secondary">Save draft</button>
        <button type="button" className="btn-primary" onClick={() => save(true)}>Sign anaesthesia record</button>
      </div>
    </form>
  );
}

function IntraopPanel({ detail, editable, act }: { detail: BookingDetail; editable: boolean; act: Act }) {
  const r = detail.intraop;
  const b = detail.summary.booking;
  const [form, setForm] = useState<IntraopRecord>({
    procedurePerformed: r?.procedurePerformed ?? b.procedure, findings: r?.findings ?? '', implants: r?.implants ?? '', specimens: r?.specimens ?? '',
    signInDone: r?.signInDone ?? false, timeOutDone: r?.timeOutDone ?? false, signOutDone: r?.signOutDone ?? false,
    countsCorrect: r?.countsCorrect ?? true, countsNote: r?.countsNote ?? '', complications: r?.complications ?? '', postOpInstructions: r?.postOpInstructions ?? '',
  });
  const problems = useProblems();
  if (r?.signedAt || !editable) {
    return r ? (
      <section aria-label="Intra-operative record" className="rounded border border-slate-200 bg-white p-2">
        <h3 className="section-title mb-1">Intra-operative record {r.signedAt ? <Badge tone="emerald">Signed {when(r.signedAt)}</Badge> : <Badge tone="amber">Draft</Badge>}</h3>
        <p><b>{r.procedurePerformed}</b> · {r.surgeon}</p>
        {r.findings && <p className="text-slate-600">Findings: {r.findings}</p>}
        {r.implants && <p className="text-slate-600">Implants: {r.implants}</p>}
        {r.specimens && <p className="text-slate-600">Specimens: {r.specimens}</p>}
        <p className="text-slate-600">WHO checklist: sign in {r.signInDone ? '✓' : '✗'} · time out {r.timeOutDone ? '✓' : '✗'} · sign out {r.signOutDone ? '✓' : '✗'} · counts {r.countsCorrect ? 'correct' : `NOT correct: ${r.countsNote}`}</p>
        {r.postOpInstructions && <p className="text-slate-600">Post-op: {r.postOpInstructions}</p>}
      </section>
    ) : null;
  }
  const set = (patch: Partial<IntraopRecord>) => setForm((f) => ({ ...f, ...patch }));
  const save = (sign: boolean) => {
    const found: string[] = [];
    if (!form.procedurePerformed.trim()) found.push('Enter the procedure performed');
    if (!form.countsCorrect && !form.countsNote?.trim()) found.push('Record the count discrepancy and what was done');
    if (sign && !(form.signInDone && form.timeOutDone && form.signOutDone)) found.push('Complete the WHO checklist (sign in, time out, sign out) before signing');
    problems.set(found);
    if (found.length > 0) return;
    const clean = (s?: string) => s?.trim() || undefined;
    void act(() => ot.intraop(b.id, { ...form, findings: clean(form.findings), implants: clean(form.implants), specimens: clean(form.specimens),
      countsNote: clean(form.countsNote), complications: clean(form.complications), postOpInstructions: clean(form.postOpInstructions) }, sign),
    sign ? 'Intra-operative record signed' : 'Intra-operative record saved');
  };
  return (
    <form aria-label="Intra-operative record" onSubmit={(e) => { e.preventDefault(); save(false); }} className="space-y-1.5 rounded border border-slate-200 bg-white p-2">
      <h3 className="section-title">Intra-operative record</h3>
      <label className="block text-[11px] text-slate-500">Procedure performed<input className="field" maxLength={300} value={form.procedurePerformed} onChange={(e) => set({ procedurePerformed: e.target.value })} /></label>
      <label className="block text-[11px] text-slate-500">Findings<input className="field" maxLength={2000} value={form.findings ?? ''} onChange={(e) => set({ findings: e.target.value })} /></label>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-[11px] text-slate-500">Implants<input className="field" maxLength={500} value={form.implants ?? ''} onChange={(e) => set({ implants: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Specimens sent<input className="field" maxLength={300} value={form.specimens ?? ''} onChange={(e) => set({ specimens: e.target.value })} /></label>
      </div>
      <fieldset className="flex flex-wrap gap-3">
        <legend className="text-[11px] text-slate-500">WHO Surgical Safety Checklist and counts</legend>
        <label className="flex items-center gap-1"><input type="checkbox" checked={form.signInDone} onChange={(e) => set({ signInDone: e.target.checked })} />Sign in</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={form.timeOutDone} onChange={(e) => set({ timeOutDone: e.target.checked })} />Time out</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={form.signOutDone} onChange={(e) => set({ signOutDone: e.target.checked })} />Sign out</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={form.countsCorrect} onChange={(e) => set({ countsCorrect: e.target.checked })} />Swab, needle and instrument counts correct</label>
      </fieldset>
      {!form.countsCorrect && <label className="block text-[11px] text-slate-500">Count discrepancy and action<input className="field" maxLength={300} value={form.countsNote ?? ''} onChange={(e) => set({ countsNote: e.target.value })} /></label>}
      <label className="block text-[11px] text-slate-500">Complications<input className="field" maxLength={1000} value={form.complications ?? ''} onChange={(e) => set({ complications: e.target.value })} /></label>
      <label className="block text-[11px] text-slate-500">Post-operative instructions<input className="field" maxLength={1000} value={form.postOpInstructions ?? ''} onChange={(e) => set({ postOpInstructions: e.target.value })} /></label>
      <ProblemList problems={problems.list} />
      <div className="flex justify-end gap-2">
        <button type="submit" className="btn-secondary">Save draft</button>
        <button type="button" className="btn-primary" onClick={() => save(true)}>Sign intra-operative record</button>
      </div>
    </form>
  );
}

function AmendmentForm({ kinds, onSave }: { kinds: ('INTRAOP' | 'ANAESTHESIA')[]; onSave(kind: 'INTRAOP' | 'ANAESTHESIA', reason: string, content: string): Promise<boolean> }) {
  const [kind, setKind] = useState(kinds[0]!);
  const [reason, setReason] = useState('');
  const [content, setContent] = useState('');
  return (
    <form aria-label="Amend a signed record" className="space-y-1 rounded border border-slate-200 bg-white p-2" onSubmit={(e) => {
      e.preventDefault();
      void onSave(kind, reason.trim(), content.trim()).then((ok) => { if (ok) { setReason(''); setContent(''); } });
    }}>
      <h3 className="section-title">Amend a signed record</h3>
      <div className="flex gap-2">
        <select aria-label="Record" className="field w-44" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          {kinds.map((k) => <option key={k} value={k}>{k === 'INTRAOP' ? 'Intra-operative' : 'Anaesthesia'}</option>)}
        </select>
        <input aria-label="Reason for the amendment" className="field" maxLength={300} placeholder="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <input aria-label="Amendment" className="field" maxLength={4000} placeholder="What is added or corrected" value={content} onChange={(e) => setContent(e.target.value)} />
      <div className="flex justify-end"><button type="submit" className="btn-secondary" disabled={!reason.trim() || !content.trim()}>Add amendment</button></div>
    </form>
  );
}

function BookForm({ theatres, doctors, onError, onBooked }: {
  theatres: Theatre[]; doctors: OtDoctor[]; onError(e: unknown): void; onBooked(detail: BookingDetail): void;
}) {
  const [admissions, setAdmissions] = useState<Admission[]>([]);
  const [form, setForm] = useState({
    admissionId: '', theatreCode: 'OT-1', procedure: '', laterality: 'NA' as Laterality, priority: 'ELECTIVE' as OtPriority,
    surgeonId: '', assistantId: '', anaesthetistId: '', plannedAnaesthesia: 'GA' as Anaesthesia, start: '', durationMinutes: '60', remarks: '',
  });
  const problems = useProblems();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    frontOffice.admissions().then(setAdmissions, onError);
  }, [onError]);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: string[] = [];
    if (!form.admissionId) found.push('Choose the admitted patient');
    if (!form.procedure.trim()) found.push('Enter the procedure');
    if (!form.surgeonId) found.push('Choose the surgeon');
    if (!form.start) found.push('Choose the start of the slot');
    const minutes = Number(form.durationMinutes);
    if (!(minutes >= 15 && minutes <= 720)) found.push('A slot lasts 15 minutes to 12 hours');
    problems.set(found);
    if (found.length > 0) return;
    setBusy(true);
    try {
      onBooked(await ot.book({
        admissionId: form.admissionId, theatreCode: form.theatreCode, procedure: form.procedure.trim(), laterality: form.laterality,
        priority: form.priority, surgeonId: form.surgeonId, assistantId: form.assistantId || undefined, anaesthetistId: form.anaesthetistId || undefined,
        plannedAnaesthesia: form.plannedAnaesthesia, start: istInstant(form.start), durationMinutes: minutes, remarks: form.remarks.trim() || undefined,
      }));
    } catch (error) {
      if (error instanceof ApiError && [400, 409, 422].includes(error.status)) problems.set([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  const doctorOptions = doctors.map((d) => <option key={d.id} value={d.id}>{d.name}{d.department ? ` (${d.department})` : ''}</option>);
  return (
    <form aria-label="Book an OT slot" onSubmit={(e) => void submit(e)} className="mx-auto max-w-3xl space-y-2 rounded border border-slate-200 bg-white p-3 text-[12px]">
      <h2 className="text-[15px] font-semibold">Book an OT slot</h2>
      <label className="block text-[11px] text-slate-500">Admitted patient
        <select className="field" value={form.admissionId} onChange={(e) => set({ admissionId: e.target.value })}>
          <option value="">Choose…</option>
          {admissions.map((a) => <option key={a.admissionId} value={a.admissionId}>{a.patientName} · {a.uhid} · {a.admissionNumber}{a.currentBed ? ` · ${a.currentBed.bedCode}` : ''}</option>)}
        </select>
      </label>
      <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)] gap-2">
        <label className="text-[11px] text-slate-500">Procedure<input className="field" maxLength={200} value={form.procedure} onChange={(e) => set({ procedure: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Side
          <select className="field" value={form.laterality} onChange={(e) => set({ laterality: e.target.value as Laterality })}>
            {(['NA', 'LEFT', 'RIGHT', 'BILATERAL'] as Laterality[]).map((l) => <option key={l} value={l}>{l === 'NA' ? 'Not applicable' : label(l)}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Priority
          <select className="field" value={form.priority} onChange={(e) => set({ priority: e.target.value as OtPriority })}>
            {(['ELECTIVE', 'URGENT', 'EMERGENCY'] as OtPriority[]).map((p) => <option key={p} value={p}>{label(p)}</option>)}
          </select>
        </label>
      </div>
      <div className="grid grid-cols-4 gap-2">
        <label className="text-[11px] text-slate-500">Theatre
          <select className="field" value={form.theatreCode} onChange={(e) => set({ theatreCode: e.target.value })}>
            {theatres.filter((t) => t.active).map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Start<input type="datetime-local" className="field" value={form.start} onChange={(e) => set({ start: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Minutes<input className="field" inputMode="numeric" value={form.durationMinutes} onChange={(e) => set({ durationMinutes: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Anaesthesia
          <select className="field" value={form.plannedAnaesthesia} onChange={(e) => set({ plannedAnaesthesia: e.target.value as Anaesthesia })}>
            {ANAESTHESIA.map((a) => <option key={a} value={a}>{ANAESTHESIA_LABEL[a]}</option>)}
          </select>
        </label>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <label className="text-[11px] text-slate-500">Surgeon<select className="field" value={form.surgeonId} onChange={(e) => set({ surgeonId: e.target.value })}><option value="">Choose…</option>{doctorOptions}</select></label>
        <label className="text-[11px] text-slate-500">Assistant<select className="field" value={form.assistantId} onChange={(e) => set({ assistantId: e.target.value })}><option value="">—</option>{doctorOptions}</select></label>
        <label className="text-[11px] text-slate-500">Anaesthetist<select className="field" value={form.anaesthetistId} onChange={(e) => set({ anaesthetistId: e.target.value })}><option value="">—</option>{doctorOptions}</select></label>
      </div>
      <label className="block text-[11px] text-slate-500">Remarks<input className="field" maxLength={300} value={form.remarks} onChange={(e) => set({ remarks: e.target.value })} /></label>
      <ProblemList problems={problems.list} />
      <div className="flex items-center gap-2">
        <span className="text-[11px] text-slate-500">A slot cannot overlap another in the theatre, nor the surgeon&apos;s or the patient&apos;s other surgery.</span>
        <button type="submit" className="btn-primary ml-auto" disabled={busy}>Book slot</button>
      </div>
    </form>
  );
}
