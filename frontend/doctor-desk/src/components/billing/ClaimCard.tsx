import { useState } from 'react';
import { type Claim, type Outcome, billing } from '../../api/billing';
import { rupees } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import { CLAIM_LABEL, CLAIM_TONE, claimNext, decisionProblems } from '../../emr/billing';
import { Badge, when } from '../ui';

interface Props {
  claim: Claim;
  canAct: boolean;
  onChanged(claim: Claim, text: string): Promise<void>;
  onError(error: unknown): void;
}

/**
 * One claim: who pays, what was pre-authorised, claimed, approved and received, the dates of
 * each step, and the one action that moves it on (submit, record the decision, record the
 * payer's money). The lifecycle is enforced by the database; the card offers only the next step.
 */
export function ClaimCard({ claim: c, canAct, onChanged, onError }: Props) {
  const next = canAct ? claimNext(c.status) : null;
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [preauth, setPreauth] = useState({ number: c.preauthNumber ?? '', amount: c.preauthAmount ? String(c.preauthAmount) : '' });
  const [claimed, setClaimed] = useState('');
  const [decision, setDecision] = useState({ outcome: 'APPROVED' as Outcome, approved: '', reference: '', reason: '' });
  const [settlement, setSettlement] = useState({ amount: '', reference: '' });

  const run = async (action: () => Promise<Claim>, text: (x: Claim) => string) => {
    setBusy(true);
    setProblems([]);
    try {
      const saved = await action();
      await onChanged(saved, text(saved));
    } catch (error) {
      if (error instanceof ApiError && [400, 409, 412, 422, 428].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article aria-label={`Claim ${c.claimNumber}`} className="space-y-2 rounded border border-slate-200 bg-white p-2 text-[12px]">
      <header className="flex flex-wrap items-baseline gap-2">
        <span className="font-mono font-semibold">{c.claimNumber}</span>
        <Badge tone={CLAIM_TONE[c.status]}>{CLAIM_LABEL[c.status]}</Badge>
        <span className="font-medium">{c.payer.name}</span>
        <span className="text-slate-500">card <span className="font-mono">{c.policyNumber}</span>{c.memberId ? ` / ${c.memberId}` : ''}</span>
        <span className="ml-auto text-slate-500">{c.patientName} · <span className="font-mono">{c.admissionNumber}</span>{c.billNumber ? <> · <span className="font-mono">{c.billNumber}</span></> : null}</span>
      </header>
      <dl className="grid grid-cols-[auto_1fr_auto_1fr_auto_1fr] gap-x-2 tabular-nums">
        <dt className="text-slate-500">Pre-auth</dt><dd>{c.preauthNumber ?? '—'}{c.preauthAmount !== undefined ? ` · ${rupees(c.preauthAmount)}` : ''}</dd>
        <dt className="text-slate-500">Claimed</dt><dd>{c.claimedAmount !== undefined ? rupees(c.claimedAmount) : '—'}</dd>
        <dt className="text-slate-500">Approved</dt><dd>{c.approvedAmount !== undefined ? rupees(c.approvedAmount) : '—'}{c.payerReference ? ` · ${c.payerReference}` : ''}</dd>
        <dt className="text-slate-500">Bill</dt><dd>{c.billPayable !== undefined ? rupees(c.billPayable) : 'not final yet'}</dd>
        <dt className="text-slate-500">Received</dt><dd>{c.settledAmount !== undefined ? `${rupees(c.settledAmount)} · ${c.receiptNumber ?? ''}` : '—'}</dd>
        <dt className="text-slate-500">Patient pays</dt>
        <dd>{c.billPayable !== undefined && c.payerShare !== undefined ? rupees(Math.max(0, c.billPayable - c.payerShare)) : '—'}</dd>
      </dl>
      <ol aria-label="Claim history" className="flex flex-wrap gap-3 text-[11px] text-slate-500">
        <li>Opened {when(c.createdAt)} by {c.createdBy}</li>
        {c.submittedAt && <li>Submitted {when(c.submittedAt)}</li>}
        {c.decidedAt && <li>Decided {when(c.decidedAt)}</li>}
        {c.settledAt && <li>Settled {when(c.settledAt)} ({c.settlementReference})</li>}
      </ol>
      {c.status === 'REJECTED' && c.rejectionReason && <p className="text-red-700">Rejected: {c.rejectionReason}</p>}

      {next === 'submit' && (
        <div className="space-y-1">
          <div role="group" aria-label="Pre-authorisation" className="flex flex-wrap items-end gap-2">
            <label className="text-[11px] text-slate-500">Pre-auth number
              <input className="field w-40" maxLength={50} value={preauth.number} disabled={busy} onChange={(e) => setPreauth({ ...preauth, number: e.target.value })} />
            </label>
            <label className="text-[11px] text-slate-500">Pre-auth amount (₹)
              <input className="field w-28 text-right" inputMode="decimal" value={preauth.amount} disabled={busy} onChange={(e) => setPreauth({ ...preauth, amount: e.target.value })} />
            </label>
            <button type="button" className="btn-secondary h-7" disabled={busy}
              onClick={() => void run(() => billing.updateClaim(c, {
                preauthNumber: preauth.number.trim() || undefined, preauthAmount: preauth.amount.trim() ? Number(preauth.amount) : undefined,
              }), (x) => `Pre-authorisation saved on ${x.claimNumber}`)}>Save pre-auth</button>
          </div>
          <div role="group" aria-label="Submit the claim" className="flex flex-wrap items-end gap-2">
            <label className="text-[11px] text-slate-500">Claim amount (₹, default: the bill less co-pay)
              <input className="field w-28 text-right" inputMode="decimal" value={claimed} disabled={busy} onChange={(e) => setClaimed(e.target.value)} />
            </label>
            <button type="button" className="btn-primary h-7" disabled={busy}
              onClick={() => void run(() => billing.submitClaim(c.id, claimed.trim() ? Number(claimed) : undefined),
                (x) => `${x.claimNumber} submitted to ${x.payer.name} for ${rupees(x.claimedAmount ?? 0)}`)}>Submit claim</button>
          </div>
        </div>
      )}

      {next === 'decide' && (
        <div role="group" aria-label="Payer's decision" className="flex flex-wrap items-end gap-2">
          <label className="text-[11px] text-slate-500">Decision
            <select className="field w-36" value={decision.outcome} disabled={busy} onChange={(e) => setDecision({ ...decision, outcome: e.target.value as Outcome })}>
              <option value="APPROVED">Approved in full</option><option value="PARTIAL">Approved in part</option><option value="REJECTED">Rejected</option>
            </select>
          </label>
          {decision.outcome === 'PARTIAL' && (
            <label className="text-[11px] text-slate-500">Approved (₹)
              <input className="field w-28 text-right" inputMode="decimal" value={decision.approved} disabled={busy} onChange={(e) => setDecision({ ...decision, approved: e.target.value })} />
            </label>
          )}
          {decision.outcome === 'REJECTED' ? (
            <label className="flex-1 text-[11px] text-slate-500">Reason
              <input className="field" maxLength={300} value={decision.reason} disabled={busy} onChange={(e) => setDecision({ ...decision, reason: e.target.value })} />
            </label>
          ) : (
            <label className="text-[11px] text-slate-500">Payer reference
              <input className="field w-36" maxLength={50} value={decision.reference} disabled={busy} onChange={(e) => setDecision({ ...decision, reference: e.target.value })} />
            </label>
          )}
          <button type="button" className="btn-primary h-7" disabled={busy}
            onClick={() => {
              const found = decisionProblems(decision.outcome, decision.approved, c.claimedAmount ?? 0, decision.reason);
              setProblems(found);
              if (found.length > 0) return;
              void run(() => billing.decideClaim(c.id, {
                outcome: decision.outcome, approvedAmount: decision.outcome === 'PARTIAL' ? Number(decision.approved) : undefined,
                payerReference: decision.reference.trim() || undefined, reason: decision.reason.trim() || undefined,
              }), (x) => `${x.claimNumber}: ${CLAIM_LABEL[x.status].toLowerCase()}`);
            }}>Record decision</button>
        </div>
      )}

      {next === 'settle' && (
        <div role="group" aria-label="Payer's settlement" className="flex flex-wrap items-end gap-2">
          <label className="text-[11px] text-slate-500">Received (₹)
            <input className="field w-28 text-right" inputMode="decimal" value={settlement.amount} disabled={busy}
              placeholder={String(c.approvedAmount ?? '')} onChange={(e) => setSettlement({ ...settlement, amount: e.target.value })} />
          </label>
          <label className="text-[11px] text-slate-500">Bank reference (UTR)
            <input className="field w-40" maxLength={64} value={settlement.reference} disabled={busy} onChange={(e) => setSettlement({ ...settlement, reference: e.target.value })} />
          </label>
          <button type="button" className="btn-primary h-7" disabled={busy || !settlement.reference.trim()}
            onClick={() => void run(() => billing.settleClaim(c.id, settlement.reference.trim(), settlement.amount.trim() ? Number(settlement.amount) : undefined),
              (x) => `${x.claimNumber} settled: ${rupees(x.settledAmount ?? 0)} received from ${x.payer.name} (${x.receiptNumber})`)}>
            Record settlement
          </button>
        </div>
      )}
      {problems.length > 0 && <ul role="alert" className="text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
    </article>
  );
}
