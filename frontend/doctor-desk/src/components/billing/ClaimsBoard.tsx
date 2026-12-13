import { useCallback, useEffect, useState } from 'react';
import { type Claim, type ClaimStatus, billing } from '../../api/billing';
import { rupees } from '../../api/frontoffice';
import { CLAIM_LABEL, CLAIM_TONE } from '../../emr/billing';
import { Badge, when } from '../ui';
import { ClaimCard } from './ClaimCard';

interface Props {
  canAct: boolean;
  onError(error: unknown): void;
  onDone(text: string): void;
}

type View = 'WORK' | 'DONE' | 'ALL';
const VIEWS: { id: View; label: string; statuses: ClaimStatus[] }[] = [
  { id: 'WORK', label: 'To work', statuses: ['DRAFT', 'SUBMITTED', 'APPROVED', 'PARTIAL'] },
  { id: 'DONE', label: 'Closed', statuses: ['SETTLED', 'REJECTED'] },
  { id: 'ALL', label: 'All', statuses: ['DRAFT', 'SUBMITTED', 'APPROVED', 'PARTIAL', 'REJECTED', 'SETTLED'] },
];

/** The claims worklist: pre-auths to submit, claims awaiting the payer, approvals to settle. */
export function ClaimsBoard({ canAct, onError, onDone }: Props) {
  const [view, setView] = useState<View>('WORK');
  const [query, setQuery] = useState('');
  const [claims, setClaims] = useState<Claim[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setClaims(await billing.claims(VIEWS.find((v) => v.id === view)!.statuses, query));
    } catch (error) {
      onError(error);
    }
  }, [view, query, onError]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 250);
    return () => window.clearTimeout(timer);
  }, [load]);

  const claim = claims?.find((c) => c.id === selected) ?? null;
  const pending = (claims ?? []).filter((c) => c.status === 'SUBMITTED').reduce((n, c) => n + (c.claimedAmount ?? 0), 0);
  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,40rem)]">
      <section aria-label="Claims" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white p-2">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-semibold">Claims</h2>
          <div role="group" aria-label="Claim status" className="flex gap-1">
            {VIEWS.map((v) => (
              <button key={v.id} type="button" aria-pressed={view === v.id} onClick={() => setView(v.id)}
                className={`btn h-6 border ${view === v.id ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-700'}`}>{v.label}</button>
            ))}
          </div>
          <input type="search" aria-label="Find a claim" placeholder="UHID, name, CLM or ADM no" className="field h-6 w-56"
            value={query} onChange={(e) => setQuery(e.target.value)} />
          {pending > 0 && <span className="ml-auto text-[12px] tabular-nums text-slate-600">{rupees(pending)} awaiting payers</span>}
        </div>
        {claims === null ? <p className="text-slate-400">Loading…</p> : claims.length === 0 ? (
          <p className="mt-6 text-center text-slate-400">No claims.</p>
        ) : (
          <table className="w-full text-[12px]" aria-label="Claims list">
            <thead><tr><th className="th">Claim</th><th className="th">Patient</th><th className="th">Payer</th><th className="th">Status</th><th className="th text-right">Claimed</th><th className="th text-right">Approved</th><th className="th">Updated</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {claims.map((c) => (
                <tr key={c.id} aria-selected={selected === c.id} onClick={() => setSelected(c.id)}
                  className={`cursor-pointer hover:bg-indigo-50 ${selected === c.id ? 'bg-indigo-50' : ''}`}>
                  <td className="td font-mono">{c.claimNumber}</td>
                  <td className="td">{c.patientName}<div className="font-mono text-[11px] text-slate-500">{c.admissionNumber}</div></td>
                  <td className="td">{c.payer.name}</td>
                  <td className="td"><Badge tone={CLAIM_TONE[c.status]}>{CLAIM_LABEL[c.status]}</Badge></td>
                  <td className="td text-right tabular-nums">{c.claimedAmount !== undefined ? rupees(c.claimedAmount) : '—'}</td>
                  <td className="td text-right tabular-nums">{c.approvedAmount !== undefined ? rupees(c.approvedAmount) : '—'}</td>
                  <td className="td whitespace-nowrap text-slate-500">{when(c.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <aside aria-label="Claim detail" className="min-h-0 overflow-y-auto bg-slate-50 p-3">
        {claim ? (
          <ClaimCard key={`${claim.id}-${claim.version}`} claim={claim} canAct={canAct} onError={onError}
            onChanged={async (_, text) => { onDone(text); await load(); }} />
        ) : <p className="m-6 text-center text-slate-400">Choose a claim to work it.</p>}
      </aside>
    </div>
  );
}
