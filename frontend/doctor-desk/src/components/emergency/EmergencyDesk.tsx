import { type FormEvent, useCallback, useEffect, useState } from 'react';
import {
  ARRIVAL_MODES, type ArrivalMode, CASE_TYPES, type CaseType, type Disposition, INJURY_TYPES, type Injury, type InjuryNature,
  type InjuryType, type MlcDetail, type MlcEntry, type MlcFields, NATURES, type Registration, type Triage, type VisitDetail,
  type VisitView, WEAPONS, type Weapon, emergency,
} from '../../api/emergency';
import { endpoints } from '../../api/endpoints';
import { type AvailableBed, type Doctor, frontOffice } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import { ANAESTHESIA, ANAESTHESIA_LABEL, type OtDoctor, type Theatre, ot } from '../../api/ot';
import type { Department, Gender } from '../../api/types';
import { ward } from '../../api/ward';
import type { Session } from '../../auth/session';
import type { DeskId } from '../../emr/diagnostics';
import { DeskHeader, type Notice } from '../DeskHeader';
import { istInstant, todayIst } from '../ot/OtDesk';
import { Badge, label, when } from '../ui';

type Tab = 'board' | 'register' | 'mlc';
const TABS: { id: Tab; label: string }[] = [
  { id: 'board', label: 'Casualty board' },
  { id: 'register', label: "Today's register" },
  { id: 'mlc', label: 'MLC register' },
];

const TRIAGE_TONE = { RED: 'red', YELLOW: 'amber', GREEN: 'emerald' } as const;
const TRIAGE_STRIPE = { RED: 'border-l-red-600', YELLOW: 'border-l-amber-400', GREEN: 'border-l-emerald-500' } as const;
const CLOSING: Disposition[] = ['DISCHARGED', 'REFERRED', 'LAMA', 'ABSCONDED', 'DIED'];

const failure = (e: unknown) => (e instanceof ApiError && [400, 409, 422].includes(e.status) ? e.message : null);
const ProblemList = ({ problems }: { problems: string[] }) =>
  problems.length > 0 ? <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null;

/**
 * Emergency & casualty: rapid registration (unidentified patients too), triage (RED, YELLOW,
 * GREEN with GCS), vitals and resuscitation notes, the medico-legal case register, and one-step
 * transfer to an IPD bed or to theatre (Alt+1..3).
 */
export function EmergencyDesk({ session, onDeskChange }: { session: Session; onDeskChange?(desk: DeskId): void }) {
  const isDoctor = session.roles.includes('DOCTOR');
  const clinical = isDoctor || session.roles.includes('NURSE');
  const canReadMlc = clinical || session.roles.includes('ADMINISTRATOR') || session.roles.includes('MRD_OFFICER');
  const [tab, setTab] = useState<Tab>('board');
  const [board, setBoard] = useState<VisitView[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<VisitDetail | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const report = useCallback((e: unknown) => setNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Something went wrong' }), []);
  const done = useCallback((text: string) => setNotice({ kind: 'ok', text }), []);

  const load = useCallback(async () => {
    try {
      setBoard(await emergency.board());
    } catch (e) {
      report(e);
    }
  }, [report]);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 20_000);
    return () => window.clearInterval(timer);
  }, [load]);
  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    emergency.detail(selected).then(setDetail, report);
  }, [selected, report]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const i = e.altKey ? ['Digit1', 'Digit2', 'Digit3'].indexOf(e.code) : -1;
      if (i >= 0 && (i < 2 || canReadMlc)) {
        e.preventDefault();
        setTab(TABS[i]!.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canReadMlc]);

  const act = async (action: () => Promise<VisitDetail>, text: string): Promise<boolean> => {
    try {
      setDetail(await action());
      done(text);
      void load();
      return true;
    } catch (e) {
      const message = failure(e);
      if (message) setNotice({ kind: 'error', text: message });
      else report(e);
      return false;
    }
  };

  return (
    <div className="flex h-full flex-col">
      <DeskHeader session={session} desk="emergency" onDeskChange={onDeskChange} notice={notice} />
      <nav role="tablist" aria-label="Casualty" className="flex shrink-0 gap-1 border-b border-slate-200 bg-white px-2">
        {TABS.filter((t) => t.id !== 'mlc' || canReadMlc).map((t, i) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} title={`${t.label} (Alt+${i + 1})`} onClick={() => setTab(t.id)}
            className={`-mb-px h-8 whitespace-nowrap border-b-2 px-2 text-[12px] font-medium ${tab === t.id ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>
            {t.label}{t.id === 'board' && board && board.length > 0 && <> <Badge tone={board.some((v) => v.visit.triageCategory === 'RED') ? 'red' : 'slate'}>{board.length}</Badge></>}
          </button>
        ))}
      </nav>
      {tab === 'board' && (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,34rem)]">
          <section aria-label="Casualty board" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white">
            <RegistrationForm onError={report} onRegistered={(d) => {
              done(`${d.summary.visit.number}: ${d.summary.visit.patientName} registered`);
              setSelected(d.summary.visit.id);
              void load();
            }} />
            <VisitTable rows={board} selected={selected} onSelect={setSelected} />
          </section>
          <section aria-label="Patient in casualty" className="min-h-0 overflow-y-auto bg-slate-50 p-3">
            {detail ? (
              <VisitPanel key={`${detail.summary.visit.id}-${detail.summary.visit.version}-${detail.triages.length}`} detail={detail}
                isDoctor={isDoctor} clinical={clinical} canReadMlc={canReadMlc} act={act} onError={report} onDone={done} />
            ) : <p className="m-6 text-center text-slate-400">Choose a patient on the board, or register a new arrival.</p>}
          </section>
        </div>
      )}
      {tab === 'register' && <DayRegister onError={report} />}
      {tab === 'mlc' && canReadMlc && <MlcRegister onError={report} />}
    </div>
  );
}

function VisitTable({ rows, selected, onSelect, showDisposition = false }: {
  rows: VisitView[] | null; selected?: string | null; onSelect?(id: string): void; showDisposition?: boolean;
}) {
  return (
    <table className="w-full border-collapse text-[12px]" aria-label={showDisposition ? 'Visits' : 'In casualty now'}>
      <thead>
        <tr className="border-b border-slate-200">
          <th className="th">Triage</th><th className="th">Patient</th><th className="th">Complaint</th><th className="th">Arrived</th>
          <th className="th">{showDisposition ? 'Outcome' : 'Status'}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {rows === null && <tr><td colSpan={5} className="td py-2 text-slate-400">Loading…</td></tr>}
        {rows?.length === 0 && <tr><td colSpan={5} className="td py-2 text-slate-400">{showDisposition ? 'No visits.' : 'Nobody in casualty.'}</td></tr>}
        {rows?.map(({ visit: v, ageYears, waitingMinutes }) => (
          <tr key={v.id} aria-label={`${v.number} ${v.patientName}`} onClick={() => onSelect?.(v.id)}
            className={`border-l-4 ${v.triageCategory ? TRIAGE_STRIPE[v.triageCategory] : 'border-l-slate-300'} ${onSelect ? 'cursor-pointer hover:bg-slate-50' : ''} ${selected === v.id ? 'bg-indigo-50' : ''}`}>
            <td className="td">{v.triageCategory ? <Badge tone={TRIAGE_TONE[v.triageCategory]}>{v.triageCategory}</Badge> : <Badge tone="slate">Not triaged</Badge>}
              {v.gcs !== undefined && v.gcs !== null && <div className="text-[11px] text-slate-500">GCS {v.gcs}</div>}</td>
            <td className="td"><b>{v.patientName}</b>{v.unidentified && <> <Badge tone="amber">Unidentified</Badge></>}{v.mlcNumber && <> <Badge tone="red">MLC</Badge></>}
              <div className="text-[11px] text-slate-500">{ageYears ?? '?'} y/{v.gender} · <span className="font-mono">{v.uhid}</span> · {v.number}</div></td>
            <td className="td">{v.chiefComplaint}<div className="text-[11px] text-slate-500">{label(v.arrivalMode)}{v.broughtByName && ` · ${v.broughtByName}`}</div></td>
            <td className="td tabular-nums">{when(v.arrivedAt)}{!showDisposition && <div className={`text-[11px] ${waitingMinutes > 30 && !v.triageCategory ? 'font-semibold text-red-700' : 'text-slate-500'}`}>{waitingMinutes} min</div>}</td>
            <td className="td">{showDisposition && v.disposition ? <>{label(v.disposition)}{v.admissionNumber && <div className="text-[11px] text-slate-500">{v.admissionNumber}{v.bedCode && ` · ${v.bedCode}`}</div>}</> : label(v.status)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RegistrationForm({ onRegistered, onError }: { onRegistered(d: VisitDetail): void; onError(e: unknown): void }) {
  type Who = 'KNOWN' | 'NEW' | 'UNKNOWN';
  const blank = { uhid: '', firstName: '', lastName: '', gender: 'U', ageYears: '', mobile: '', identificationNote: '', arrivalMode: 'WALK_IN' as ArrivalMode,
    broughtByName: '', broughtByRelation: '', broughtByMobile: '', chiefComplaint: '' };
  const [who, setWho] = useState<Who>('UNKNOWN');
  const [form, setForm] = useState(blank);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: string[] = [];
    if (who === 'KNOWN' && !/^SYNC-\d{8}-\d{4}$/i.test(form.uhid.trim())) found.push('Enter the UHID (SYNC-YYYYMMDD-NNNN)');
    if (who === 'NEW' && !form.firstName.trim()) found.push("Enter the patient's name");
    if (who === 'UNKNOWN' && !form.identificationNote.trim()) found.push('Describe the patient: apparent age, build, marks, clothing');
    if (form.mobile && !/^[6-9]\d{9}$/.test(form.mobile)) found.push('Mobile numbers have 10 digits starting 6-9');
    if (form.broughtByMobile && !/^[6-9]\d{9}$/.test(form.broughtByMobile)) found.push("The informant's mobile has 10 digits starting 6-9");
    setProblems(found);
    if (found.length > 0) return;
    const clean = (s: string) => s.trim() || undefined;
    const input: Registration = {
      uhid: who === 'KNOWN' ? form.uhid.trim().toUpperCase() : undefined,
      firstName: who === 'NEW' ? form.firstName.trim() : undefined,
      lastName: who === 'NEW' ? clean(form.lastName) : undefined,
      gender: who === 'KNOWN' ? undefined : form.gender,
      ageYears: who !== 'KNOWN' && form.ageYears ? Number(form.ageYears) : undefined,
      mobile: who === 'NEW' ? clean(form.mobile) : undefined,
      unidentified: who === 'UNKNOWN',
      identificationNote: who === 'UNKNOWN' ? form.identificationNote.trim() : undefined,
      arrivalMode: form.arrivalMode, broughtByName: clean(form.broughtByName), broughtByRelation: clean(form.broughtByRelation),
      broughtByMobile: clean(form.broughtByMobile), chiefComplaint: clean(form.chiefComplaint),
    };
    setBusy(true);
    try {
      onRegistered(await emergency.registerVisit(input));
      setForm(blank);
    } catch (error) {
      const message = failure(error);
      if (message) setProblems([message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form aria-label="Register an arrival" onSubmit={(e) => void submit(e)} className="space-y-1.5 border-b border-slate-200 bg-slate-50 p-2 text-[12px]">
      <div className="flex items-center gap-2">
        <h2 className="section-title">Rapid registration</h2>
        <div role="radiogroup" aria-label="Who is it" className="flex gap-1">
          {([['UNKNOWN', 'Unidentified'], ['NEW', 'New patient'], ['KNOWN', 'Has a UHID']] as [Who, string][]).map(([id, text]) => (
            <label key={id} className={`btn h-6 cursor-pointer border ${who === id ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-600'}`}>
              <input type="radio" name="er-who" className="sr-only" checked={who === id} onChange={() => setWho(id)} />{text}
            </label>
          ))}
        </div>
      </div>
      {who === 'KNOWN' && <label className="block text-[11px] text-slate-500">UHID<input className="field font-mono" value={form.uhid} onChange={(e) => set({ uhid: e.target.value })} /></label>}
      {who === 'NEW' && (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem_4rem_8rem] gap-2">
          <label className="text-[11px] text-slate-500">First name<input className="field" maxLength={60} value={form.firstName} onChange={(e) => set({ firstName: e.target.value })} /></label>
          <label className="text-[11px] text-slate-500">Last name<input className="field" maxLength={60} value={form.lastName} onChange={(e) => set({ lastName: e.target.value })} /></label>
          <GenderSelect value={form.gender} onChange={(gender) => set({ gender })} />
          <label className="text-[11px] text-slate-500">Age<input className="field" inputMode="numeric" value={form.ageYears} onChange={(e) => set({ ageYears: e.target.value })} /></label>
          <label className="text-[11px] text-slate-500">Mobile<input className="field" inputMode="tel" maxLength={10} value={form.mobile} onChange={(e) => set({ mobile: e.target.value })} /></label>
        </div>
      )}
      {who === 'UNKNOWN' && (
        <div className="grid grid-cols-[7rem_5rem_minmax(0,1fr)] gap-2">
          <GenderSelect value={form.gender} onChange={(gender) => set({ gender })} />
          <label className="text-[11px] text-slate-500">Age (approx.)<input className="field" inputMode="numeric" value={form.ageYears} onChange={(e) => set({ ageYears: e.target.value })} /></label>
          <label className="text-[11px] text-slate-500">Description (for identification)<input className="field" maxLength={300} placeholder="Apparent age, build, marks, clothing" value={form.identificationNote} onChange={(e) => set({ identificationNote: e.target.value })} /></label>
        </div>
      )}
      <div className="grid grid-cols-[8rem_minmax(0,1fr)_6rem_8rem] gap-2">
        <label className="text-[11px] text-slate-500">Arrived by
          <select className="field" value={form.arrivalMode} onChange={(e) => set({ arrivalMode: e.target.value as ArrivalMode })}>{ARRIVAL_MODES.map((m) => <option key={m} value={m}>{label(m)}</option>)}</select>
        </label>
        <label className="text-[11px] text-slate-500">Brought by<input className="field" maxLength={150} value={form.broughtByName} onChange={(e) => set({ broughtByName: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Relation<input className="field" maxLength={40} value={form.broughtByRelation} onChange={(e) => set({ broughtByRelation: e.target.value })} /></label>
        <label className="text-[11px] text-slate-500">Their mobile<input className="field" inputMode="tel" maxLength={10} value={form.broughtByMobile} onChange={(e) => set({ broughtByMobile: e.target.value })} /></label>
      </div>
      <div className="flex items-end gap-2">
        <label className="flex-1 text-[11px] text-slate-500">Chief complaint<input className="field" maxLength={300} value={form.chiefComplaint} onChange={(e) => set({ chiefComplaint: e.target.value })} /></label>
        <button type="submit" className="btn-primary" disabled={busy}>Register arrival</button>
      </div>
      <ProblemList problems={problems} />
    </form>
  );
}

function GenderSelect({ value, onChange, allowUnknown = true }: { value: string; onChange(g: string): void; allowUnknown?: boolean }) {
  return (
    <label className="text-[11px] text-slate-500">Gender
      <select className="field" value={value} onChange={(e) => onChange(e.target.value)}>
        {allowUnknown && <option value="U">Not known</option>}
        <option value="M">Male</option><option value="F">Female</option><option value="O">Other</option>
      </select>
    </label>
  );
}

type Act = (action: () => Promise<VisitDetail>, text: string) => Promise<boolean>;

function VisitPanel({ detail, isDoctor, clinical, canReadMlc, act, onError, onDone }: {
  detail: VisitDetail; isDoctor: boolean; clinical: boolean; canReadMlc: boolean; act: Act; onError(e: unknown): void; onDone(t: string): void;
}) {
  const { visit: v, ageYears, waitingMinutes } = detail.summary;
  const open = v.status !== 'DISPOSED';
  return (
    <div className="space-y-3 text-[12px]">
      <header>
        <h2 className="text-[15px] font-semibold">{v.patientName} {v.triageCategory && <Badge tone={TRIAGE_TONE[v.triageCategory]}>{v.triageCategory}</Badge>}
          {v.unidentified && <> <Badge tone="amber">Unidentified</Badge></>}</h2>
        <p className="text-slate-600">{ageYears ?? '?'} y/{v.gender} · <span className="font-mono">{v.uhid}</span> · {v.number} · arrived {when(v.arrivedAt)} ({label(v.arrivalMode)}) · {waitingMinutes} min</p>
        {v.identificationNote && <p className="text-amber-800">Description: {v.identificationNote}</p>}
        {v.mergedIntoUhid && <p className="text-indigo-700">Identified as UHID <span className="font-mono">{v.mergedIntoUhid}</span>: care continues under that record.</p>}
        {v.broughtByName && <p className="text-slate-600">Brought by {v.broughtByName}{v.broughtByRelation && ` (${v.broughtByRelation})`}{v.broughtByMobile && ` · ${v.broughtByMobile}`}</p>}
        {v.chiefComplaint && <p><b>Complaint:</b> {v.chiefComplaint}</p>}
        <p className="text-slate-600">{label(v.status)}{v.attendingDoctor && ` · ${v.attendingDoctor}`}
          {v.disposition && <> · <b>{label(v.disposition)}</b>{v.dispositionNote && `: ${v.dispositionNote}`}{v.bedCode && ` (bed ${v.bedCode})`}{v.otBookingNumber && ` (${v.otBookingNumber})`}</>}</p>
      </header>

      <section aria-label="Triage" className="rounded border border-slate-200 bg-white p-2">
        <h3 className="section-title mb-1">Triage</h3>
        {detail.triages.length === 0 && <p className="text-slate-500">Not triaged yet.</p>}
        <ul className="space-y-0.5">{detail.triages.map((t, i) => (
          <li key={t.id} className={i > 0 ? 'text-slate-400' : ''}><Badge tone={TRIAGE_TONE[t.category]}>{t.category}</Badge>
            {t.gcsTotal !== undefined && t.gcsTotal !== null && ` GCS ${t.gcsTotal} (E${t.gcsEye}V${t.gcsVerbal}M${t.gcsMotor})`} · {t.reason}{t.mechanism && ` · ${t.mechanism}`} · {t.assessedBy}, {when(t.assessedAt)}</li>
        ))}</ul>
        {open && clinical && <TriageForm onSave={(input) => act(() => emergency.triage(v.id, input), `Triaged ${input.category}`)} />}
        {open && clinical && v.status === 'WAITING' && (
          <button type="button" className="btn-secondary mt-1" onClick={() => void act(() => emergency.attend(v.id), 'In treatment')}>Start treatment</button>
        )}
      </section>

      {open && clinical && <CareEntries encounterId={v.encounterId} onError={onError} onDone={onDone} />}

      {canReadMlc && <MlcPanel visit={v} isDoctor={isDoctor} onError={onError} onChanged={(text) => { onDone(text); void act(() => emergency.detail(v.id), text); }} />}

      {v.unidentified && !v.mergedIntoUhid && <IdentifyPanel visitId={v.id} act={act} />}

      {open && clinical && <DispositionPanel detail={detail} act={act} onError={onError} />}
    </div>
  );
}

function TriageForm({ onSave }: { onSave(input: { category: Triage; gcsEye?: number; gcsVerbal?: number; gcsMotor?: number; mechanism?: string; reason: string }): Promise<boolean> }) {
  const [category, setCategory] = useState<Triage | null>(null);
  const [gcs, setGcs] = useState({ e: '', v: '', m: '' });
  const [mechanism, setMechanism] = useState('');
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    const found: string[] = [];
    if (!category) found.push('Choose RED, YELLOW or GREEN');
    if (!reason.trim()) found.push('Give the key findings behind the category');
    const parts = [gcs.e, gcs.v, gcs.m].filter(Boolean).length;
    if (parts !== 0 && parts !== 3) found.push('Record all three GCS components or none');
    setProblems(found);
    if (found.length > 0) return;
    const ok = await onSave({ category: category!, reason: reason.trim(), mechanism: mechanism.trim() || undefined,
      ...(parts === 3 ? { gcsEye: Number(gcs.e), gcsVerbal: Number(gcs.v), gcsMotor: Number(gcs.m) } : {}) });
    if (ok) { setCategory(null); setReason(''); setMechanism(''); setGcs({ e: '', v: '', m: '' }); }
  };
  const select = (key: 'e' | 'v' | 'm', max: number, text: string) => (
    <label className="text-[11px] text-slate-500">{text}
      <select className="field w-14" value={gcs[key]} onChange={(ev) => setGcs({ ...gcs, [key]: ev.target.value })}>
        <option value="">—</option>{Array.from({ length: max }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
      </select>
    </label>
  );
  return (
    <form aria-label="Triage the patient" onSubmit={(ev) => void submit(ev)} className="mt-2 space-y-1.5 border-t border-slate-100 pt-2">
      <div className="flex items-end gap-2">
        <div role="radiogroup" aria-label="Triage category" className="flex gap-1">
          {(['RED', 'YELLOW', 'GREEN'] as Triage[]).map((t) => (
            <label key={t} className={`btn h-7 cursor-pointer border ${category === t ? { RED: 'border-red-600 bg-red-600 text-white', YELLOW: 'border-amber-500 bg-amber-400 text-slate-900', GREEN: 'border-emerald-600 bg-emerald-600 text-white' }[t] : 'border-slate-300 bg-white text-slate-600'}`}>
              <input type="radio" name="triage" className="sr-only" checked={category === t} onChange={() => setCategory(t)} />{t}
            </label>
          ))}
        </div>
        {select('e', 4, 'GCS E')}{select('v', 5, 'V')}{select('m', 6, 'M')}
      </div>
      <div className="flex gap-2">
        <input aria-label="Mechanism of injury" className="field" maxLength={200} placeholder="Mechanism of injury (if trauma)" value={mechanism} onChange={(ev) => setMechanism(ev.target.value)} />
        <input aria-label="Key findings" className="field" maxLength={300} placeholder="Key findings (airway, breathing, circulation)" value={reason} onChange={(ev) => setReason(ev.target.value)} />
        <button type="submit" className="btn-primary">Triage</button>
      </div>
      <ProblemList problems={problems} />
    </form>
  );
}

/** Vitals and the resuscitation note, on the casualty encounter (the same records as the Doctor Desk). */
function CareEntries({ encounterId, onError, onDone }: { encounterId: string; onError(e: unknown): void; onDone(t: string): void }) {
  const [vitals, setVitals] = useState({ pulseBpm: '', bpSystolic: '', bpDiastolic: '', respiratoryRate: '', spo2Percent: '', temperatureC: '', bloodGlucoseMgDl: '' });
  const [note, setNote] = useState('');
  const saveVitals = async () => {
    const values = Object.fromEntries(Object.entries(vitals).filter(([, v]) => v.trim() !== '').map(([k, v]) => [k, Number(v)]));
    if (Object.keys(values).length === 0) return;
    try {
      await ward.recordVitals(encounterId, values);
      setVitals({ pulseBpm: '', bpSystolic: '', bpDiastolic: '', respiratoryRate: '', spo2Percent: '', temperatureC: '', bloodGlucoseMgDl: '' });
      onDone('Vitals recorded');
    } catch (e) {
      onError(e);
    }
  };
  const saveNote = async () => {
    try {
      await endpoints.addNote(encounterId, { noteType: 'RESUSCITATION', content: note.trim(), sign: true });
      setNote('');
      onDone('Resuscitation note signed');
    } catch (e) {
      onError(e);
    }
  };
  const field = (key: keyof typeof vitals, text: string) => (
    <label className="text-[11px] text-slate-500">{text}<input className="field w-16 text-right" inputMode="decimal" value={vitals[key]} onChange={(e) => setVitals({ ...vitals, [key]: e.target.value })} /></label>
  );
  return (
    <section aria-label="Vitals and resuscitation" className="space-y-2 rounded border border-slate-200 bg-white p-2">
      <h3 className="section-title">Vitals and resuscitation</h3>
      <div className="flex flex-wrap items-end gap-2">
        {field('pulseBpm', 'Pulse')}{field('bpSystolic', 'BP sys')}{field('bpDiastolic', 'BP dia')}{field('respiratoryRate', 'RR')}
        {field('spo2Percent', 'SpO₂ %')}{field('temperatureC', 'Temp °C')}{field('bloodGlucoseMgDl', 'GRBS')}
        <button type="button" className="btn-secondary" onClick={() => void saveVitals()}>Record vitals</button>
      </div>
      <div className="flex gap-2">
        <textarea aria-label="Resuscitation note" rows={2} maxLength={5000} className="field h-auto py-1" placeholder="Interventions with times: airway, IV access, fluids, drugs, defibrillation, response"
          value={note} onChange={(e) => setNote(e.target.value)} />
        <button type="button" className="btn-secondary self-end" disabled={!note.trim()} onClick={() => void saveNote()}>Sign note</button>
      </div>
    </section>
  );
}

function IdentifyPanel({ visitId, act }: { visitId: string; act: Act }) {
  const [mode, setMode] = useState<'identify' | 'merge' | null>(null);
  const [form, setForm] = useState({ firstName: '', lastName: '', gender: 'M', ageYears: '', mobile: '', city: '', uhid: '' });
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  return (
    <section aria-label="Identify the patient" className="rounded border border-amber-300 bg-amber-50 p-2">
      <div className="flex items-center gap-2">
        <h3 className="section-title">Unidentified patient</h3>
        <button type="button" className="btn-ghost h-6" onClick={() => setMode('identify')}>Record identity…</button>
        <button type="button" className="btn-ghost h-6" onClick={() => setMode('merge')}>Already registered…</button>
      </div>
      {mode === 'identify' && (
        <div className="mt-1 flex flex-wrap items-end gap-2">
          <label className="text-[11px] text-slate-500">First name<input className="field w-32" maxLength={60} value={form.firstName} onChange={(e) => set({ firstName: e.target.value })} /></label>
          <label className="text-[11px] text-slate-500">Last name<input className="field w-32" maxLength={60} value={form.lastName} onChange={(e) => set({ lastName: e.target.value })} /></label>
          <GenderSelect value={form.gender} allowUnknown={false} onChange={(gender) => set({ gender })} />
          <label className="text-[11px] text-slate-500">Age<input className="field w-14" inputMode="numeric" value={form.ageYears} onChange={(e) => set({ ageYears: e.target.value })} /></label>
          <label className="text-[11px] text-slate-500">Mobile<input className="field w-28" maxLength={10} value={form.mobile} onChange={(e) => set({ mobile: e.target.value })} /></label>
          <button type="button" className="btn-primary" disabled={!form.firstName.trim()} onClick={() => void act(() => emergency.identify(visitId, {
            firstName: form.firstName.trim(), lastName: form.lastName.trim() || undefined, gender: form.gender,
            ageYears: form.ageYears ? Number(form.ageYears) : undefined, mobile: form.mobile.trim() || undefined,
          }), 'Identity recorded on the same UHID')}>Save identity</button>
        </div>
      )}
      {mode === 'merge' && (
        <div className="mt-1 flex items-end gap-2">
          <label className="text-[11px] text-slate-500">Their UHID<input className="field w-48 font-mono" value={form.uhid} onChange={(e) => set({ uhid: e.target.value })} /></label>
          <button type="button" className="btn-primary" disabled={!/^SYNC-\d{8}-\d{4}$/i.test(form.uhid.trim())}
            onClick={() => void act(() => emergency.merge(visitId, form.uhid.trim().toUpperCase()), 'Merged into the registered record')}>Merge into that UHID</button>
          <span className="text-[11px] text-slate-600">This emergency record stays where it was written; care continues under their UHID.</span>
        </div>
      )}
    </section>
  );
}

function DispositionPanel({ detail, act, onError }: { detail: VisitDetail; act: Act; onError(e: unknown): void }) {
  const v = detail.summary.visit;
  const [mode, setMode] = useState<'ADMIT' | 'OT' | Disposition | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [beds, setBeds] = useState<AvailableBed[]>([]);
  const [theatres, setTheatres] = useState<Theatre[]>([]);
  const [surgeons, setSurgeons] = useState<OtDoctor[]>([]);
  const [form, setForm] = useState({ departmentCode: '', admittingDoctorId: '', bedCode: '', provisionalDiagnosis: '', note: '',
    theatreCode: 'OT-1', procedure: '', surgeonId: '', anaesthetistId: '', plannedAnaesthesia: 'GA', durationMinutes: '60' });
  const [problems, setProblems] = useState<string[]>([]);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const triaged = Boolean(v.triageCategory);

  useEffect(() => {
    if (mode !== 'ADMIT' && mode !== 'OT') return;
    endpoints.departments().then(setDepartments, onError);
    frontOffice.availableBeds(v.gender === 'U' ? undefined : (v.gender as Gender)).then(setBeds, onError);
    if (mode === 'OT') Promise.all([ot.theatres(), ot.doctors()]).then(([t, d]) => { setTheatres(t); setSurgeons(d); }, onError);
  }, [mode, v.gender, onError]);
  useEffect(() => {
    if (form.departmentCode) frontOffice.doctors(form.departmentCode).then(setDoctors, onError);
  }, [form.departmentCode, onError]);

  const admission = () => ({ departmentCode: form.departmentCode, admittingDoctorId: form.admittingDoctorId, bedCode: form.bedCode || undefined,
    provisionalDiagnosis: form.provisionalDiagnosis.trim() || undefined });
  const go = () => {
    const found: string[] = [];
    if (mode === 'ADMIT' || mode === 'OT') {
      if (!form.departmentCode || !form.admittingDoctorId) found.push('Choose the department and the admitting doctor');
      if (mode === 'ADMIT' && !form.bedCode) found.push('Choose a free bed');
      if (mode === 'OT' && (!form.procedure.trim() || !form.surgeonId)) found.push('Enter the procedure and choose the surgeon');
    } else if (mode && mode !== 'DISCHARGED' && !form.note.trim()) {
      found.push('Record where the patient went or what happened');
    }
    setProblems(found);
    if (found.length > 0 || !mode) return;
    if (mode === 'ADMIT') void act(() => emergency.admit(v.id, admission()), 'Admitted from casualty');
    else if (mode === 'OT') {
      void act(() => emergency.theatre(v.id, { ...admission(), theatreCode: form.theatreCode, procedure: form.procedure.trim(), surgeonId: form.surgeonId,
        anaesthetistId: form.anaesthetistId || undefined, plannedAnaesthesia: form.plannedAnaesthesia, durationMinutes: Number(form.durationMinutes) || 60 }),
      'Admitted and booked into theatre');
    } else void act(() => emergency.dispose(v.id, mode, form.note.trim() || undefined), `Patient ${label(mode)}`);
  };

  return (
    <section aria-label="Disposition" className="space-y-2 rounded border border-slate-200 bg-white p-2">
      <div className="flex flex-wrap items-center gap-1">
        <h3 className="section-title mr-1">Disposition</h3>
        {!triaged && <span className="text-amber-800">Triage the patient first.</span>}
        <button type="button" className="btn-secondary h-6" disabled={!triaged} onClick={() => setMode('ADMIT')}>Admit to a bed</button>
        <button type="button" className="btn-secondary h-6" disabled={!triaged} onClick={() => setMode('OT')}>To theatre</button>
        <select aria-label="Other outcome" className="field h-6 w-36" disabled={!triaged} value={mode && CLOSING.includes(mode as Disposition) ? mode : ''}
          onChange={(e) => setMode((e.target.value || null) as Disposition | null)}>
          <option value="">Other outcome…</option>{CLOSING.map((d) => <option key={d} value={d}>{label(d)}</option>)}
        </select>
      </div>
      {(mode === 'ADMIT' || mode === 'OT') && (
        <div className="grid grid-cols-3 gap-2">
          <label className="text-[11px] text-slate-500">Department
            <select className="field" value={form.departmentCode} onChange={(e) => set({ departmentCode: e.target.value, admittingDoctorId: '' })}>
              <option value="">Choose…</option>{departments.map((d) => <option key={d.code} value={d.code}>{d.name}</option>)}
            </select>
          </label>
          <label className="text-[11px] text-slate-500">Admitting doctor
            <select className="field" value={form.admittingDoctorId} onChange={(e) => set({ admittingDoctorId: e.target.value })}>
              <option value="">Choose…</option>{doctors.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          <label className="text-[11px] text-slate-500">Bed{mode === 'OT' && ' (optional)'}
            <select className="field" value={form.bedCode} onChange={(e) => set({ bedCode: e.target.value })}>
              <option value="">{mode === 'OT' ? 'After surgery' : 'Choose…'}</option>
              {beds.map((b) => <option key={b.bedCode} value={b.bedCode}>{b.bedCode} · {b.wardName}</option>)}
            </select>
          </label>
          <label className="col-span-3 text-[11px] text-slate-500">Provisional diagnosis<input className="field" maxLength={500} value={form.provisionalDiagnosis} onChange={(e) => set({ provisionalDiagnosis: e.target.value })} /></label>
        </div>
      )}
      {mode === 'OT' && (
        <div className="grid grid-cols-3 gap-2">
          <label className="col-span-2 text-[11px] text-slate-500">Procedure<input className="field" maxLength={200} value={form.procedure} onChange={(e) => set({ procedure: e.target.value })} /></label>
          <label className="text-[11px] text-slate-500">Theatre
            <select className="field" value={form.theatreCode} onChange={(e) => set({ theatreCode: e.target.value })}>{theatres.filter((t) => t.active).map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}</select>
          </label>
          <label className="text-[11px] text-slate-500">Surgeon
            <select className="field" value={form.surgeonId} onChange={(e) => set({ surgeonId: e.target.value })}><option value="">Choose…</option>{surgeons.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select>
          </label>
          <label className="text-[11px] text-slate-500">Anaesthesia
            <select className="field" value={form.plannedAnaesthesia} onChange={(e) => set({ plannedAnaesthesia: e.target.value })}>{ANAESTHESIA.map((a) => <option key={a} value={a}>{ANAESTHESIA_LABEL[a]}</option>)}</select>
          </label>
          <label className="text-[11px] text-slate-500">Minutes<input className="field" inputMode="numeric" value={form.durationMinutes} onChange={(e) => set({ durationMinutes: e.target.value })} /></label>
        </div>
      )}
      {mode && mode !== 'ADMIT' && mode !== 'OT' && (
        <label className="block text-[11px] text-slate-500">{mode === 'DISCHARGED' ? 'Advice (optional)' : 'Where to, or what happened'}
          <input className="field" maxLength={500} value={form.note} onChange={(e) => set({ note: e.target.value })} />
        </label>
      )}
      <ProblemList problems={problems} />
      {mode && <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setMode(null)}>Back</button>
        <button type="button" className="btn-primary" onClick={go}>{mode === 'ADMIT' ? 'Admit' : mode === 'OT' ? 'Admit and book theatre' : `Record: ${label(mode)}`}</button></div>}
    </section>
  );
}

// ---------------------------------------------------------------- medico-legal case

const emptyInjury = (): Injury => ({ injuryType: 'ABRASION', bodySite: '', weapon: 'UNKNOWN', nature: 'PENDING' });

function MlcPanel({ visit, isDoctor, onError, onChanged }: {
  visit: VisitDetail['summary']['visit']; isDoctor: boolean; onError(e: unknown): void; onChanged(text: string): void;
}) {
  const [mlc, setMlc] = useState<MlcDetail | null>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (visit.mlcId) emergency.mlc(visit.mlcId).then(setMlc, onError);
    else setMlc(null);
  }, [visit.mlcId, visit.mlcStatus, onError]);

  if (!visit.mlcId) {
    if (!isDoctor) return null;
    return editing ? (
      <MlcForm visitId={visit.id} defaults={{ broughtByName: visit.broughtByName ?? '' }} onSaved={(d) => { setMlc(d); setEditing(false); onChanged(`Medico-legal case ${d.mlc.number} opened`); }} onError={onError} />
    ) : (
      <button type="button" className="btn-secondary" onClick={() => setEditing(true)}>Open medico-legal case (MLC)…</button>
    );
  }
  if (!mlc) return <p className="text-slate-400">Loading the medico-legal case…</p>;
  if (mlc.mlc.status === 'DRAFT' && isDoctor && editing) {
    return <MlcForm visitId={visit.id} existing={mlc} onSaved={(d) => { setMlc(d); setEditing(false); onChanged(`${d.mlc.number} saved`); }} onError={onError} />;
  }
  return (
    <section aria-label="Medico-legal case" className="space-y-1 rounded border border-red-200 bg-white p-2">
      <MlcView detail={mlc} />
      {isDoctor && mlc.mlc.status === 'DRAFT' && (
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={() => setEditing(true)}>Edit draft</button>
          <button type="button" className="btn-primary" onClick={() => void emergency.signMlc(mlc.mlc.id).then((d) => { setMlc(d); onChanged(`${d.mlc.number} signed: it can no longer change`); },
            (e) => { const m = failure(e); if (m) onError(new Error(m)); else onError(e); })}>Sign MLC</button>
        </div>
      )}
      {isDoctor && mlc.mlc.status === 'SIGNED' && <MlcAmendment mlcId={mlc.mlc.id} onSaved={(d) => { setMlc(d); onChanged('Amendment recorded'); }} onError={onError} />}
    </section>
  );
}

export function MlcView({ detail }: { detail: MlcDetail }) {
  const m = detail.mlc;
  return (
    <div className="space-y-1 text-[12px]">
      <h3 className="text-[13px] font-semibold">Medico-legal case <span className="font-mono">{m.number}</span>{' '}
        {m.status === 'SIGNED' ? <Badge tone="emerald">Signed {when(m.signedAt)}</Badge> : <Badge tone="amber">Draft</Badge>}</h3>
      <p>{label(m.caseType)}{m.incidentAt && ` · ${when(m.incidentAt)}`}{m.incidentPlace && ` · ${m.incidentPlace}`}</p>
      <p className="text-slate-600">Brought by {m.broughtByName}{m.broughtByRelation && ` (${m.broughtByRelation})`}{m.broughtByAddress && `, ${m.broughtByAddress}`}</p>
      <p className="text-slate-600">Police: {m.policeStation}{m.policeInformedAt ? ` · informed ${when(m.policeInformedAt)}${m.policeInformedTo ? ` to ${m.policeInformedTo}` : ''}` : ' · not yet informed'}
        {m.gdEntryNumber && ` · GD ${m.gdEntryNumber}`}{m.firNumber && ` · FIR ${m.firNumber}`}</p>
      {m.identificationMarks && <p className="text-slate-600">Identification marks: {m.identificationMarks}</p>}
      {m.history && <p><b>History:</b> {m.history}</p>}
      {detail.injuries.length > 0 && (
        <table className="w-full border-collapse text-[11px]" aria-label="Injuries">
          <thead><tr className="border-b border-slate-200"><th className="th">#</th><th className="th">Injury</th><th className="th">Site</th><th className="th">Size</th><th className="th">Weapon</th><th className="th">Nature</th></tr></thead>
          <tbody className="divide-y divide-slate-100">{detail.injuries.map((i) => (
            <tr key={i.injuryNo}><td className="td">{i.injuryNo}</td><td className="td">{label(i.injuryType)}</td><td className="td">{i.bodySite}</td><td className="td">{i.size}</td><td className="td">{label(i.weapon)}</td><td className="td">{label(i.nature)}</td></tr>
          ))}</tbody>
        </table>
      )}
      {m.examination && <p><b>Examination:</b> {m.examination}</p>}
      {m.opinion && <p><b>Opinion:</b> {m.opinion}</p>}
      <p className="text-slate-500">Examined by {m.examiningDoctor}, {when(m.examinedAt)}</p>
      {detail.amendments.length > 0 && (
        <ul className="border-t border-slate-100 pt-1">{detail.amendments.map((a) => (
          <li key={a.id}><b>Amendment:</b> {a.content} <span className="text-slate-500">({a.reason}; {a.author}, {when(a.recordedAt)})</span></li>
        ))}</ul>
      )}
    </div>
  );
}

const toLocal = (iso?: string) => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).slice(0, 16).replace(' ', 'T') : '');

function MlcForm({ visitId, existing, defaults, onSaved, onError }: {
  visitId: string; existing?: MlcDetail; defaults?: Partial<MlcFields>; onSaved(d: MlcDetail): void; onError(e: unknown): void;
}) {
  const m = existing?.mlc;
  const [form, setForm] = useState({
    caseType: (m?.caseType ?? 'ROAD_ACCIDENT') as CaseType, incidentAt: toLocal(m?.incidentAt), incidentPlace: m?.incidentPlace ?? '',
    broughtByName: m?.broughtByName ?? defaults?.broughtByName ?? '', broughtByRelation: m?.broughtByRelation ?? '', broughtByAddress: m?.broughtByAddress ?? '',
    policeStation: m?.policeStation ?? '', policeInformedAt: toLocal(m?.policeInformedAt), policeInformedTo: m?.policeInformedTo ?? '',
    gdEntryNumber: m?.gdEntryNumber ?? '', firNumber: m?.firNumber ?? '', identificationMarks: m?.identificationMarks ?? '',
    history: m?.history ?? '', examination: m?.examination ?? '', opinion: m?.opinion ?? '',
  });
  const [injuries, setInjuries] = useState<Injury[]>(existing?.injuries.map(({ injuryNo: _, ...i }) => i) ?? [emptyInjury()]);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const setInjury = (n: number, patch: Partial<Injury>) => setInjuries(injuries.map((i, j) => (j === n ? { ...i, ...patch } : i)));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: string[] = [];
    if (!form.broughtByName.trim()) found.push('Who brought the patient (name)');
    if (!form.policeStation.trim()) found.push('The police station with jurisdiction');
    const listed = injuries.filter((i) => i.bodySite.trim());
    setProblems(found);
    if (found.length > 0) return;
    const clean = (s: string) => s.trim() || undefined;
    const fields: MlcFields = {
      caseType: form.caseType, incidentAt: form.incidentAt ? istInstant(form.incidentAt) : undefined, incidentPlace: clean(form.incidentPlace),
      broughtByName: form.broughtByName.trim(), broughtByRelation: clean(form.broughtByRelation), broughtByAddress: clean(form.broughtByAddress),
      policeStation: form.policeStation.trim(), policeInformedAt: form.policeInformedAt ? istInstant(form.policeInformedAt) : undefined,
      policeInformedTo: clean(form.policeInformedTo), gdEntryNumber: clean(form.gdEntryNumber), firNumber: clean(form.firNumber),
      identificationMarks: clean(form.identificationMarks), history: clean(form.history), examination: clean(form.examination), opinion: clean(form.opinion),
    };
    setBusy(true);
    try {
      onSaved(m ? await emergency.updateMlc(m.id, fields, listed) : await emergency.openMlc(visitId, fields, listed));
    } catch (error) {
      const message = failure(error);
      if (message) setProblems([message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  const input = (key: keyof typeof form, text: string, max: number, extra = '') => (
    <label className={`text-[11px] text-slate-500 ${extra}`}>{text}<input className="field" maxLength={max} value={form[key]} onChange={(e) => set({ [key]: e.target.value } as Partial<typeof form>)} /></label>
  );
  return (
    <form aria-label="Medico-legal case" onSubmit={(e) => void submit(e)} className="space-y-1.5 rounded border border-red-200 bg-white p-2 text-[12px]">
      <h3 className="section-title">{m ? `Medico-legal case ${m.number} (draft)` : 'Open a medico-legal case'}</h3>
      <div className="grid grid-cols-3 gap-2">
        <label className="text-[11px] text-slate-500">Case type
          <select className="field" value={form.caseType} onChange={(e) => set({ caseType: e.target.value as CaseType })}>{CASE_TYPES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select>
        </label>
        <label className="text-[11px] text-slate-500">Incident at<input type="datetime-local" className="field" value={form.incidentAt} onChange={(e) => set({ incidentAt: e.target.value })} /></label>
        {input('incidentPlace', 'Place', 200)}
        {input('broughtByName', 'Brought by (name)', 150)}{input('broughtByRelation', 'Relation', 40)}{input('broughtByAddress', 'Their address', 250)}
        {input('policeStation', 'Police station', 150)}
        <label className="text-[11px] text-slate-500">Police informed at<input type="datetime-local" className="field" value={form.policeInformedAt} onChange={(e) => set({ policeInformedAt: e.target.value })} /></label>
        {input('policeInformedTo', 'Informed to (name, buckle no.)', 150)}
        {input('gdEntryNumber', 'GD entry no.', 40)}{input('firNumber', 'FIR no.', 40)}{input('identificationMarks', 'Identification marks', 300)}
      </div>
      <label className="block text-[11px] text-slate-500">History (as given)<textarea rows={2} className="field h-auto py-1" maxLength={2000} value={form.history} onChange={(e) => set({ history: e.target.value })} /></label>
      <fieldset className="space-y-1">
        <legend className="text-[11px] text-slate-500">Injuries</legend>
        {injuries.map((i, n) => (
          <div key={n} className="grid grid-cols-[7rem_minmax(0,1fr)_7rem_7rem_7rem_2rem] gap-1" role="group" aria-label={`Injury ${n + 1}`}>
            <select aria-label={`Injury ${n + 1} type`} className="field h-6" value={i.injuryType} onChange={(e) => setInjury(n, { injuryType: e.target.value as InjuryType })}>{INJURY_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}</select>
            <input aria-label={`Injury ${n + 1} site`} className="field h-6" maxLength={150} placeholder="Site" value={i.bodySite} onChange={(e) => setInjury(n, { bodySite: e.target.value })} />
            <input aria-label={`Injury ${n + 1} size`} className="field h-6" maxLength={60} placeholder="Size" value={i.size ?? ''} onChange={(e) => setInjury(n, { size: e.target.value })} />
            <select aria-label={`Injury ${n + 1} weapon`} className="field h-6" value={i.weapon} onChange={(e) => setInjury(n, { weapon: e.target.value as Weapon })}>{WEAPONS.map((w) => <option key={w} value={w}>{label(w)}</option>)}</select>
            <select aria-label={`Injury ${n + 1} nature`} className="field h-6" value={i.nature} onChange={(e) => setInjury(n, { nature: e.target.value as InjuryNature })}>{NATURES.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select>
            <button type="button" className="btn-ghost h-6" aria-label={`Remove injury ${n + 1}`} onClick={() => setInjuries(injuries.filter((_, j) => j !== n))}>×</button>
          </div>
        ))}
        <button type="button" className="btn-ghost h-6" onClick={() => setInjuries([...injuries, emptyInjury()])}>Add injury</button>
      </fieldset>
      <label className="block text-[11px] text-slate-500">Examination findings<textarea rows={2} className="field h-auto py-1" maxLength={4000} value={form.examination} onChange={(e) => set({ examination: e.target.value })} /></label>
      <label className="block text-[11px] text-slate-500">Opinion<textarea rows={2} className="field h-auto py-1" maxLength={1000} value={form.opinion} onChange={(e) => set({ opinion: e.target.value })} /></label>
      <ProblemList problems={problems} />
      <div className="flex items-center gap-2">
        <span className="text-[11px] text-slate-500">Signing needs the police informed, the examination and the opinion. A signed case is never edited: corrections are amendments.</span>
        <button type="submit" className="btn-primary ml-auto" disabled={busy}>{m ? 'Save draft' : 'Open MLC'}</button>
      </div>
    </form>
  );
}

function MlcAmendment({ mlcId, onSaved, onError }: { mlcId: string; onSaved(d: MlcDetail): void; onError(e: unknown): void }) {
  const [reason, setReason] = useState('');
  const [content, setContent] = useState('');
  return (
    <div className="flex gap-1 border-t border-slate-100 pt-1">
      <input aria-label="Reason for the amendment" className="field w-48" maxLength={300} placeholder="Reason (e.g. CT reported)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <input aria-label="Amendment" className="field" maxLength={4000} placeholder="What is added or corrected" value={content} onChange={(e) => setContent(e.target.value)} />
      <button type="button" className="btn-secondary" disabled={!reason.trim() || !content.trim()}
        onClick={() => void emergency.amendMlc(mlcId, reason.trim(), content.trim()).then((d) => { onSaved(d); setReason(''); setContent(''); }, onError)}>Amend</button>
    </div>
  );
}

// ---------------------------------------------------------------- registers

function DayRegister({ onError }: { onError(e: unknown): void }) {
  const [day, setDay] = useState(todayIst());
  const [rows, setRows] = useState<VisitView[] | null>(null);
  useEffect(() => {
    setRows(null);
    emergency.register(day).then(setRows, onError);
  }, [day, onError]);
  return (
    <section aria-label="Day register" className="min-h-0 flex-1 overflow-y-auto bg-white">
      <div className="flex items-center gap-2 border-b border-slate-200 px-2 py-1">
        <h2 className="section-title">Casualty register</h2>
        <input type="date" aria-label="Day" className="field h-6 w-36" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
        {rows && <span className="text-[12px] text-slate-500">{rows.length} attendance(s)</span>}
      </div>
      <VisitTable rows={rows} showDisposition />
    </section>
  );
}

function MlcRegister({ onError }: { onError(e: unknown): void }) {
  const [period, setPeriod] = useState(() => {
    const to = todayIst();
    const from = new Date(`${to}T12:00:00+05:30`);
    from.setUTCDate(from.getUTCDate() - 30);
    return { from: from.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }), to };
  });
  const [rows, setRows] = useState<MlcEntry[] | null>(null);
  const [open, setOpen] = useState<MlcDetail | null>(null);
  useEffect(() => {
    setRows(null);
    emergency.mlcRegister(period.from, period.to).then(setRows, onError);
  }, [period, onError]);
  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,30rem)]">
      <section aria-label="MLC register" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white">
        <div className="flex items-center gap-2 border-b border-slate-200 px-2 py-1 text-[12px]">
          <h2 className="section-title">Medico-legal case register</h2>
          <input type="date" aria-label="From" className="field h-6 w-36" value={period.from} onChange={(e) => e.target.value && setPeriod({ ...period, from: e.target.value })} />
          <input type="date" aria-label="To" className="field h-6 w-36" value={period.to} onChange={(e) => e.target.value && setPeriod({ ...period, to: e.target.value })} />
        </div>
        <table className="w-full border-collapse text-[12px]" aria-label="Medico-legal cases">
          <thead><tr className="border-b border-slate-200"><th className="th">MLC no.</th><th className="th">Patient</th><th className="th">Case</th><th className="th">Police</th><th className="th">Doctor</th><th className="th">Status</th></tr></thead>
          <tbody className="divide-y divide-slate-100">
            {rows === null && <tr><td colSpan={6} className="td py-2 text-slate-400">Loading…</td></tr>}
            {rows?.length === 0 && <tr><td colSpan={6} className="td py-2 text-slate-400">No medico-legal cases in this period.</td></tr>}
            {rows?.map((r) => (
              <tr key={r.id} aria-label={r.number} className="cursor-pointer hover:bg-slate-50" onClick={() => void emergency.mlc(r.id).then(setOpen, onError)}>
                <td className="td font-mono">{r.number}<div className="text-[11px] text-slate-500">{when(r.createdAt)} · {r.erNumber}</div></td>
                <td className="td">{r.patientName}<div className="font-mono text-[11px] text-slate-500">{r.uhid}</div></td>
                <td className="td">{label(r.caseType)}</td>
                <td className="td">{r.policeStation}<div className="text-[11px] text-slate-500">{[r.gdEntryNumber && `GD ${r.gdEntryNumber}`, r.firNumber && `FIR ${r.firNumber}`].filter(Boolean).join(' · ')}</div></td>
                <td className="td">{r.examiningDoctor}</td>
                <td className="td"><Badge tone={r.status === 'SIGNED' ? 'emerald' : 'amber'}>{label(r.status)}</Badge>{r.amendments > 0 && <div className="text-[11px] text-slate-500">{r.amendments} amendment(s)</div>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section aria-label="Medico-legal case" className="min-h-0 overflow-y-auto bg-slate-50 p-3">
        {open ? <MlcView detail={open} /> : <p className="m-6 text-center text-slate-400">Choose a case. Opening one is recorded in the audit trail.</p>}
      </section>
    </div>
  );
}
