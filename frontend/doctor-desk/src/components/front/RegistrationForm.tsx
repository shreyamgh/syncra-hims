import { type FormEvent, useState } from 'react';
import { type Patient, type PatientSummary, frontOffice } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import type { Gender } from '../../api/types';
import {
  type RegistrationDraft, draftAge, emptyRegistration, fromPatient, registrationProblems, toPatientDetails, toUpdateDetails,
} from '../../emr/frontoffice';
import { formatAbhaNumber } from '../../emr/abha';
import { hospitalToday } from '../VaccinationsPanel';
import { Badge } from '../ui';

const TITLES = ['Mr', 'Mrs', 'Ms', 'Miss', 'Master', 'Baby', 'Shri', 'Smt', 'Kumari', 'Dr'];

export type RegistrationMode =
  /** origin: where the details came from (a badge); abhaNote: the ABHA attached after registering. */
  | { kind: 'new'; initial?: RegistrationDraft; origin?: string; abhaNote?: string }
  | { kind: 'edit'; patient: Patient };

interface Props {
  mode: RegistrationMode;
  onSaved(patient: Patient, how: 'registered' | 'existing' | 'updated'): void;
  onCancel(): void;
  onError(error: unknown): void;
}

/**
 * Registering a patient, or editing one. A new registration that looks like an existing patient
 * is shown side by side with the possible matches; an edit is refused if someone else changed the
 * record since it was opened (the record's ETag goes back in If-Match).
 */
export function RegistrationForm({ mode, onSaved, onCancel, onError }: Props) {
  const editing = mode.kind === 'edit';
  const [original, setOriginal] = useState<Patient | null>(editing ? mode.patient : null);
  const [d, setD] = useState<RegistrationDraft>(() =>
    mode.kind === 'edit' ? fromPatient(mode.patient) : mode.initial ?? emptyRegistration());
  const [problems, setProblems] = useState<string[]>([]);
  const [candidates, setCandidates] = useState<PatientSummary[] | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<RegistrationDraft>) => setD((current) => ({ ...current, ...patch }));

  const register = async (confirmNotDuplicate: boolean) => {
    setBusy(true);
    try {
      onSaved(await frontOffice.register(toPatientDetails(d), confirmNotDuplicate), 'registered');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'POSSIBLE_DUPLICATE') {
        setCandidates((error.problem?.candidates as PatientSummary[] | undefined) ?? []);
      } else {
        onError(error);
      }
    } finally {
      setBusy(false);
    }
  };

  const update = async () => {
    setBusy(true);
    try {
      onSaved(await frontOffice.updatePatient(original!, toUpdateDetails(original!, d)), 'updated');
    } catch (error) {
      if (error instanceof ApiError && error.status === 412) setStale(true);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };

  /** Someone else saved the record: start again from their version. */
  const reload = async () => {
    setBusy(true);
    try {
      const latest = await frontOffice.patient(original!.uhid);
      setOriginal(latest);
      setD(fromPatient(latest));
      setStale(false);
      setProblems([]);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = registrationProblems(d, hospitalToday());
    setProblems(found);
    if (found.length > 0) return;
    if (editing) void update();
    else void register(false);
  };

  const text = (key: keyof RegistrationDraft, labelText: string, extra: Record<string, unknown> = {}) => (
    <label className="min-w-0 text-[11px] text-slate-500">{labelText}
      <input className="field min-w-0" value={d[key] as string} disabled={busy} onChange={(e) => set({ [key]: e.target.value })} {...extra} />
    </label>
  );

  return (
    <form onSubmit={submit} aria-label={editing ? 'Edit patient details' : 'Register a patient'} className="space-y-2 p-3"
      onKeyDown={(e) => { if (e.key === 'Escape' && !busy) { e.preventDefault(); onCancel(); } }}>
      <div className="flex items-baseline gap-2">
        <h2 className="text-[15px] font-semibold">{editing ? `Edit ${original!.fullName}` : 'Register a new patient'}</h2>
        {editing && <span className="font-mono text-[12px] text-slate-500">{original!.uhid}</span>}
        {mode.kind === 'new' && mode.origin && <Badge tone="indigo">{mode.origin}</Badge>}
      </div>

      <fieldset className="space-y-2" disabled={busy}>
        <legend className="section-title">Name</legend>
        <div className="grid grid-cols-[minmax(0,5.5rem)_repeat(3,minmax(0,1fr))] gap-2">
          <label className="min-w-0 text-[11px] text-slate-500">Title
            <select className="field" value={d.title} onChange={(e) => set({ title: e.target.value })}>
              <option value="">—</option>
              {TITLES.map((t) => <option key={t}>{t}</option>)}
            </select>
          </label>
          {text('firstName', 'First name', { maxLength: 60, autoFocus: !editing })}
          {text('middleName', 'Middle name', { maxLength: 60 })}
          {text('lastName', 'Last name', { maxLength: 60 })}
        </div>
      </fieldset>

      <fieldset className="space-y-2" disabled={busy}>
        <legend className="section-title">Age, sex and contact</legend>
        <div className="grid grid-cols-[minmax(0,7rem)_minmax(0,8rem)_minmax(0,1fr)_minmax(0,8rem)] items-end gap-2">
          <label className="min-w-0 text-[11px] text-slate-500">Sex
            <select className="field" value={d.gender} onChange={(e) => set({ gender: e.target.value as Gender })}>
              <option value="">—</option><option value="M">Male</option><option value="F">Female</option><option value="O">Other</option>
            </select>
          </label>
          <label className="min-w-0 text-[11px] text-slate-500">Age known as
            <select className="field" value={d.ageBy} onChange={(e) => set({ ageBy: e.target.value as 'DOB' | 'AGE' })}>
              <option value="DOB">Date of birth</option><option value="AGE">Age in years</option>
            </select>
          </label>
          {d.ageBy === 'DOB'
            ? text('dateOfBirth', 'Date of birth', { type: 'date', max: hospitalToday() })
            : text('ageYears', editing && original?.dobEstimated ? 'Age (years, estimated)' : 'Age (years)', { inputMode: 'numeric', maxLength: 3 })}
          {text('mobile', 'Mobile', { inputMode: 'numeric', maxLength: 10 })}
        </div>
        <div className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-2">
          <label className="min-w-0 text-[11px] text-slate-500">Relation
            <select className="field" value={d.relationType} onChange={(e) => set({ relationType: e.target.value })}>
              <option value="">—</option>{['S/O', 'D/O', 'W/O', 'H/O', 'M/O', 'F/O', 'C/O'].map((r) => <option key={r}>{r}</option>)}
            </select>
          </label>
          {text('relationName', 'Name of father / husband / guardian', { maxLength: 150 })}
        </div>
      </fieldset>

      <fieldset className="space-y-2" disabled={busy}>
        <legend className="section-title">Address</legend>
        {text('line', 'House, street, locality', { maxLength: 250 })}
        <div className="grid grid-cols-[repeat(4,minmax(0,1fr))] gap-2">
          {text('cityVillage', 'City / village', { maxLength: 100 })}
          {text('district', 'District', { maxLength: 100 })}
          {text('state', 'State', { maxLength: 60 })}
          {text('pincode', 'PIN code', { inputMode: 'numeric', maxLength: 6 })}
        </div>
      </fieldset>

      {editing ? (
        <p className="text-[11px] text-slate-500">
          {original!.abhaNumber || original!.abhaAddress
            ? <>ABHA {formatAbhaNumber(original!.abhaNumber)} {original!.abhaAddress} is kept as it is; it changes only through ABHA verification.</>
            : 'No ABHA yet: link one from the patient card after saving.'}
        </p>
      ) : mode.kind === 'new' && mode.abhaNote ? (
        <p className="rounded bg-emerald-50 px-2 py-1 text-[12px] text-emerald-900">{mode.abhaNote}</p>
      ) : (
        <fieldset disabled={busy}>
          {text('abhaNumber', 'ABHA number (optional, 14 digits; verify it from the patient card)', { inputMode: 'numeric', maxLength: 17 })}
        </fieldset>
      )}

      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {stale && (
        <div role="alert" className="flex items-center gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-[12px] text-amber-900">
          Someone else changed this record after you opened it. Reload it to see their changes, then make yours again.
          <button type="button" className="btn-secondary ml-auto h-6" disabled={busy} onClick={() => void reload()}>Reload the latest</button>
        </div>
      )}
      {candidates && (
        <DuplicateComparison draft={d} candidates={candidates} busy={busy} onError={onError}
          onUse={(p) => onSaved(p, 'existing')} onDifferent={() => void register(true)} onBack={() => setCandidates(null)} />
      )}
      {!candidates && (
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn-primary" disabled={busy}>{editing ? 'Save changes' : 'Register'}</button>
        </div>
      )}
    </form>
  );
}

/**
 * The registration being entered beside each possible match, row by row, so the receptionist can
 * see what agrees and what differs before choosing the existing record or registering a new one.
 */
function DuplicateComparison({ draft, candidates, busy, onUse, onDifferent, onBack, onError }: {
  draft: RegistrationDraft;
  candidates: PatientSummary[];
  busy: boolean;
  onUse(patient: Patient): void;
  onDifferent(): void;
  onBack(): void;
  onError(error: unknown): void;
}) {
  const [full, setFull] = useState<Record<string, Patient>>({});
  const today = hospitalToday();
  const entered = draftAge(draft, today);
  const enteredName = [draft.firstName, draft.middleName, draft.lastName].map((s) => s.trim()).filter(Boolean).join(' ');
  const last4 = (s?: string) => (s ?? '').replace(/\D/g, '').slice(-4);

  const load = (uhid: string) => frontOffice.patient(uhid).then((p) => setFull((f) => ({ ...f, [uhid]: p })), onError);
  const use = (uhid: string) => (full[uhid] ? Promise.resolve(full[uhid]!) : frontOffice.patient(uhid)).then(onUse, onError);

  type Row = { label: string; mine: string; theirs: (c: PatientSummary) => string; same: (c: PatientSummary) => boolean | null };
  const rows: Row[] = [
    { label: 'Name', mine: enteredName, theirs: (c) => c.fullName, same: (c) => c.fullName.toLowerCase() === enteredName.toLowerCase() },
    { label: 'Sex', mine: draft.gender, theirs: (c) => c.gender, same: (c) => c.gender === draft.gender },
    { label: 'Age', mine: entered === undefined ? '' : `${entered} y`, theirs: (c) => (c.ageYears === undefined ? '?' : `${c.ageYears} y`),
      same: (c) => (entered === undefined || c.ageYears === undefined ? null : Math.abs(c.ageYears - entered) <= 1) },
    { label: 'Mobile', mine: draft.mobile, theirs: (c) => c.maskedMobile ?? '—',
      same: (c) => (draft.mobile && c.maskedMobile ? last4(c.maskedMobile) === last4(draft.mobile) : null) },
    { label: 'Date of birth', mine: draft.ageBy === 'DOB' ? draft.dateOfBirth : '', theirs: (c) => (full[c.uhid] ? `${full[c.uhid]!.dateOfBirth ?? ''}${full[c.uhid]!.dobEstimated ? ' (est.)' : ''}` : '…'),
      same: (c) => (full[c.uhid] && draft.ageBy === 'DOB' && draft.dateOfBirth ? full[c.uhid]!.dateOfBirth === draft.dateOfBirth : null) },
    { label: 'Relation', mine: [draft.relationType, draft.relationName].filter(Boolean).join(' '),
      theirs: (c) => (full[c.uhid] ? [full[c.uhid]!.relationType, full[c.uhid]!.relationName].filter(Boolean).join(' ') : '…'), same: () => null },
    { label: 'Address', mine: [draft.cityVillage, draft.district, draft.pincode].filter(Boolean).join(', '),
      theirs: (c) => (full[c.uhid] ? [full[c.uhid]!.address?.cityVillage, full[c.uhid]!.address?.district, full[c.uhid]!.address?.pincode].filter(Boolean).join(', ') : '…'),
      same: (c) => (full[c.uhid] && draft.pincode && full[c.uhid]!.address?.pincode ? full[c.uhid]!.address!.pincode === draft.pincode : null) },
    { label: 'ABHA', mine: draft.abhaNumber, theirs: (c) => (c.abhaLinked ? 'Linked' : '—'), same: () => null },
    { label: 'Registered', mine: 'now', theirs: (c) => c.registeredOn, same: () => null },
  ];
  const tone = (same: boolean | null) => (same === null ? '' : same ? 'bg-emerald-50 text-emerald-900' : 'bg-amber-50 text-amber-900');

  return (
    <section aria-label="Possible duplicates" className="space-y-2 rounded border border-amber-300 bg-white p-2">
      <p className="text-[12px] font-medium text-amber-900">
        {candidates.length === 1 ? 'A patient like this is already registered.' : `${candidates.length} patients like this are already registered.`}
        {' '}Compare them; use the existing record if it is the same person.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[12px]" aria-label="Side-by-side comparison">
          <thead>
            <tr className="border-b border-slate-200">
              <th className="th w-24" scope="col" />
              <th className="th" scope="col">Being registered</th>
              {candidates.map((c) => <th key={c.uhid} className="th" scope="col"><span className="font-mono">{c.uhid}</span></th>)}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r) => (
              <tr key={r.label}>
                <th scope="row" className="td text-left font-medium text-slate-500">{r.label}</th>
                <td className="td">{r.mine || '—'}</td>
                {candidates.map((c) => <td key={c.uhid} className={`td ${tone(r.same(c))}`}>{r.theirs(c)}</td>)}
              </tr>
            ))}
            <tr>
              <td className="td" /><td className="td" />
              {candidates.map((c) => (
                <td key={c.uhid} className="td">
                  <div className="flex flex-wrap gap-1">
                    <button type="button" className="btn-secondary h-6" disabled={busy} onClick={() => void use(c.uhid)}
                      aria-label={`Use the existing record ${c.uhid}`}>Use this record</button>
                    {!full[c.uhid] && (
                      <button type="button" className="btn-ghost h-6" disabled={busy} onClick={() => void load(c.uhid)}
                        aria-label={`Compare full details of ${c.uhid}`}>Full details</button>
                    )}
                  </div>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      <div className="flex gap-2">
        <button type="button" className="btn-ghost h-6" disabled={busy} onClick={onBack}>Back to the form</button>
        <button type="button" className="btn-secondary ml-auto h-6" disabled={busy} onClick={onDifferent}>
          It is a different person: register as new
        </button>
      </div>
    </section>
  );
}
