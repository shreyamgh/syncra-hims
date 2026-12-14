import { useEffect, useState } from 'react';
import { type LinkedAbha, abha } from '../../api/abha';
import { endpoints } from '../../api/endpoints';
import {
  type Bill, type Doctor, type Patient, type PaymentMode, PAYMENT_MODES, type VisitType, frontOffice, printBill, rupees,
} from '../../api/frontoffice';
import type { Department, Priority, Visit } from '../../api/types';
import { formatAbhaNumber } from '../../emr/abha';
import { PRIORITY_LABEL, autoPriority } from '../../emr/frontoffice';
import { Badge, label } from '../ui';
import { AbhaPanel } from './AbhaPanel';

const VISIT_TYPES: { id: VisitType; label: string }[] = [
  { id: 'NEW', label: 'New' }, { id: 'FOLLOW_UP', label: 'Follow-up' }, { id: 'EMERGENCY', label: 'Emergency' }, { id: 'REFERRAL', label: 'Referral' },
];
const PRIORITIES: Priority[] = ['EMERGENCY', 'SENIOR_CITIZEN', 'PREGNANT', 'DIFFERENTLY_ABLED', 'CHILD_UNDER_5', 'NORMAL'];

/** A Scan & Share or verified-ABHA link waiting for the patient on screen. */
export interface PendingLink {
  kind: 'share';
  shareId: string;
  label: string;
}

interface Props {
  patient: Patient;
  canEdit: boolean;
  canCollect: boolean;
  pendingLink: PendingLink | null;
  onEdit(): void;
  onChanged(patient: Patient): void;
  onLinkUsed(): void;
  onOpenPatient(uhid: string): void;
  onAdmit(): void;
  onBills(): void;
  onError(error: unknown): void;
  onDone(text: string): void;
}

/** The patient at the counter: details, ABHA, an OPD token and its fee. */
export function PatientCard({ patient, canEdit, canCollect, pendingLink, onEdit, onChanged, onLinkUsed, onOpenPatient, onAdmit, onBills, onError, onDone }: Props) {
  const [abhaOpen, setAbhaOpen] = useState<null | 'verify' | 'enrol'>(null);
  const [busy, setBusy] = useState(false);

  const linked = async (result: LinkedAbha) => {
    setAbhaOpen(null);
    try {
      onChanged(await frontOffice.patient(patient.uhid));
    } catch (error) {
      onError(error);
    }
    onDone(`ABHA ${formatAbhaNumber(result.abhaNumber) || result.abhaAddress} attached to ${result.uhid} as verified.`);
  };

  const linkShare = async () => {
    setBusy(true);
    try {
      const result = await abha.registerShare(pendingLink!.shareId, patient.id);
      onLinkUsed();
      await linked(result);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 p-3">
      <section aria-label="Patient details" className="rounded border border-slate-200 bg-white p-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-[15px] font-semibold">{patient.fullName}</h2>
          <span className="font-mono text-[12px] text-slate-500">{patient.uhid}</span>
          {patient.deceased && <Badge tone="slate">Deceased</Badge>}
          {patient.provisional && (
            <Badge tone="amber" title="Registered with minimal details for m-Consultation: check and complete the details, then save">
              Provisional: complete the details
            </Badge>
          )}
        </div>
        <p className="text-[12px] text-slate-600">
          {patient.ageYears ?? '?'} y{patient.dobEstimated ? ' (estimated)' : ''} / {patient.gender}
          {patient.mobile && <> · {patient.mobile}</>}
          {patient.relationType && <> · {patient.relationType} {patient.relationName}</>}
        </p>
        {patient.address && <p className="text-[12px] text-slate-500">{[patient.address.line, patient.address.cityVillage, patient.address.district, patient.address.state, patient.address.pincode].filter(Boolean).join(', ')}</p>}
        <div className="mt-2 flex flex-wrap gap-2">
          {canEdit && <button type="button" className="btn-secondary h-6" title="Edit details (Alt+E)" onClick={onEdit}>Edit details</button>}
          <button type="button" className="btn-secondary h-6" onClick={onAdmit}>Admit…</button>
          <button type="button" className="btn-ghost h-6" onClick={onBills}>Bills</button>
        </div>
      </section>

      <section aria-label="ABHA status" className="rounded border border-slate-200 bg-white p-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="section-title">ABHA</h3>
          {patient.abhaVerified ? (
            <Badge tone="emerald">Verified</Badge>
          ) : patient.abhaNumber || patient.abhaAddress ? (
            <Badge tone="amber">Not verified</Badge>
          ) : (
            <span className="text-[12px] text-slate-500">None on file</span>
          )}
          <span className="font-mono text-[12px]">{formatAbhaNumber(patient.abhaNumber)}{patient.abhaAddress ? ` · ${patient.abhaAddress}` : ''}</span>
          {!patient.abhaVerified && !abhaOpen && canEdit && (
            <span className="ml-auto flex gap-1">
              <button type="button" className="btn-secondary h-6" onClick={() => setAbhaOpen('verify')}>Verify ABHA</button>
              <button type="button" className="btn-ghost h-6" onClick={() => setAbhaOpen('enrol')}>Create with Aadhaar</button>
            </span>
          )}
        </div>
        {pendingLink && !patient.abhaVerified && (
          <div className="mt-2 flex items-center gap-2 rounded bg-indigo-50 p-2 text-[12px]">
            Link {pendingLink.label} to this patient?
            <button type="button" className="btn-primary ml-auto h-6" disabled={busy} onClick={() => void linkShare()}>Link ABHA</button>
            <button type="button" className="btn-ghost h-6" disabled={busy} onClick={onLinkUsed}>Not this patient</button>
          </div>
        )}
        {abhaOpen && (
          <div className="mt-2">
            <AbhaPanel patient={patient} initialMode={abhaOpen} onLinked={(l) => void linked(l)} onOpenExisting={onOpenPatient}
              onClose={() => setAbhaOpen(null)} onError={onError} onDone={onDone} />
          </div>
        )}
      </section>

      <OpdVisit patient={patient} canCollect={canCollect} onError={onError} onDone={onDone} />
    </div>
  );
}

function OpdVisit({ patient, canCollect, onError, onDone }: { patient: Patient; canCollect: boolean; onError(error: unknown): void; onDone(text: string): void }) {
  const [departments, setDepartments] = useState<Department[]>([]);
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [draft, setDraft] = useState({ departmentCode: '', doctorId: '', visitType: 'NEW' as VisitType, priority: '' });
  const [visit, setVisit] = useState<Visit | null>(null);
  const [bill, setBill] = useState<Bill | null>(null);
  const [payment, setPayment] = useState<{ mode: PaymentMode; reference: string }>({ mode: 'CASH', reference: '' });
  const [busy, setBusy] = useState(false);
  const automatic = autoPriority(draft.visitType, patient.ageYears);

  useEffect(() => {
    endpoints.departments().then(setDepartments, onError);
  }, [onError]);
  useEffect(() => {
    setDoctors([]);
    if (draft.departmentCode) frontOffice.doctors(draft.departmentCode).then(setDoctors, () => setDoctors([]));
  }, [draft.departmentCode]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const issueToken = () => run(async () => {
    const created = await frontOffice.newVisit({
      uhid: patient.uhid, departmentCode: draft.departmentCode, doctorId: draft.doctorId || undefined,
      visitType: draft.visitType, priority: (draft.priority || undefined) as Priority | undefined,
    });
    setVisit(created);
    setBill(null);
    onDone(`Token #${created.tokenNumber} issued for ${created.departmentName}.`);
  });

  const issueSlip = () => run(async () => {
    setBill(await frontOffice.opdSlip(visit!.visitId));
  });

  const collect = () => run(async () => {
    await frontOffice.pay(bill!.billId, 'SETTLEMENT', {
      mode: payment.mode, amount: bill!.totals.balanceDue, reference: payment.reference.trim() || undefined,
    });
    const paid = await frontOffice.bill(bill!.billId);
    setBill(paid);
    onDone(`Received ${rupees(bill!.totals.balanceDue)} for ${paid.billNumber ?? 'the OPD slip'}.`);
  });

  return (
    <section aria-label="OPD visit" className="rounded border border-slate-200 bg-white p-2">
      <h3 className="section-title mb-1">OPD visit</h3>
      {!visit ? (
        <div className="grid grid-cols-2 gap-2" onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && draft.departmentCode && !busy) { e.preventDefault(); void issueToken(); }
        }}>
          <label className="text-[11px] text-slate-500">Department
            <select className="field" value={draft.departmentCode} disabled={busy}
              onChange={(e) => setDraft({ ...draft, departmentCode: e.target.value, doctorId: '' })}>
              <option value="">Choose…</option>
              {departments.map((dep) => <option key={dep.code} value={dep.code}>{dep.name}</option>)}
            </select>
          </label>
          <label className="text-[11px] text-slate-500">Doctor
            <select className="field" value={draft.doctorId} disabled={busy || !draft.departmentCode}
              onChange={(e) => setDraft({ ...draft, doctorId: e.target.value })}>
              <option value="">Any doctor in the department</option>
              {doctors.map((doc) => <option key={doc.id} value={doc.id}>{doc.name}</option>)}
            </select>
          </label>
          <fieldset className="col-span-2" disabled={busy}>
            <legend className="text-[11px] text-slate-500">Visit type</legend>
            <div role="radiogroup" aria-label="Visit type" className="mt-0.5 flex gap-1">
              {VISIT_TYPES.map((t) => (
                <label key={t.id} className={`btn h-7 cursor-pointer ${draft.visitType === t.id ? 'bg-indigo-600 text-white' : 'border border-slate-300 text-slate-700'}`}>
                  <input type="radio" name="visitType" className="sr-only" value={t.id} checked={draft.visitType === t.id}
                    onChange={() => setDraft({ ...draft, visitType: t.id })} />
                  {t.label}
                </label>
              ))}
            </div>
          </fieldset>
          <label className="col-span-2 text-[11px] text-slate-500">Priority
            <select className="field" value={draft.priority} disabled={busy}
              onChange={(e) => setDraft({ ...draft, priority: e.target.value })}>
              <option value="">Automatic: {PRIORITY_LABEL[automatic]}</option>
              {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
            </select>
          </label>
          <button type="button" className="btn-primary col-span-2 justify-center" disabled={busy || !draft.departmentCode}
            title="Issue token (Ctrl+Enter)" onClick={() => void issueToken()}>Issue token</button>
        </div>
      ) : (
        <div className="space-y-2">
          <p aria-label="Token issued" className="flex items-baseline gap-2">
            <span className="font-mono text-2xl font-bold text-indigo-700">#{visit.tokenNumber}</span>
            <span>{visit.departmentName}{visit.doctor ? ` · ${visit.doctor.name}` : ''}</span>
            {visit.priority !== 'NORMAL' && <Badge tone="amber">{PRIORITY_LABEL[visit.priority]}</Badge>}
          </p>
          {canCollect && !bill && (
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => void issueSlip()}>Issue OPD slip</button>
          )}
          {bill && (
            <div aria-label="OPD slip" className="rounded border border-slate-200 p-2">
              <table className="w-full border-collapse text-[12px]">
                <tbody>
                  {bill.lines.map((l) => (
                    <tr key={l.lineId}><td className="td">{l.description}</td><td className="td text-right tabular-nums">{rupees(l.lineTotal)}</td></tr>
                  ))}
                  <tr className="border-t border-slate-200 font-semibold">
                    <td className="td">Payable</td><td className="td text-right tabular-nums">{rupees(bill.totals.payable)}</td>
                  </tr>
                </tbody>
              </table>
              {bill.totals.balanceDue > 0 ? (
                <div className="mt-2 flex items-end gap-2">
                  <label className="text-[11px] text-slate-500">Mode
                    <select className="field w-32" value={payment.mode} disabled={busy}
                      onChange={(e) => setPayment({ ...payment, mode: e.target.value as PaymentMode })}>
                      {PAYMENT_MODES.map((m) => <option key={m} value={m}>{label(m)}</option>)}
                    </select>
                  </label>
                  {payment.mode !== 'CASH' && (
                    <label className="text-[11px] text-slate-500">Reference
                      <input className="field w-40" maxLength={64} value={payment.reference} disabled={busy}
                        onChange={(e) => setPayment({ ...payment, reference: e.target.value })} placeholder="UTR / transaction no." />
                    </label>
                  )}
                  <button type="button" className="btn-primary ml-auto" disabled={busy} onClick={() => void collect()}>
                    Receive {rupees(bill.totals.balanceDue)}
                  </button>
                </div>
              ) : (
                <div className="mt-2 flex items-center gap-2">
                  <Badge tone="emerald">Paid</Badge>
                  <span className="font-mono text-[12px]">{bill.billNumber}</span>
                  <button type="button" className="btn-secondary ml-auto h-6" onClick={() => printBill(bill.billId)}>Print</button>
                </div>
              )}
            </div>
          )}
          <button type="button" className="btn-ghost h-6" onClick={() => { setVisit(null); setBill(null); }}>New visit</button>
        </div>
      )}
    </section>
  );
}
