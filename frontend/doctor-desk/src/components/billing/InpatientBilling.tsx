import { useCallback, useEffect, useState } from 'react';
import { type Claim, type Payer, type Policy, type PolicyInput, type Relation, billing } from '../../api/billing';
import { type Admission, type Bill, frontOffice } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import { policyProblems } from '../../emr/billing';
import { daysAdmitted } from '../../emr/frontoffice';
import { Badge, label } from '../ui';
import { BillWorkspace, type CounterRoles } from './BillWorkspace';
import { ClaimCard } from './ClaimCard';

interface Props {
  roles: CounterRoles;
  /** Open this admission's bill (from another desk or tab). */
  focusAdmissionId?: string | null;
  onError(error: unknown): void;
  onDone(text: string): void;
}

/**
 * In-patient billing: the running bill of each stay (recalculated from the bed stays, with
 * packages and desk services), its advances, the claim on the patient's scheme or insurance,
 * and the final bill once discharge has started.
 */
export function InpatientBilling({ roles, focusAdmissionId, onError, onDone }: Props) {
  const [inpatients, setInpatients] = useState<Admission[] | null>(null);
  const [selected, setSelected] = useState<string | null>(focusAdmissionId ?? null);
  const [bill, setBill] = useState<Bill | null>(null);
  const [query, setQuery] = useState('');

  const loadInpatients = useCallback(() => frontOffice.admissions().then(setInpatients, onError), [onError]);
  useEffect(() => {
    void loadInpatients();
  }, [loadInpatients]);
  useEffect(() => {
    if (focusAdmissionId) setSelected(focusAdmissionId);
  }, [focusAdmissionId]);

  const loadBill = useCallback(async (admissionId: string) => {
    try {
      setBill(await billing.admissionBill(admissionId));
    } catch (error) {
      // The first look at a stay with no bill yet: the billing desk opens it by recalculating.
      if (error instanceof ApiError && error.status === 404 && roles.ipd) setBill(await billing.refreshBill(admissionId).catch((e) => { onError(e); return null; }));
      else onError(error);
    }
  }, [onError, roles.ipd]);
  useEffect(() => {
    setBill(null);
    if (selected) void loadBill(selected);
  }, [selected, loadBill]);

  const admission = inpatients?.find((a) => a.admissionId === selected) ?? null;
  const shown = (inpatients ?? []).filter((a) => !query.trim()
    || [a.patientName, a.uhid, a.admissionNumber, a.currentBed?.bedCode].some((v) => v?.toLowerCase().includes(query.trim().toLowerCase())));

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
      <section aria-label="In-patients" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white p-2">
        <input type="search" aria-label="Find an in-patient" placeholder="Name, UHID, ADM no, bed" className="field mb-2 h-6"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        {inpatients === null && <p className="text-slate-400">Loading…</p>}
        {inpatients?.length === 0 && <p className="text-slate-400">No one is admitted.</p>}
        <ul aria-label="In-patients list" className="divide-y divide-slate-100">
          {shown.map((a) => (
            <li key={a.admissionId}>
              <button type="button" aria-pressed={selected === a.admissionId} onClick={() => setSelected(a.admissionId)}
                className={`w-full px-1 py-1 text-left text-[12px] hover:bg-slate-50 ${selected === a.admissionId ? 'bg-indigo-50' : ''}`}>
                <span className="font-medium">{a.patientName}</span> <span className="font-mono text-slate-500">{a.currentBed?.bedCode ?? '—'}</span>{' '}
                {a.status === 'DISCHARGE_INITIATED' && <Badge tone="amber">Discharge</Badge>}
                <div className="text-slate-500"><span className="font-mono">{a.admissionNumber}</span> · {a.departmentName} · day {daysAdmitted(a.admittedAt)}</div>
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section aria-label="In-patient bill" className="min-h-0 overflow-y-auto bg-slate-50 p-3">
        {bill ? (
          <div className="space-y-3">
            <BillWorkspace key={bill.billId} bill={bill} roles={roles} onError={onError}
              canFinalize={bill.status === 'FINAL' || (admission ? admission.status !== 'ADMITTED' : true)}
              onChanged={async (text, next) => {
                onDone(text);
                setBill(next ?? await billing.admissionBill(bill.admissionId!));
                void loadInpatients();
              }} />
            {roles.ipd && (
              <CoverPanel admissionId={bill.admissionId!} uhid={bill.patient.uhid} roles={roles} onError={onError}
                onChanged={async (text) => { onDone(text); setBill(await billing.admissionBill(bill.admissionId!)); }} />
            )}
          </div>
        ) : selected ? <p className="text-slate-400">Loading the bill…</p> : (
          <p className="m-6 text-center text-slate-400">Choose an in-patient to open the running bill.</p>
        )}
      </section>
    </div>
  );
}

/** The stay's scheme / insurance: the patient's cards, and the claim for this stay. */
function CoverPanel({ admissionId, uhid, roles, onChanged, onError }: {
  admissionId: string;
  uhid: string;
  roles: CounterRoles;
  onChanged(text: string): Promise<void>;
  onError(error: unknown): void;
}) {
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [claims, setClaims] = useState<Claim[]>([]);
  const [adding, setAdding] = useState(false);
  const [opening, setOpening] = useState({ policyId: '', preauthNumber: '', preauthAmount: '' });
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const [p, c] = await Promise.all([billing.policies(uhid), billing.admissionClaims(admissionId)]);
      setPolicies(p);
      setClaims(c);
    } catch (error) {
      onError(error);
    }
  }, [uhid, admissionId, onError]);
  useEffect(() => {
    void load();
  }, [load]);

  const active = policies.filter((p) => p.active);
  const live = claims.filter((c) => c.status !== 'REJECTED');
  const openClaim = async () => {
    if (!opening.policyId) {
      setProblems(['Choose the card or policy']);
      return;
    }
    setBusy(true);
    setProblems([]);
    try {
      const claim = await billing.openClaim({
        admissionId, policyId: opening.policyId, preauthNumber: opening.preauthNumber.trim() || undefined,
        preauthAmount: opening.preauthAmount.trim() ? Number(opening.preauthAmount) : undefined,
      });
      setOpening({ policyId: '', preauthNumber: '', preauthAmount: '' });
      await load();
      await onChanged(`Claim ${claim.claimNumber} opened with ${claim.payer.name}`);
    } catch (error) {
      if (error instanceof ApiError && [409, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Scheme and insurance" className="space-y-2 rounded border border-slate-200 bg-white p-2 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="section-title">Scheme / insurance</h3>
        {active.map((p) => (
          <Badge key={p.id} tone="sky">{p.payer.name} · {p.policyNumber}{p.memberId ? ` / ${p.memberId}` : ''}</Badge>
        ))}
        {active.length === 0 && <span className="text-slate-400">No card on file</span>}
        <button type="button" className="btn-ghost ml-auto h-6" onClick={() => setAdding((a) => !a)}>Add card</button>
      </div>
      {adding && <PolicyForm uhid={uhid} onCancel={() => setAdding(false)} onError={onError}
        onSaved={async (p) => { setAdding(false); await load(); await onChanged(`${p.payer.name} card ${p.policyNumber} recorded`); }} />}
      {live.map((c) => (
        <ClaimCard key={`${c.id}-${c.version}`} claim={c} canAct={roles.ipd} onError={onError}
          onChanged={async (_, text) => { await load(); await onChanged(text); }} />
      ))}
      {claims.filter((c) => c.status === 'REJECTED').map((c) => (
        <p key={c.id} className="text-slate-500"><span className="font-mono">{c.claimNumber}</span> rejected by {c.payer.name}: {c.rejectionReason}</p>
      ))}
      {active.length > 0 && live.length === 0 && (
        <div role="group" aria-label="Open a claim" className="flex flex-wrap items-end gap-2">
          <label className="text-[11px] text-slate-500">Card
            <select className="field w-64" value={opening.policyId} disabled={busy} onChange={(e) => setOpening({ ...opening, policyId: e.target.value })}>
              <option value="">Choose…</option>
              {active.map((p) => <option key={p.id} value={p.id}>{p.payer.name} · {p.policyNumber}</option>)}
            </select>
          </label>
          <label className="text-[11px] text-slate-500">Pre-auth number
            <input className="field w-36" maxLength={50} value={opening.preauthNumber} disabled={busy} onChange={(e) => setOpening({ ...opening, preauthNumber: e.target.value })} />
          </label>
          <label className="text-[11px] text-slate-500">Pre-auth amount (₹)
            <input className="field w-28 text-right" inputMode="decimal" value={opening.preauthAmount} disabled={busy} onChange={(e) => setOpening({ ...opening, preauthAmount: e.target.value })} />
          </label>
          <button type="button" className="btn-primary h-7" disabled={busy} onClick={() => void openClaim()}>Open claim</button>
        </div>
      )}
      {problems.length > 0 && <ul role="alert" className="text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
    </section>
  );
}

const RELATIONS: Relation[] = ['SELF', 'SPOUSE', 'CHILD', 'PARENT', 'OTHER'];

/** Captures a scheme card or policy. Never an Aadhaar number. */
export function PolicyForm({ uhid, onSaved, onCancel, onError }: {
  uhid: string;
  onSaved(policy: Policy): Promise<void>;
  onCancel(): void;
  onError(error: unknown): void;
}) {
  const [payers, setPayers] = useState<Payer[]>([]);
  const [p, setP] = useState<PolicyInput & { sumText: string }>({ payerCode: '', policyNumber: '', relation: 'SELF', sumText: '' });
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    billing.payers().then(setPayers, onError);
  }, [onError]);
  const set = (patch: Partial<typeof p>) => setP((cur) => ({ ...cur, ...patch }));
  const save = async () => {
    const input: PolicyInput = {
      payerCode: p.payerCode, policyNumber: p.policyNumber.trim(), memberId: p.memberId?.trim() || undefined,
      holderName: p.holderName?.trim() || undefined, relation: p.relation, validFrom: p.validFrom || undefined,
      validTo: p.validTo || undefined, sumInsured: p.sumText.trim() ? Number(p.sumText) : undefined,
    };
    const found = policyProblems(input);
    setProblems(found);
    if (found.length > 0) return;
    setBusy(true);
    try {
      await onSaved(await billing.addPolicy(uhid, input));
    } catch (error) {
      if (error instanceof ApiError && [409, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="group" aria-label="Add a card" className="space-y-1 rounded border border-slate-200 bg-slate-50 p-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[11px] text-slate-500">Scheme / insurer
          <select className="field w-56" value={p.payerCode} disabled={busy} onChange={(e) => set({ payerCode: e.target.value })}>
            <option value="">Choose…</option>
            {payers.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Card / policy number
          <input className="field w-40 font-mono" maxLength={50} value={p.policyNumber} disabled={busy} onChange={(e) => set({ policyNumber: e.target.value })} />
        </label>
        <label className="text-[11px] text-slate-500">Member ID
          <input className="field w-28 font-mono" maxLength={50} value={p.memberId ?? ''} disabled={busy} onChange={(e) => set({ memberId: e.target.value })} />
        </label>
        <label className="text-[11px] text-slate-500">Relation
          <select className="field w-24" value={p.relation} disabled={busy} onChange={(e) => set({ relation: e.target.value as Relation })}>
            {RELATIONS.map((r) => <option key={r} value={r}>{label(r)}</option>)}
          </select>
        </label>
        {p.relation !== 'SELF' && (
          <label className="text-[11px] text-slate-500">Card holder
            <input className="field w-40" maxLength={150} value={p.holderName ?? ''} disabled={busy} onChange={(e) => set({ holderName: e.target.value })} />
          </label>
        )}
        <label className="text-[11px] text-slate-500">Valid from
          <input type="date" className="field w-36" value={p.validFrom ?? ''} disabled={busy} onChange={(e) => set({ validFrom: e.target.value })} />
        </label>
        <label className="text-[11px] text-slate-500">Valid to
          <input type="date" className="field w-36" value={p.validTo ?? ''} disabled={busy} onChange={(e) => set({ validTo: e.target.value })} />
        </label>
        <label className="text-[11px] text-slate-500">Sum insured (₹)
          <input className="field w-28 text-right" inputMode="decimal" value={p.sumText} disabled={busy} onChange={(e) => set({ sumText: e.target.value })} />
        </label>
      </div>
      <p className="text-[11px] text-slate-500">Enter the ID printed on the PM-JAY / CGHS card or the policy. Aadhaar numbers are never recorded.</p>
      {problems.length > 0 && <ul role="alert" className="text-red-600">{problems.map((x) => <li key={x}>{x}</li>)}</ul>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>Save card</button>
      </div>
    </div>
  );
}
