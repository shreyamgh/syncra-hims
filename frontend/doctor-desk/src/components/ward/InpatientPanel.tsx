import { useCallback, useEffect, useState } from 'react';
import { endpoints } from '../../api/endpoints';
import type { Admission, AvailableBed, BedCategory, DischargeOutcome } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import type { EncounterRecord, Me } from '../../api/types';
import { type VitalsInput, ward } from '../../api/ward';
import { daysAdmitted } from '../../emr/frontoffice';
import { type VitalsForm, vitalsPayload } from '../../emr/ward';
import { AllergiesPanel } from '../AllergiesPanel';
import { NotesPanel } from '../NotesPanel';
import { Badge, label, when } from '../ui';
import { DischargeSummaryPanel } from './DischargeSummaryPanel';
import { MarPanel } from './MarPanel';
import type { WardRoles } from './WardDesk';

interface Props {
  admission: Admission;
  roles: WardRoles;
  me: Me | null;
  onChanged(text: string, focusBed?: string): Promise<void>;
  onError(error: unknown): void;
  onDone(text: string): void;
  onRaiseIndent(): void;
}

type Section = 'chart' | 'mar' | 'discharge';

/** One inpatient: who and where, transfer, the bedside chart, the MAR and discharge. */
export function InpatientPanel({ admission: a, roles, me, onChanged, onError, onDone, onRaiseIndent }: Props) {
  const [section, setSection] = useState<Section>(roles.clinical ? 'chart' : 'discharge');
  const [transferring, setTransferring] = useState(false);
  const sections: { id: Section; label: string }[] = roles.clinical
    ? [{ id: 'chart', label: 'Chart' }, { id: 'mar', label: 'MAR' }, { id: 'discharge', label: 'Discharge' }]
    : [{ id: 'discharge', label: 'Discharge' }];

  return (
    <div className="flex min-h-full flex-col">
      <header className="border-b border-slate-200 bg-white px-3 py-2">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <h2 className="text-[15px] font-semibold">{a.patientName}</h2>
          <span className="font-mono text-[12px] text-slate-600">{a.uhid}</span>
          <span className="text-[12px] text-slate-600">{a.ageYears ?? '?'} y / {a.gender}</span>
          {a.status === 'DISCHARGE_INITIATED' && <Badge tone="amber">Discharge started</Badge>}
        </div>
        <dl className="mt-1 grid grid-cols-[auto_1fr_auto_1fr] gap-x-2 text-[12px]">
          <dt className="text-slate-500">Admission</dt><dd className="font-mono">{a.admissionNumber}</dd>
          <dt className="text-slate-500">Bed</dt><dd><span className="font-mono">{a.currentBed?.bedCode ?? '—'}</span> {a.currentBed?.wardName}</dd>
          <dt className="text-slate-500">Doctor</dt><dd className="truncate">{a.admittingDoctor.name}</dd>
          <dt className="text-slate-500">Admitted</dt><dd>{when(a.admittedAt)} · day {daysAdmitted(a.admittedAt)}</dd>
          {a.provisionalDiagnosis && <><dt className="text-slate-500">Diagnosis</dt><dd className="col-span-3">{a.provisionalDiagnosis}</dd></>}
        </dl>
        <div className="mt-2 flex flex-wrap gap-1">
          {roles.adt && <button type="button" className="btn-secondary h-6" onClick={() => setTransferring((t) => !t)}>Transfer bed</button>}
          {roles.housekeeping && <button type="button" className="btn-secondary h-6" onClick={onRaiseIndent}>Raise indent</button>}
        </div>
        {transferring && (
          <TransferForm admission={a} onCancel={() => setTransferring(false)} onError={onError}
            onMoved={async (moved) => {
              setTransferring(false);
              await onChanged(`${moved.patientName} moved to ${moved.currentBed?.bedCode}`, moved.currentBed?.bedCode);
            }} />
        )}
      </header>
      <nav role="tablist" aria-label="Inpatient" className="flex shrink-0 gap-1 border-b border-slate-200 bg-white px-2">
        {sections.map((s) => (
          <button key={s.id} type="button" role="tab" aria-selected={section === s.id} onClick={() => setSection(s.id)}
            className={`-mb-px h-7 border-b-2 px-2 text-[12px] font-medium ${section === s.id ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>
            {s.label}
          </button>
        ))}
      </nav>
      <div className="flex-1 p-2">
        {section === 'chart' && roles.clinical && <BedsideChart admission={a} me={me} onError={onError} onDone={onDone} />}
        {section === 'mar' && roles.clinical && <MarPanel admission={a} me={me} doctor={roles.doctor} onError={onError} onDone={onDone} />}
        {section === 'discharge' && (
          <div className="space-y-3">
            {roles.clinical && <DischargeSummaryPanel admissionId={a.admissionId} doctor={roles.doctor} me={me} onError={onError} onDone={onDone} />}
            {roles.adt && <DischargeActions admission={a} onChanged={onChanged} onError={onError} />}
          </div>
        )}
      </div>
    </div>
  );
}

const REASONS = ['TRANSFER', 'UPGRADE', 'DOWNGRADE'] as const;
const CATEGORIES: BedCategory[] = ['GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU'];

/** Move to another free bed suitable for the patient; a taken bed or a ward rule comes back as the server's reason. */
function TransferForm({ admission: a, onMoved, onCancel, onError }: {
  admission: Admission;
  onMoved(moved: Admission): Promise<void>;
  onCancel(): void;
  onError(error: unknown): void;
}) {
  const [category, setCategory] = useState<BedCategory | ''>('');
  const [beds, setBeds] = useState<AvailableBed[] | null>(null);
  const [bedCode, setBedCode] = useState('');
  const [reason, setReason] = useState<(typeof REASONS)[number]>('TRANSFER');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setBeds(null);
    ward.availableBeds(a.gender, category || undefined).then(setBeds, onError);
  }, [a.gender, category, onError]);

  const move = async () => {
    if (!bedCode.trim()) {
      setProblem('Choose the bed');
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await onMoved(await ward.moveBed(a.admissionId, bedCode.trim().toUpperCase(), reason));
    } catch (error) {
      // 409 (bed taken, ward gender rule) and 422 come back as RFC 7807 problems: show the reason here.
      if (error instanceof ApiError && (error.status === 409 || error.status === 422)) setProblem(error.message);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="group" aria-label="Transfer" className="mt-2 grid grid-cols-[7rem_1fr_7rem_auto_auto] items-end gap-1 rounded border border-slate-200 bg-slate-50 p-2">
      <label className="text-[11px] text-slate-500">Category
        <select className="field" value={category} onChange={(e) => setCategory(e.target.value as BedCategory | '')}>
          <option value="">Any</option>{CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}
        </select>
      </label>
      <label className="text-[11px] text-slate-500">To bed{beds ? ` (${beds.length} suitable free)` : ''}
        <input className="field font-mono" list={`beds-${a.admissionId}`} value={bedCode} onChange={(e) => setBedCode(e.target.value)} placeholder="e.g. GMW-07" />
        <datalist id={`beds-${a.admissionId}`}>
          {(beds ?? []).map((b) => <option key={b.bedCode} value={b.bedCode}>{b.wardName} · {label(b.bedCategory)}</option>)}
        </datalist>
      </label>
      <label className="text-[11px] text-slate-500">Reason
        <select className="field" value={reason} onChange={(e) => setReason(e.target.value as (typeof REASONS)[number])}>
          {REASONS.map((r) => <option key={r} value={r}>{label(r)}</option>)}
        </select>
      </label>
      <button type="button" className="btn-primary" disabled={busy} onClick={() => void move()}>Move</button>
      <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>Cancel</button>
      {problem && <p role="alert" className="col-span-5 text-[12px] text-red-600">{problem}</p>}
    </div>
  );
}

const VITAL_FIELDS: { key: keyof VitalsInput; label: string; unit: string; width: string }[] = [
  { key: 'temperatureC', label: 'Temp', unit: '°C', width: 'w-14' },
  { key: 'pulseBpm', label: 'Pulse', unit: '/min', width: 'w-12' },
  { key: 'respiratoryRate', label: 'RR', unit: '/min', width: 'w-12' },
  { key: 'bpSystolic', label: 'BP sys', unit: 'mmHg', width: 'w-12' },
  { key: 'bpDiastolic', label: 'BP dia', unit: 'mmHg', width: 'w-12' },
  { key: 'spo2Percent', label: 'SpO₂', unit: '%', width: 'w-12' },
  { key: 'bloodGlucoseMgDl', label: 'GRBS', unit: 'mg/dL', width: 'w-14' },
  { key: 'painScore', label: 'Pain', unit: '0–10', width: 'w-10' },
  { key: 'weightKg', label: 'Wt', unit: 'kg', width: 'w-12' },
];

/** Bedside vitals, nursing / progress notes and allergies on the stay's encounter. */
function BedsideChart({ admission, me, onError, onDone }: {
  admission: Admission;
  me: Me | null;
  onError(error: unknown): void;
  onDone(text: string): void;
}) {
  const [record, setRecord] = useState<EncounterRecord | null>(null);
  const [form, setForm] = useState<VitalsForm>({});
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [allergyKey, setAllergyKey] = useState(0);
  const load = useCallback(async () => {
    try {
      setRecord(await endpoints.encounter(admission.encounterId));
    } catch (error) {
      onError(error);
    }
  }, [admission.encounterId, onError]);
  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    const { vitals, problems } = vitalsPayload(form);
    setProblems(problems);
    if (problems.length > 0) return;
    setBusy(true);
    try {
      setRecord(await ward.recordVitals(admission.encounterId, vitals));
      setForm({});
      onDone(`Vitals recorded for ${admission.patientName}`);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const open = admission.status === 'ADMITTED' || admission.status === 'DISCHARGE_INITIATED';
  const history = record?.vitalsHistory.slice(0, 6) ?? [];

  return (
    <div className="space-y-3">
      <section aria-label="Vitals" className="rounded border border-slate-200 bg-white p-2">
        <h3 className="section-title mb-1">Vitals</h3>
        {open && (
          <form onSubmit={(e) => { e.preventDefault(); void save(); }} className="flex flex-wrap items-end gap-1">
            {VITAL_FIELDS.map((f) => (
              <label key={f.key} className="text-[10px] text-slate-500">{f.label}
                <input aria-label={`${f.label} (${f.unit})`} inputMode="decimal" className={`field ${f.width} tabular-nums`} placeholder={f.unit}
                  value={form[f.key] ?? ''} disabled={busy} onChange={(e) => setForm((cur) => ({ ...cur, [f.key]: e.target.value }))} />
              </label>
            ))}
            <button type="submit" className="btn-primary" disabled={busy}>Record</button>
          </form>
        )}
        {problems.length > 0 && <ul role="alert" className="mt-1 text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        {history.length > 0 && (
          <table className="mt-2 w-full text-[12px] tabular-nums">
            <thead><tr><th className="th">Time</th><th className="th">T</th><th className="th">P</th><th className="th">RR</th><th className="th">BP</th><th className="th">SpO₂</th><th className="th">GRBS</th><th className="th">By</th></tr></thead>
            <tbody>
              {history.map((v) => (
                <tr key={v.id} className="border-t border-slate-100">
                  <td className="td">{when(v.recordedAt)}</td><td className="td">{v.temperatureC ?? ''}</td><td className="td">{v.pulseBpm ?? ''}</td>
                  <td className="td">{v.respiratoryRate ?? ''}</td><td className="td">{v.bpSystolic ? `${v.bpSystolic}/${v.bpDiastolic ?? ''}` : ''}</td>
                  <td className="td">{v.spo2Percent ?? ''}</td><td className="td">{v.bloodGlucoseMgDl ?? ''}</td><td className="td truncate text-slate-500">{v.recordedBy}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <AllergiesPanel uhid={admission.uhid} canEdit={open} refreshKey={allergyKey} onChanged={async () => { setAllergyKey((k) => k + 1); await load(); }}
        onError={onError} onDone={onDone} />
      {record && (
        <NotesPanel record={record} me={me} canWrite={open} onChanged={load} onError={onError} onDone={onDone} onDirtyChange={() => undefined} />
      )}
    </div>
  );
}

const OUTCOMES: DischargeOutcome[] = ['DISCHARGED', 'LAMA', 'TRANSFERRED_OUT', 'ABSCONDED', 'EXPIRED'];

/** Start and complete discharge: the bed is released (to cleaning) before the stay is closed. */
function DischargeActions({ admission: a, onChanged, onError }: {
  admission: Admission;
  onChanged(text: string, focusBed?: string): Promise<void>;
  onError(error: unknown): void;
}) {
  const [outcome, setOutcome] = useState<DischargeOutcome>('DISCHARGED');
  const [deathAt, setDeathAt] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const expired = outcome === 'EXPIRED';

  const run = async (action: () => Promise<Admission>, text: (x: Admission) => string) => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await action();
      await onChanged(text(result), a.currentBed?.bedCode);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 409 || error.status === 422)) setProblem(error.message);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  const discharge = () => {
    if (expired && (!deathAt || !confirmed)) {
      setProblem('Enter the time of death and confirm');
      return;
    }
    void run(() => ward.discharge(a.admissionId, outcome, expired ? new Date(deathAt).toISOString() : undefined),
      (x) => `${x.patientName} ${expired ? 'recorded as expired' : `discharged (${label(outcome)})`}; bed ${a.currentBed?.bedCode ?? ''} sent for cleaning`);
  };

  return (
    <section aria-label="Discharge" className="rounded border border-slate-200 bg-white p-2">
      <h3 className="section-title mb-1">Discharge</h3>
      {a.status === 'ADMITTED' ? (
        <div className="flex items-center gap-2">
          <button type="button" className="btn-secondary" disabled={busy}
            onClick={() => void run(() => ward.initiateDischarge(a.admissionId), (x) => `Discharge started for ${x.patientName}`)}>
            Start discharge
          </button>
          <span className="text-[12px] text-slate-500">Tells billing and the pharmacy; the patient keeps the bed until discharged.</span>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-[11px] text-slate-500">Outcome
              <select className="field w-44" value={outcome} disabled={busy} onChange={(e) => { setOutcome(e.target.value as DischargeOutcome); setConfirmed(false); }}>
                {OUTCOMES.map((o) => <option key={o} value={o}>{o === 'LAMA' ? 'LAMA (against advice)' : label(o)}</option>)}
              </select>
            </label>
            {expired && (
              <label className="text-[11px] text-slate-500">Time of death
                <input type="datetime-local" className="field w-48" value={deathAt} disabled={busy} onChange={(e) => setDeathAt(e.target.value)} />
              </label>
            )}
            <button type="button" className={expired ? 'btn bg-red-600 text-white hover:bg-red-700' : 'btn-primary'} disabled={busy} onClick={discharge}>
              {expired ? 'Record death & release bed' : 'Discharge & release bed'}
            </button>
          </div>
          {expired && (
            <label className="flex items-center gap-1 text-[12px] text-red-700">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              I confirm the patient has died. This closes the stay and marks the patient's record as deceased.
            </label>
          )}
        </div>
      )}
      {problem && <p role="alert" className="mt-1 text-[12px] text-red-600">{problem}</p>}
    </section>
  );
}
