import { type FormEvent, useEffect, useState } from 'react';
import { endpoints } from '../../api/endpoints';
import {
  type AdmissionType, type AvailableBed, type BedCategory, type BedStatus, type BoardEntry, type Doctor, type PatientSummary, frontOffice,
} from '../../api/frontoffice';
import type { Department } from '../../api/types';
import { ward } from '../../api/ward';
import { BED_ACTIONS } from '../../emr/ward';
import { Badge, label } from '../ui';
import type { WardRoles } from './WardDesk';

interface Props {
  bed: BoardEntry;
  roles: WardRoles;
  onChanged(text: string, focusBed?: string): Promise<void>;
  onError(error: unknown): void;
}

/** A free (or out-of-service) bed: housekeeping moves, and admitting a patient into it. */
export function BedPanel({ bed, roles, onChanged, onError }: Props) {
  const [busy, setBusy] = useState(false);
  const [admitting, setAdmitting] = useState(false);
  const move = async (to: BedStatus) => {
    setBusy(true);
    try {
      await ward.setBedStatus(bed.bedCode, to);
      await onChanged(`Bed ${bed.bedCode}: ${label(bed.bedStatus)} → ${label(to)}`, bed.bedCode);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };
  const actions = BED_ACTIONS[bed.bedStatus];

  return (
    <div className="space-y-3 p-3">
      <div className="flex items-baseline gap-2">
        <h2 className="font-mono text-[15px] font-semibold">{bed.bedCode}</h2>
        <span className="text-[12px] text-slate-600">{bed.wardName} · {label(bed.bedCategory)}</span>
        <span className="ml-auto"><Badge tone={bed.bedStatus === 'AVAILABLE' ? 'emerald' : bed.bedStatus === 'CLEANING' ? 'sky' : bed.bedStatus === 'RESERVED' ? 'amber' : 'slate'}>{label(bed.bedStatus)}</Badge></span>
      </div>
      {roles.housekeeping && actions.length > 0 && (
        <section aria-label="Housekeeping">
          <h3 className="section-title mb-1">Housekeeping</h3>
          <div className="flex flex-wrap gap-1">
            {actions.map((a, i) => (
              <button key={a.to} type="button" disabled={busy} onClick={() => void move(a.to)} className={i === 0 ? 'btn-primary' : 'btn-secondary'}>
                {a.label}
              </button>
            ))}
          </div>
          {bed.bedStatus === 'CLEANING' && <p className="mt-1 text-[11px] text-slate-500">A bed goes to cleaning when a patient leaves it; mark it clean once it is made up.</p>}
        </section>
      )}
      {roles.adt && bed.bedStatus === 'AVAILABLE' && (
        admitting
          ? <AdmitHere bed={bed} onCancel={() => setAdmitting(false)} onError={onError}
              onAdmitted={async (text, bedCode) => { setAdmitting(false); await onChanged(text, bedCode); }} />
          : <button type="button" className="btn-secondary" onClick={() => setAdmitting(true)}>Admit a patient to {bed.bedCode}</button>
      )}
      {!roles.housekeeping && !roles.adt && <p className="text-slate-500">No actions for your role.</p>}
    </div>
  );
}

const ADMISSION_TYPES: AdmissionType[] = ['EMERGENCY', 'ELECTIVE', 'MATERNITY', 'DAYCARE', 'TRANSFER_IN'];
const CATEGORIES: BedCategory[] = ['GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU'];

/**
 * Admit straight into a bed from the board. The bed list is the free beds suitable for the
 * patient (ward gender rules) in the chosen category; the server re-checks (409 if it was taken).
 */
function AdmitHere({ bed, onAdmitted, onCancel, onError }: {
  bed: BoardEntry;
  onAdmitted(text: string, bedCode?: string): Promise<void>;
  onCancel(): void;
  onError(error: unknown): void;
}) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<PatientSummary[]>([]);
  const [patient, setPatient] = useState<PatientSummary | null>(null);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [category, setCategory] = useState<BedCategory>(bed.bedCategory);
  const [beds, setBeds] = useState<AvailableBed[] | null>(null);
  const [d, setD] = useState({ departmentCode: '', admittingDoctorId: '', admissionType: 'EMERGENCY' as AdmissionType, bedCode: bed.bedCode, provisionalDiagnosis: '' });
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<typeof d>) => setD((cur) => ({ ...cur, ...patch }));

  useEffect(() => {
    endpoints.departments().then(setDepartments, onError);
  }, [onError]);
  useEffect(() => {
    if (query.trim().length < 3 || patient) return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      frontOffice.searchPatients(query.trim(), controller.signal).then((r) => setFound(r.filter((p) => !p.deceased)), () => undefined);
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, patient]);
  useEffect(() => {
    setDoctors([]);
    if (d.departmentCode) frontOffice.doctors(d.departmentCode).then(setDoctors, () => setDoctors([]));
  }, [d.departmentCode]);
  useEffect(() => {
    if (!patient) return;
    setBeds(null);
    ward.availableBeds(patient.gender, category).then(setBeds, onError);
  }, [patient, category, onError]);

  const suitable = beds?.some((b) => b.bedCode === d.bedCode) ?? true;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problems: string[] = [];
    if (!patient) problems.push('Find and choose the patient');
    if (!d.departmentCode) problems.push('Choose the department');
    if (!d.admittingDoctorId) problems.push('Choose the admitting doctor');
    setProblems(problems);
    if (!patient || problems.length > 0) return;
    setBusy(true);
    try {
      const admission = await frontOffice.admit({
        uhid: patient.uhid, departmentCode: d.departmentCode, admittingDoctorId: d.admittingDoctorId, admissionType: d.admissionType,
        bedCode: d.bedCode || undefined, provisionalDiagnosis: d.provisionalDiagnosis.trim() || undefined,
      });
      await onAdmitted(`Admitted ${admission.patientName}: ${admission.admissionNumber}, bed ${admission.currentBed?.bedCode ?? 'to be assigned'}`,
        admission.currentBed?.bedCode);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form aria-label="Admit to this bed" onSubmit={(e) => void submit(e)} className="space-y-2 rounded border border-slate-200 bg-white p-2">
      <h3 className="section-title">Admit</h3>
      {patient ? (
        <div className="flex items-center gap-2 text-[12px]">
          <span className="font-medium">{patient.fullName}</span>
          <span className="font-mono text-slate-600">{patient.uhid}</span>
          <span className="text-slate-600">{patient.ageYears ?? '?'} y / {patient.gender}</span>
          <button type="button" className="btn-ghost ml-auto h-6" disabled={busy} onClick={() => { setPatient(null); setBeds(null); }}>Change</button>
        </div>
      ) : (
        <div>
          <label className="block text-[11px] text-slate-500">Patient (name, UHID or mobile)
            <input className="field" autoFocus value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          {found.length > 0 && (
            <ul aria-label="Matching patients" className="mt-1 max-h-40 overflow-y-auto rounded border border-slate-200">
              {found.map((p) => (
                <li key={p.uhid}>
                  <button type="button" className="flex w-full gap-2 px-2 py-0.5 text-left text-[12px] hover:bg-indigo-50" onClick={() => { setPatient(p); setFound([]); }}>
                    <span className="font-medium">{p.fullName}</span><span className="font-mono text-slate-500">{p.uhid}</span>
                    <span className="ml-auto text-slate-500">{p.ageYears ?? '?'}/{p.gender}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <label className="text-[11px] text-slate-500">Department
          <select className="field" value={d.departmentCode} disabled={busy} onChange={(e) => set({ departmentCode: e.target.value, admittingDoctorId: '' })}>
            <option value="">Choose…</option>{departments.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Admitting doctor
          <select className="field" value={d.admittingDoctorId} disabled={busy || !d.departmentCode} onChange={(e) => set({ admittingDoctorId: e.target.value })}>
            <option value="">Choose…</option>{doctors.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Admission type
          <select className="field" value={d.admissionType} disabled={busy} onChange={(e) => set({ admissionType: e.target.value as AdmissionType })}>
            {ADMISSION_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
          </select>
        </label>
        <div className="grid grid-cols-[6.5rem_1fr] gap-1">
          <label className="text-[11px] text-slate-500">Category
            <select className="field" value={category} disabled={busy || !patient} onChange={(e) => setCategory(e.target.value as BedCategory)}>
              {CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}
            </select>
          </label>
          <label className="text-[11px] text-slate-500">Bed{beds ? ` (${beds.length} suitable)` : ''}
            <select className="field" value={d.bedCode} disabled={busy} onChange={(e) => set({ bedCode: e.target.value })}>
              <option value={bed.bedCode}>{bed.bedCode} (this bed)</option>
              {(beds ?? []).filter((b) => b.bedCode !== bed.bedCode).map((b) => (
                <option key={b.bedCode} value={b.bedCode}>{b.bedCode} · {b.wardName}{b.hasOxygen ? ' · O₂' : ''}</option>
              ))}
              <option value="">Assign later</option>
            </select>
          </label>
        </div>
      </div>
      {patient && beds && d.bedCode && !suitable && (
        <p role="note" className="text-[12px] text-amber-700">
          {d.bedCode} is not among the free {label(category)} beds suitable for this patient (ward gender rules); the admission will be refused.
        </p>
      )}
      <label className="block text-[11px] text-slate-500">Provisional diagnosis
        <input className="field" maxLength={500} value={d.provisionalDiagnosis} disabled={busy} onChange={(e) => set({ provisionalDiagnosis: e.target.value })} />
      </label>
      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={busy}>Admit</button>
      </div>
    </form>
  );
}
