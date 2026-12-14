import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ApiError } from '../api/http';
import { type AbdmCheckStatus, type AbdmChecklist, type Readiness, type SignOffInput, readiness as api } from '../api/readiness';
import { Badge, when } from './ui';

interface Props {
  /** Administrators record the laboratory director's sign-off; everyone else reads. */
  canSignOff: boolean;
  onError(error: unknown): void;
  onDone(text: string): void;
}

const KB_STATUS = {
  REVIEWED: { tone: 'emerald', text: 'Reviewed' },
  NOT_REVIEWED: { tone: 'red', text: 'Not reviewed' },
  UNAVAILABLE: { tone: 'amber', text: 'Cannot be checked' },
} as const;

const RANGES_STATUS = {
  SIGNED_OFF: { tone: 'emerald', text: 'Signed off' },
  CHANGED_SINCE_SIGN_OFF: { tone: 'amber', text: 'Changed since sign-off' },
  NOT_SIGNED_OFF: { tone: 'red', text: 'Not signed off' },
} as const;

/**
 * The go-live checklist for the clinical knowledge the system relies on: the drug-safety
 * knowledge base (reviewed by the pharmacist and the drug & therapeutics committee, in the file
 * itself) and the laboratory's reference intervals (signed off by the laboratory director here).
 * Nothing is ever marked reviewed by the software.
 */
export function ReadinessPanel({ canSignOff, onError, onDone }: Props) {
  const [state, setState] = useState<Readiness | null>(null);
  const load = useCallback(async () => {
    try {
      setState(await api.get());
    } catch (error) {
      onError(error);
    }
  }, [onError]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!state) return <p className="p-3 text-slate-400">Loading…</p>;
  const kb = state.cdss;
  const lab = state.labRanges;
  return (
    <div className="space-y-3 p-3 text-[12px]">
      <header className="flex items-center gap-2">
        <h2 className="text-[15px] font-semibold">Go-live clinical sign-off</h2>
        <Badge tone={state.ready ? 'emerald' : 'red'}>{state.ready ? 'Ready' : 'Not ready for patients'}</Badge>
        <button type="button" className="btn-ghost ml-auto h-6" onClick={() => void load()}>Refresh</button>
      </header>

      <section aria-label="Drug-safety knowledge base" className="rounded border border-slate-200 bg-white p-3">
        <div className="flex items-baseline gap-2">
          <h3 className="text-[13px] font-semibold">1. Drug-safety knowledge base (CDSS)</h3>
          <Badge tone={KB_STATUS[kb.status].tone}>{KB_STATUS[kb.status].text}</Badge>
          {kb.version && <span className="font-mono text-slate-500">{kb.version}</span>}
        </div>
        <p className="mt-1">
          {kb.status === 'REVIEWED' ? 'The rules in use were reviewed by the hospital.' : kb.status === 'NOT_REVIEWED'
            ? 'The drug-safety checks run on the starter rule set, which no one at this hospital has reviewed. Prescribers see this on every check.'
            : 'The AI service did not report its knowledge base.'}
          {kb.interactions !== undefined && ` ${kb.interactions} interaction rules over ${kb.generics} generics.`}
        </p>
        {kb.reviewNote && <p className="mt-1 text-slate-600"><b>Note in the file:</b> {kb.reviewNote}</p>}
        <p className="mt-1 text-slate-500"><b>Who signs off and how:</b> {kb.howTo}</p>
      </section>

      <section aria-label="Laboratory reference ranges" className="rounded border border-slate-200 bg-white p-3">
        <div className="flex items-baseline gap-2">
          <h3 className="text-[13px] font-semibold">2. Laboratory reference intervals and critical limits (NABL / ISO 15189)</h3>
          <Badge tone={RANGES_STATUS[lab.status].tone}>{RANGES_STATUS[lab.status].text}</Badge>
        </div>
        <p className="mt-1">
          {lab.parameters} parameters in use{lab.withoutInterval > 0 ? `, ${lab.withoutInterval} without a reference interval (flagged by hand)` : ''}
          {lab.withoutLoinc > 0 ? `, ${lab.withoutLoinc} without a LOINC code` : ''}.
        </p>
        {lab.latest && (
          <p className={`mt-1 ${lab.latest.current ? 'text-emerald-800' : 'text-amber-800'}`}>
            {lab.latest.current ? 'Signed off' : 'Last signed off'} by <b>{lab.latest.signatoryName}</b>, {lab.latest.signatoryDesignation},
            {' '}on {when(lab.latest.recordedAt)} ({lab.latest.parameters} parameters; authority: {lab.latest.authorityReference}).
            {!lab.latest.current && ' An interval has changed since: the ranges must be signed off again.'}
          </p>
        )}
        <p className="mt-1 text-slate-500"><b>Who signs off and how:</b> {lab.howTo}</p>
        {canSignOff && lab.status !== 'SIGNED_OFF' && (
          <SignOffForm onError={onError}
            onSigned={(next, who) => { setState(next); onDone(`Reference intervals signed off by ${who}`); }} />
        )}
        {lab.history.length > 1 && (
          <details className="mt-2 text-slate-600">
            <summary>Earlier sign-offs ({lab.history.length - 1})</summary>
            <ul>{lab.history.slice(1).map((s) => (
              <li key={s.id}>{when(s.recordedAt)}: {s.signatoryName}, {s.signatoryDesignation} ({s.authorityReference}), recorded by {s.recordedBy}</li>
            ))}</ul>
          </details>
        )}
      </section>

      {canSignOff && <AbdmChecklistSection onError={onError} />}
    </div>
  );
}

const CHECK_STATUS: Record<AbdmCheckStatus, { tone: 'emerald' | 'amber' | 'red'; text: string }> = {
  CONFIRMED: { tone: 'emerald', text: 'Confirmed in the sandbox' },
  TO_CONFIRM: { tone: 'amber', text: 'To confirm in the sandbox' },
  ACTION_NEEDED: { tone: 'red', text: 'Action needed' },
};

/** ABDM details that came from community guides: each is a setting, confirmed in the first sandbox run. */
function AbdmChecklistSection({ onError }: { onError(error: unknown): void }) {
  const [list, setList] = useState<AbdmChecklist | null>(null);
  useEffect(() => {
    api.abdmChecklist().then(setList, onError);
  }, [onError]);
  if (!list) return null;
  const open = list.items.filter((i) => i.status !== 'CONFIRMED').length;
  return (
    <section aria-label="ABDM sandbox verification" className="rounded border border-slate-200 bg-white p-3">
      <div className="flex items-baseline gap-2">
        <h3 className="text-[13px] font-semibold">3. ABDM sandbox verification</h3>
        <Badge tone={open === 0 ? 'emerald' : 'amber'}>{open === 0 ? 'All confirmed' : `${open} to confirm`}</Badge>
        <span className="text-slate-500">{list.enabled ? 'ABDM on' : 'ABDM off'} · consent manager {list.consentManager}{list.production ? ' (production)' : ''}</span>
      </div>
      <p className="mt-1 text-slate-600">
        Message details taken from community guides, to check in the first sandbox run. Each is a setting in <code>.env</code>;
        list the ones checked in <code>SYNCRA_ABDM_SANDBOX_CONFIRMED</code>.
      </p>
      <table className="mt-2 w-full border-collapse">
        <thead><tr><th className="th">Detail</th><th className="th">Current setting</th><th className="th">Change with</th><th className="th">Status</th></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {list.items.map((item) => (
            <tr key={item.item}>
              <td className="td">{item.title}{item.note && <div className="text-[11px] text-slate-500">{item.note}</div>}</td>
              <td className="td">{item.setting}</td>
              <td className="td"><code className="text-[11px]">{item.change}</code></td>
              <td className="td"><Badge tone={CHECK_STATUS[item.status].tone}>{CHECK_STATUS[item.status].text}</Badge></td>
            </tr>
          ))}
        </tbody>
      </table>
      <details className="mt-2">
        <summary className="cursor-pointer text-[11px] text-slate-500">ABDM paths in use ({list.paths.length})</summary>
        <ul className="mt-1 columns-2 text-[11px]">
          {list.paths.map((p) => (
            <li key={p.name}><code>{p.path}</code> <span className="text-slate-400">{p.direction.toLowerCase()}{p.overridden ? ', replaced' : ''}</span></li>
          ))}
        </ul>
      </details>
    </section>
  );
}

function SignOffForm({ onSigned, onError }: { onSigned(next: Readiness, who: string): void; onError(error: unknown): void }) {
  const [form, setForm] = useState<SignOffInput>({ signatoryName: '', signatoryDesignation: '', authorityReference: '', note: '', attested: false });
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<SignOffInput>) => setForm((f) => ({ ...f, ...patch }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found: string[] = [];
    if (!form.signatoryName.trim()) found.push("Enter the signatory's name");
    if (!form.signatoryDesignation.trim()) found.push("Enter the signatory's designation (e.g. Laboratory Director)");
    if (!form.authorityReference.trim()) found.push('Name the document the sign-off rests on (verification report, SOP)');
    if (!form.attested) found.push('The signatory must confirm they reviewed every interval');
    setProblems(found);
    if (found.length > 0) return;
    setBusy(true);
    try {
      onSigned(await api.signOffLabRanges({ ...form, note: form.note?.trim() || undefined }), form.signatoryName.trim());
    } catch (error) {
      if (error instanceof ApiError && [400, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form aria-label="Record the sign-off" onSubmit={(e) => void submit(e)} className="mt-2 space-y-2 rounded border border-slate-200 bg-slate-50 p-2">
      <div className="grid grid-cols-2 gap-2">
        <label className="text-[11px] text-slate-500">Signatory
          <input className="field" maxLength={150} value={form.signatoryName} disabled={busy} onChange={(e) => set({ signatoryName: e.target.value })} />
        </label>
        <label className="text-[11px] text-slate-500">Designation
          <input className="field" maxLength={100} placeholder="Laboratory Director" value={form.signatoryDesignation} disabled={busy}
            onChange={(e) => set({ signatoryDesignation: e.target.value })} />
        </label>
      </div>
      <label className="block text-[11px] text-slate-500">Authority (verification report, SOP, NABL document)
        <input className="field" maxLength={200} value={form.authorityReference} disabled={busy} onChange={(e) => set({ authorityReference: e.target.value })} />
      </label>
      <label className="block text-[11px] text-slate-500">Note
        <input className="field" maxLength={500} value={form.note ?? ''} disabled={busy} onChange={(e) => set({ note: e.target.value })} />
      </label>
      <label className="flex items-start gap-1">
        <input type="checkbox" className="mt-0.5" checked={form.attested} disabled={busy} onChange={(e) => set({ attested: e.target.checked })} />
        <span>The signatory reviewed every parameter&apos;s reference interval and critical limits against the laboratory&apos;s own
          validated intervals, and they are correct as they stand.</span>
      </label>
      {problems.length > 0 && <ul role="alert" className="text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <div className="flex justify-end"><button type="submit" className="btn-primary" disabled={busy}>Record sign-off</button></div>
    </form>
  );
}
