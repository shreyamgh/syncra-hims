import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type IntakeVitals, OUTCOME_LABEL, type PatientOption, SEVERITY_TONE, STATUS_LABEL, type ScreeningHint, type Severity,
  type TeleConfig, type TeleDetail, type TeleView, downloadDocument, intakeProblems, redFlagsAnswered, teleconsult,
} from '../../api/teleconsult';
import type { Session } from '../../auth/session';
import type { DeskId } from '../../emr/diagnostics';
import { DeskHeader, type Notice } from '../DeskHeader';
import { Badge, when } from '../ui';
import { hospitalToday } from '../VaccinationsPanel';
import { VideoCall } from './VideoCall';

const REFRESH_MS = 10_000;
const CENTRE_KEY = 'syncra.teleconsult.centre';
const SEVERITIES: Severity[] = ['ROUTINE', 'URGENT', 'EMERGENCY'];
const INTAKE_ROLES = ['HEALTH_WORKER', 'RECEPTIONIST', 'NURSE'];

function storedCentre(): string {
  try {
    return localStorage.getItem(CENTRE_KEY) ?? '';
  } catch {
    return '';
  }
}

interface Intake {
  departmentCode: string;
  chiefComplaint: string;
  symptomDays: string;
  severity: Severity | '';
  source: 'PATIENT' | 'HEALTH_WORKER';
  centreName: string;
  contactMobile: string;
  answers: Record<string, boolean | undefined>;
  vitals: Record<keyof IntakeVitals, string>;
}

const emptyVitals = (): Intake['vitals'] => ({
  temperatureC: '', pulseBpm: '', respiratoryRate: '', bpSystolic: '', bpDiastolic: '', spo2Percent: '', weightKg: '',
});

/**
 * m-Consultation intake, for a health worker at an outreach centre or the hospital's tele-desk: find the
 * patient by mobile or UHID (or register them provisionally), answer the screening, set the severity and
 * send the request to the doctors' queue. Below, the day's requests: join the video when the doctor
 * calls, and download the signed prescription PDF for the patient.
 */
export function TeleconsultDesk({ session, onDeskChange }: { session: Session; onDeskChange?(desk: DeskId): void }) {
  const healthWorker = session.roles.includes('HEALTH_WORKER');
  const canIntake = INTAKE_ROLES.some((r) => session.roles.includes(r));
  const [config, setConfig] = useState<TeleConfig | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [patient, setPatient] = useState<PatientOption | null>(null);
  const [patientMobile, setPatientMobile] = useState<string>('');
  const [requests, setRequests] = useState<TeleView[]>([]);
  const [selected, setSelected] = useState<TeleDetail | null>(null);

  const report = useCallback((e: unknown) => setNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Something went wrong' }), []);
  const done = useCallback((text: string) => setNotice({ kind: 'ok', text }), []);

  useEffect(() => {
    teleconsult.config().then(setConfig, report);
  }, [report]);

  const refresh = useCallback(async () => {
    try {
      const list = await teleconsult.requests(hospitalToday());
      setRequests(list);
      setSelected((current) => {
        if (!current) return current;
        const fresh = list.find((r) => r.request.id === current.summary.request.id);
        return fresh ? { ...current, summary: fresh } : current;
      });
    } catch (e) {
      report(e);
    }
  }, [report]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => document.visibilityState === 'visible' && void refresh(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const open = async (id: string) => {
    try {
      setSelected(await teleconsult.detail(id));
    } catch (e) {
      report(e);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <DeskHeader session={session} desk="teleconsult" onDeskChange={onDeskChange} notice={notice} />
      <div className={`grid min-h-0 flex-1 ${canIntake ? 'grid-cols-[30rem_1fr]' : 'grid-cols-1'}`}>
        {canIntake && (
          <aside aria-label="New m-Consultation" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white">
            <PatientFinder selected={patient} onSelect={(p, mobile) => { setPatient(p); setPatientMobile(mobile ?? ''); }}
              onError={report} onDone={done} />
            {patient && config && (
              <IntakeForm key={patient.id} patient={patient} patientMobile={patientMobile} config={config} healthWorker={healthWorker}
                onError={report} onSent={async (detail) => {
                  done(`${detail.summary.request.number} sent: it waits in the doctors' queue.`);
                  setPatient(null);
                  setSelected(detail);
                  await refresh();
                }} />
            )}
          </aside>
        )}
        <main className="flex min-h-0 flex-col bg-white">
          <RequestsTable requests={requests} selectedId={selected?.summary.request.id ?? null} onOpen={(id) => void open(id)}
            healthWorker={healthWorker} />
          {selected && config && (
            <RequestDetail key={selected.summary.request.id} detail={selected} config={config} canAct={canIntake}
              onError={report} onDone={done} onChanged={(d) => { setSelected(d); void refresh(); }} />
          )}
        </main>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 1. the patient

function PatientFinder({ selected, onSelect, onError, onDone }: {
  selected: PatientOption | null;
  onSelect(patient: PatientOption | null, mobile?: string): void;
  onError(e: unknown): void;
  onDone(text: string): void;
}) {
  const [key, setKey] = useState('');
  const [found, setFound] = useState<PatientOption[] | null>(null);
  const [registering, setRegistering] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ firstName: '', lastName: '', gender: '' as '' | 'M' | 'F' | 'O', ageYears: '',
    mobile: '', village: '', district: '', state: '' });
  const isMobile = /^[6-9][0-9]{9}$/.test(key.trim());

  const search = async (event: FormEvent) => {
    event.preventDefault();
    const value = key.trim();
    if (!value) return;
    setBusy(true);
    try {
      const list = isMobile ? await teleconsult.findByMobile(value) : await teleconsult.findByUhid(value);
      setFound(list);
      if (list.length === 0 && isMobile) setDraft((d) => ({ ...d, mobile: value }));
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const register = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft.firstName.trim() || !draft.gender || !draft.ageYears || !/^[6-9][0-9]{9}$/.test(draft.mobile)) {
      onError(new Error('Enter the name, gender, age and a 10-digit mobile'));
      return;
    }
    setBusy(true);
    try {
      const created = await teleconsult.register({
        firstName: draft.firstName.trim(), lastName: draft.lastName.trim() || undefined, gender: draft.gender,
        ageYears: Number(draft.ageYears), mobile: draft.mobile, village: draft.village.trim() || undefined,
        district: draft.district.trim() || undefined, state: draft.state.trim() || undefined,
      });
      onDone(`Registered provisionally as ${created.uhid}`);
      setRegistering(false);
      onSelect(created, draft.mobile);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  if (selected) {
    return (
      <section aria-label="Patient" className="flex items-center gap-2 border-b border-slate-200 p-2">
        <div>
          <div className="font-semibold">{selected.name} {selected.provisional && <Badge tone="amber" title="Registered with minimal details; the front office completes the record">provisional</Badge>}</div>
          <div className="text-[11px] text-slate-500">{selected.uhid} · {selected.ageYears ?? '?'}{selected.gender}</div>
        </div>
        <button type="button" className="btn-ghost ml-auto h-6" onClick={() => onSelect(null)}>Change</button>
      </section>
    );
  }

  return (
    <section aria-label="Find the patient" className="space-y-2 border-b border-slate-200 p-2">
      <h2 className="section-title">1. Patient</h2>
      <form onSubmit={(e) => void search(e)} className="flex gap-2">
        <input aria-label="Mobile or UHID" className="field flex-1" placeholder="Mobile number or UHID" value={key}
          onChange={(e) => { setKey(e.target.value); setFound(null); }} />
        <button type="submit" className="btn-secondary" disabled={busy || !key.trim()}>Find</button>
      </form>
      {found && found.length === 0 && <p className="text-[12px] text-slate-500">No patient with this {isMobile ? 'mobile' : 'UHID'}.</p>}
      {found && found.length > 0 && (
        <ul aria-label="Patients found" className="divide-y divide-slate-100 rounded border border-slate-200">
          {found.map((p) => (
            <li key={p.id} className="flex items-center gap-2 px-2 py-1 text-[12px]">
              <span className="font-medium">{p.name}</span>
              <span className="text-slate-500">{p.ageYears ?? '?'}{p.gender} · {p.uhid}</span>
              {p.provisional && <Badge tone="amber">provisional</Badge>}
              <button type="button" className="btn-secondary ml-auto h-6" onClick={() => onSelect(p, isMobile ? key.trim() : undefined)}>Select</button>
            </li>
          ))}
        </ul>
      )}
      {!registering ? (
        <button type="button" className="btn-ghost h-6" onClick={() => setRegistering(true)}>New patient: register provisionally…</button>
      ) : (
        <form aria-label="Provisional registration" onSubmit={(e) => void register(e)} className="grid grid-cols-6 gap-1 rounded border border-slate-200 p-2">
          <input aria-label="First name" className="field col-span-3" placeholder="First name" value={draft.firstName} onChange={(e) => setDraft({ ...draft, firstName: e.target.value })} />
          <input aria-label="Last name" className="field col-span-3" placeholder="Last name" value={draft.lastName} onChange={(e) => setDraft({ ...draft, lastName: e.target.value })} />
          <select aria-label="Gender" className="field col-span-2" value={draft.gender} onChange={(e) => setDraft({ ...draft, gender: e.target.value as 'M' | 'F' | 'O' })}>
            <option value="">Gender</option><option value="F">Female</option><option value="M">Male</option><option value="O">Other</option>
          </select>
          <input aria-label="Age in years" className="field col-span-1" inputMode="numeric" placeholder="Age" value={draft.ageYears} onChange={(e) => setDraft({ ...draft, ageYears: e.target.value.replace(/\D/g, '') })} />
          <input aria-label="Mobile" className="field col-span-3" inputMode="numeric" placeholder="Mobile" value={draft.mobile} onChange={(e) => setDraft({ ...draft, mobile: e.target.value.replace(/\D/g, '').slice(0, 10) })} />
          <input aria-label="Village or town" className="field col-span-2" placeholder="Village / town" value={draft.village} onChange={(e) => setDraft({ ...draft, village: e.target.value })} />
          <input aria-label="District" className="field col-span-2" placeholder="District" value={draft.district} onChange={(e) => setDraft({ ...draft, district: e.target.value })} />
          <input aria-label="State" className="field col-span-2" placeholder="State" value={draft.state} onChange={(e) => setDraft({ ...draft, state: e.target.value })} />
          <p className="col-span-6 text-[11px] text-slate-500">Minimal details only: the front office completes the record at the first hospital visit.</p>
          <div className="col-span-6 flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={() => setRegistering(false)}>Cancel</button>
            <button type="submit" className="btn-primary" disabled={busy}>Register</button>
          </div>
        </form>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- 2. the request

function IntakeForm({ patient, patientMobile, config, healthWorker, onError, onSent }: {
  patient: PatientOption;
  patientMobile: string;
  config: TeleConfig;
  healthWorker: boolean;
  onError(e: unknown): void;
  onSent(detail: TeleDetail): Promise<void>;
}) {
  const [form, setForm] = useState<Intake>(() => ({
    departmentCode: '', chiefComplaint: '', symptomDays: '', severity: '', source: healthWorker ? 'HEALTH_WORKER' : 'PATIENT',
    centreName: healthWorker ? storedCentre() : '', contactMobile: patientMobile, answers: {}, vitals: emptyVitals(),
  }));
  const [hint, setHint] = useState<ScreeningHint | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const flagged = useMemo(() => redFlagsAnswered(config.screening, form.answers), [config.screening, form.answers]);
  const hintTimer = useRef<number | undefined>(undefined);

  // The AI service reads the complaint for red flags (advice only: the screening answers decide).
  useEffect(() => {
    window.clearTimeout(hintTimer.current);
    const text = form.chiefComplaint.trim();
    if (text.length < 8) {
      setHint(null);
      return undefined;
    }
    hintTimer.current = window.setTimeout(() => {
      teleconsult.screen(text).then(setHint, () => setHint(null));
    }, 600);
    return () => window.clearTimeout(hintTimer.current);
  }, [form.chiefComplaint]);

  const unticked = (hint?.red_flags ?? []).filter((f) => form.answers[f.code] !== true);
  const needsCentre = form.source === 'HEALTH_WORKER';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found = intakeProblems({ ...form, needsCentre }, config.screening, form.answers);
    setProblems(found);
    if (found.length > 0) return;
    const vitals: IntakeVitals = {};
    for (const [k, v] of Object.entries(form.vitals) as [keyof IntakeVitals, string][]) {
      if (v.trim() !== '') vitals[k] = Number(v);
    }
    setBusy(true);
    try {
      if (healthWorker) {
        try {
          localStorage.setItem(CENTRE_KEY, form.centreName.trim());
        } catch {
          // remembered for convenience only
        }
      }
      const detail = await teleconsult.raise({
        patientId: patient.id, departmentCode: form.departmentCode, source: form.source,
        centreName: needsCentre ? form.centreName.trim() : undefined, contactMobile: form.contactMobile.trim() || undefined,
        chiefComplaint: form.chiefComplaint.trim(), symptomDays: form.symptomDays ? Number(form.symptomDays) : undefined,
        severity: form.severity as Severity, answers: form.answers as Record<string, boolean>,
        vitals: Object.keys(vitals).length > 0 ? vitals : undefined,
      });
      await onSent(detail);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  const vital = (key: keyof IntakeVitals, labelText: string, width = 'w-16') => (
    <label className="text-[11px] text-slate-500">{labelText}
      <input aria-label={labelText} className={`field ${width}`} inputMode="decimal" value={form.vitals[key]}
        onChange={(e) => setForm({ ...form, vitals: { ...form.vitals, [key]: e.target.value.replace(/[^0-9.]/g, '') } })} />
    </label>
  );

  return (
    <form aria-label="m-Consultation request" onSubmit={(e) => void submit(e)} className="space-y-2 p-2">
      <h2 className="section-title">2. Request</h2>
      <div className="flex gap-2">
        <label className="flex-1 text-[11px] text-slate-500">Department
          <select aria-label="Department" className="field w-full" value={form.departmentCode} onChange={(e) => setForm({ ...form, departmentCode: e.target.value })}>
            <option value="">Choose…</option>
            {config.departments.map((d) => <option key={d.code} value={d.code}>{d.name}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">For (days)
          <input aria-label="Symptom days" className="field w-16" inputMode="numeric" value={form.symptomDays}
            onChange={(e) => setForm({ ...form, symptomDays: e.target.value.replace(/\D/g, '').slice(0, 4) })} />
        </label>
      </div>
      <label className="block text-[11px] text-slate-500">Main complaint
        <textarea aria-label="Main complaint" className="field h-16 w-full" maxLength={500} value={form.chiefComplaint}
          onChange={(e) => setForm({ ...form, chiefComplaint: e.target.value })} />
      </label>
      {unticked.length > 0 && (
        <p role="note" className="rounded bg-amber-50 px-2 py-1 text-[12px] text-amber-900">
          The complaint mentions {unticked.map((f) => `${f.label.toLowerCase()} ("${f.phrase}")`).join(', ')}: check the matching screening question.
        </p>
      )}

      <table aria-label="Screening" className="w-full border-collapse text-[12px]">
        <thead><tr><th className="th">Screening question</th><th className="th w-12 text-center">Yes</th><th className="th w-12 text-center">No</th></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {config.screening.map((q) => (
            <tr key={q.code} className={form.answers[q.code] && q.redFlag ? 'bg-red-50' : ''}>
              <td className="td">{q.question} {q.redFlag && <Badge tone="red" title="A yes makes the request urgent or an emergency">red flag</Badge>}</td>
              {[true, false].map((value) => (
                <td key={String(value)} className="td text-center">
                  <input type="radio" name={`q-${q.code}`} aria-label={`${q.question} ${value ? 'Yes' : 'No'}`}
                    checked={form.answers[q.code] === value} onChange={() => setForm({ ...form, answers: { ...form.answers, [q.code]: value } })} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>

      <fieldset className="flex items-center gap-3 text-[12px]">
        <legend className="mb-1 text-[11px] text-slate-500">Severity</legend>
        {SEVERITIES.map((s) => (
          <label key={s} className={`flex items-center gap-1 ${s === 'ROUTINE' && flagged.length > 0 ? 'text-slate-400' : ''}`}>
            <input type="radio" name="severity" value={s} checked={form.severity === s} disabled={s === 'ROUTINE' && flagged.length > 0}
              onChange={() => setForm({ ...form, severity: s })} />
            <Badge tone={SEVERITY_TONE[s]}>{s.toLowerCase()}</Badge>
          </label>
        ))}
        {hint && hint.suggested_severity !== 'ROUTINE' && <span className="text-[11px] text-slate-500">suggested: {hint.suggested_severity.toLowerCase()}</span>}
      </fieldset>

      <div className="flex flex-wrap items-end gap-2">
        {!healthWorker && (
          <label className="text-[11px] text-slate-500">Raised by
            <select aria-label="Raised by" className="field" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value as Intake['source'] })}>
              <option value="PATIENT">The patient (phoned in)</option>
              <option value="HEALTH_WORKER">A health worker</option>
            </select>
          </label>
        )}
        {needsCentre && (
          <label className="flex-1 text-[11px] text-slate-500">Centre
            <input aria-label="Centre" className="field w-full" placeholder="HWC / PHC / sub-centre" value={form.centreName}
              onChange={(e) => setForm({ ...form, centreName: e.target.value })} />
          </label>
        )}
        <label className="text-[11px] text-slate-500">Call-back mobile
          <input aria-label="Call-back mobile" className="field w-28" inputMode="numeric" value={form.contactMobile}
            onChange={(e) => setForm({ ...form, contactMobile: e.target.value.replace(/\D/g, '').slice(0, 10) })} />
        </label>
      </div>

      <fieldset className="flex flex-wrap items-end gap-1">
        <legend className="mb-1 text-[11px] text-slate-500">Vitals (optional)</legend>
        {vital('temperatureC', 'Temp °C')}
        {vital('pulseBpm', 'Pulse')}
        {vital('bpSystolic', 'BP sys', 'w-14')}
        {vital('bpDiastolic', 'BP dia', 'w-14')}
        {vital('spo2Percent', 'SpO₂ %', 'w-14')}
        {vital('respiratoryRate', 'Resp. rate', 'w-14')}
        {vital('weightKg', 'Weight kg')}
      </fieldset>

      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <div className="flex justify-end">
        <button type="submit" className="btn-primary" disabled={busy}>Send to the doctors' queue</button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- the day's requests

function RequestsTable({ requests, selectedId, onOpen, healthWorker }: {
  requests: TeleView[];
  selectedId: string | null;
  onOpen(id: string): void;
  healthWorker: boolean;
}) {
  return (
    <section aria-label="Today's m-Consultations" className="min-h-0 flex-1 overflow-y-auto">
      <h2 className="sticky top-0 border-b border-slate-200 bg-white px-2 py-1 text-[13px] font-semibold">
        {healthWorker ? 'Your requests today' : 'm-Consultations today'}
      </h2>
      <table className="w-full border-collapse">
        <thead className="sticky top-7 bg-slate-50">
          <tr>
            <th className="th">Request</th><th className="th">Patient</th><th className="th">Severity</th><th className="th">Status</th>
            <th className="th">Doctor</th><th className="th text-right">Wait</th><th className="th">Outcome</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {requests.map(({ request: r, ageYears, waitingMinutes, documents }) => (
            <tr key={r.id} aria-selected={r.id === selectedId} onClick={() => onOpen(r.id)}
              className={`cursor-pointer ${r.id === selectedId ? 'bg-indigo-50' : 'hover:bg-slate-50'}`}>
              <td className="td font-mono text-[11px]">{r.number}</td>
              <td className="td"><span className="font-medium">{r.patientName}</span> <span className="text-[11px] text-slate-500">{ageYears ?? '?'}{r.gender} · {r.uhid}</span></td>
              <td className="td"><Badge tone={SEVERITY_TONE[r.severity]}>{r.severity.toLowerCase()}</Badge>{r.redFlags > 0 && <span className="ml-1 text-[11px] text-red-700">{r.redFlags} red flag{r.redFlags > 1 ? 's' : ''}</span>}</td>
              <td className="td">{r.status === 'IN_CALL' ? <Badge tone="emerald">in consultation</Badge> : STATUS_LABEL[r.status]}</td>
              <td className="td">{r.doctorName ?? ''}</td>
              <td className="td text-right tabular-nums text-[11px] text-slate-500">{waitingMinutes}m</td>
              <td className="td text-[12px]">{r.outcome ? OUTCOME_LABEL[r.outcome] : ''}{documents.length > 0 && <Badge tone="indigo">Rx PDF</Badge>}</td>
            </tr>
          ))}
          {requests.length === 0 && <tr><td colSpan={7} className="p-4 text-center text-slate-400">No m-Consultation requests today.</td></tr>}
        </tbody>
      </table>
    </section>
  );
}

function RequestDetail({ detail, config, canAct, onError, onDone, onChanged }: {
  detail: TeleDetail;
  config: TeleConfig;
  canAct: boolean;
  onError(e: unknown): void;
  onDone(text: string): void;
  onChanged(detail: TeleDetail): void;
}) {
  const { request: r, videoLink, documents } = detail.summary;
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const yes = detail.answers.filter((a) => a.answer);

  const cancel = async (event: FormEvent) => {
    event.preventDefault();
    if (!reason.trim()) return;
    try {
      onChanged(await teleconsult.cancel(r.id, reason.trim()));
      onDone(`${r.number} cancelled`);
      setCancelling(false);
    } catch (e) {
      onError(e);
    }
  };

  return (
    <section aria-label={`Request ${r.number}`} className="grid shrink-0 grid-cols-[1fr_24rem] gap-3 border-t border-slate-200 bg-slate-50 p-2 text-[12px]">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <h3 className="text-[13px] font-semibold">{r.number} · {r.patientName}</h3>
          <Badge tone={SEVERITY_TONE[r.severity]}>{r.severity.toLowerCase()}</Badge>
          <span className="text-slate-500">{STATUS_LABEL[r.status]}{r.doctorName ? ` with ${r.doctorName}` : ''}</span>
        </div>
        <p><b>Complaint:</b> {r.chiefComplaint}{r.symptomDays != null ? ` (${r.symptomDays} days)` : ''}</p>
        <p><b>Screening:</b> {yes.length === 0 ? 'nothing reported' : yes.map((a) => a.question.replace(/\?$/, '')).join('; ')}</p>
        <p className="text-slate-500">{r.departmentName} · {r.source === 'HEALTH_WORKER' ? `from ${r.centreName}` : 'patient request'} · raised by {r.requestedByName} {when(r.requestedAt)} · call-back {r.contactMobile}</p>
        {r.outcome && <p><b>Outcome:</b> {OUTCOME_LABEL[r.outcome]}{r.outcomeNote ? ` — ${r.outcomeNote}` : ''}</p>}
        {r.cancelReason && <p><b>Cancelled:</b> {r.cancelReason}</p>}
        <div className="flex flex-wrap gap-2 pt-1">
          {documents.map((d) => (
            <button key={d.id} type="button" className="btn-secondary h-6"
              onClick={() => void downloadDocument(r.id, d, `prescription-${r.uhid}.pdf`).catch(onError)}>
              Download prescription PDF
            </button>
          ))}
          {canAct && r.status === 'WAITING' && !cancelling && (
            <button type="button" className="btn-ghost h-6" onClick={() => setCancelling(true)}>Cancel request…</button>
          )}
        </div>
        {cancelling && (
          <form aria-label="Cancel the request" onSubmit={(e) => void cancel(e)} className="flex gap-2">
            <input aria-label="Reason" className="field flex-1" placeholder="Why it is cancelled" value={reason} onChange={(e) => setReason(e.target.value)} />
            <button type="submit" className="btn-secondary" disabled={!reason.trim()}>Cancel request</button>
            <button type="button" className="btn-ghost" onClick={() => setCancelling(false)}>Keep</button>
          </form>
        )}
      </div>
      {canAct && r.status === 'IN_CALL' ? (
        <VideoCall requestId={r.id} side="SITE" iceServers={config.iceServers} videoLink={videoLink} active onError={onError} />
      ) : (
        <p className="self-center text-center text-slate-400">
          {r.status === 'WAITING' ? 'The video call opens here when a doctor takes the request.' : ''}
        </p>
      )}
    </section>
  );
}
