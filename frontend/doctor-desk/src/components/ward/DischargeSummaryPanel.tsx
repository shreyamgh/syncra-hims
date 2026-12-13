import { useCallback, useEffect, useState } from 'react';
import { ApiError } from '../../api/http';
import type { Me } from '../../api/types';
import {
  type DischargeMedication, type DischargeSummary, FREQUENCIES, type FinalDiagnosis, type Frequency, type Procedure, ROUTES,
  type Route, type Sections, ward,
} from '../../api/ward';
import { MISSING_LABEL, cleanSections, missingForSign, sectionProblems, startingSections } from '../../emr/ward';
import { Badge, when } from '../ui';

interface Props {
  admissionId: string;
  doctor: boolean;
  me: Me | null;
  onError(error: unknown): void;
  onDone(text: string): void;
}

/**
 * The structured discharge summary. A doctor drafts it (final diagnoses, hospital course,
 * procedures, condition, discharge medicines, follow-up), then signs it: it is stored as a signed
 * DISCHARGE_SUMMARY note and never changes again — a correction is a new signed amendment.
 */
export function DischargeSummaryPanel({ admissionId, doctor, me, onError, onDone }: Props) {
  const [summary, setSummary] = useState<DischargeSummary | null>(null);
  /** The sections being edited, and the draft version they were loaded from (none for a new draft). */
  const [editing, setEditing] = useState<{ sections: Sections; version?: number } | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const s = await ward.summary(admissionId);
      setSummary(s);
      return s;
    } catch (error) {
      onError(error);
      return null;
    }
  }, [admissionId, onError]);
  useEffect(() => {
    void load();
  }, [load]);

  const current = summary?.current;
  const myDraft = current?.status === 'DRAFT' && Boolean(me?.staffId) && current.authorId === me?.staffId;
  useEffect(() => {
    // My open draft opens straight into the editor.
    if (doctor && myDraft && current && !editing) setEditing({ sections: current.sections, version: current.version });
  }, [doctor, myDraft, current, editing]);

  const handle = async (error: unknown) => {
    if (error instanceof ApiError && error.code === 'STALE_SUMMARY') {
      setProblems(['The summary was changed elsewhere and has been reloaded. Re-apply your changes.']);
      setEditing(null);
      await load();
    } else if (error instanceof ApiError && error.code === 'SUMMARY_INCOMPLETE') {
      const missing = (error.problem?.missing as string[] | undefined) ?? [];
      setProblems(missing.length ? missing.map((m) => MISSING_LABEL[m] ?? m) : [error.message]);
    } else if (error instanceof ApiError && [400, 409, 422, 428].includes(error.status)) {
      setProblems([error.message]);
    } else {
      onError(error);
    }
  };
  const save = async (): Promise<DischargeSummary | null> => {
    if (!editing) return null;
    const found = sectionProblems(editing.sections);
    setProblems(found);
    if (found.length > 0) return null;
    const saved = await ward.saveSummary(admissionId, cleanSections(editing.sections), editing.version);
    setSummary(saved);
    setEditing({ sections: saved.current!.sections, version: saved.current!.version });
    return saved;
  };
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      await handle(error);
    } finally {
      setBusy(false);
    }
  };

  if (!summary) return <p className="text-slate-400">Loading the discharge summary…</p>;

  return (
    <section aria-label="Discharge summary" className="rounded border border-slate-200 bg-white p-2">
      <div className="mb-1 flex items-center gap-2">
        <h3 className="section-title">Discharge summary</h3>
        {current && <Badge tone={current.status === 'SIGNED' ? 'emerald' : 'amber'}>{current.status === 'SIGNED' ? 'Signed' : 'Draft'}</Badge>}
        {current?.amendsNoteId && <Badge tone="indigo">Amendment</Badge>}
        {current && <span className="text-[11px] text-slate-500">{current.author} · {when(current.signedAt ?? current.createdAt)}</span>}
        {current?.status === 'SIGNED' && !editing && (
          <button type="button" className="btn-ghost ml-auto h-6" onClick={() => printSummary(current.content)}>Print</button>
        )}
      </div>

      {editing ? (
        <SummaryEditor sections={editing.sections} suggestions={summary.suggestions} busy={busy}
          onChange={(sections) => setEditing((cur) => (cur ? { ...cur, sections } : cur))} />
      ) : current ? (
        <pre className="max-h-96 overflow-y-auto whitespace-pre-wrap rounded bg-slate-50 p-2 font-sans text-[12px]">{current.content}</pre>
      ) : (
        <p className="text-[12px] text-slate-500">No discharge summary yet.</p>
      )}

      {problems.length > 0 && <ul role="alert" className="mt-1 text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}

      {doctor && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {!editing && !current && (
            <button type="button" className="btn-primary" onClick={() => { setProblems([]); setEditing({ sections: startingSections(summary.suggestions) }); }}>
              Write discharge summary
            </button>
          )}
          {!editing && current?.status === 'SIGNED' && (
            <button type="button" className="btn-secondary" onClick={() => { setProblems([]); setEditing({ sections: current.sections }); }}>Amend</button>
          )}
          {!editing && current?.status === 'DRAFT' && !myDraft && (
            <span className="text-[12px] text-slate-500">Draft by {current.author}: only they can edit or sign it.</span>
          )}
          {editing && (
            <>
              {missingForSign(editing.sections).length > 0 && (
                <span className="text-[11px] text-slate-500">To sign: {missingForSign(editing.sections).map((m) => MISSING_LABEL[m]?.toLowerCase() ?? m).join('; ')}</span>
              )}
              {!myDraft && <button type="button" className="btn-ghost ml-auto" disabled={busy} onClick={() => { setEditing(null); setProblems([]); }}>Discard</button>}
              <button type="button" className={`btn-secondary ${myDraft ? 'ml-auto' : ''}`} disabled={busy}
                onClick={() => void run(async () => { if (await save()) onDone('Discharge summary draft saved'); })}>
                Save draft
              </button>
              <button type="button" className="btn-primary" disabled={busy}
                onClick={() => void run(async () => {
                  const missing = missingForSign(editing.sections);
                  if (missing.length > 0) {
                    setProblems(missing.map((m) => MISSING_LABEL[m] ?? m));
                    return;
                  }
                  const saved = await save();
                  if (!saved?.current) return;
                  const signed = await ward.signSummary(admissionId, saved.current.version);
                  setSummary(signed);
                  setEditing(null);
                  setProblems([]);
                  onDone('Discharge summary signed');
                })}>
                Sign summary
              </button>
            </>
          )}
        </div>
      )}
      {summary.history.length > 1 && (
        <details className="mt-2 text-[11px] text-slate-500">
          <summary>History ({summary.history.length})</summary>
          <ul>{summary.history.map((h) => (
            <li key={h.noteId}>{h.status === 'SIGNED' ? 'Signed' : 'Draft'}{h.amendsNoteId ? ' amendment' : ''} · {h.author} · {when(h.signedAt ?? h.createdAt)}{h.enteredInError ? ' · entered in error' : ''}</li>
          ))}</ul>
        </details>
      )}
    </section>
  );
}

function printSummary(content: string) {
  const w = window.open('', '_blank', 'width=800,height=900');
  if (!w) return;
  const pre = w.document.createElement('pre');
  pre.style.cssText = 'font: 13px/1.5 system-ui, sans-serif; white-space: pre-wrap; margin: 24px;';
  pre.textContent = content;
  w.document.title = 'Discharge summary';
  w.document.body.appendChild(pre);
  w.print();
}

function SummaryEditor({ sections: s, suggestions, busy, onChange }: {
  sections: Sections;
  suggestions: DischargeSummary['suggestions'];
  busy: boolean;
  onChange(sections: Sections): void;
}) {
  const set = (patch: Partial<Sections>) => onChange({ ...s, ...patch });
  const setDx = (i: number, patch: Partial<FinalDiagnosis>) => set({ finalDiagnoses: s.finalDiagnoses.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
  const setPx = (i: number, patch: Partial<Procedure>) => set({ procedures: s.procedures.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  const setRx = (i: number, patch: Partial<DischargeMedication>) => set({ dischargeMedications: s.dischargeMedications.map((m, j) => (j === i ? { ...m, ...patch } : m)) });
  const unusedDx = suggestions.diagnoses.filter((d) => !s.finalDiagnoses.some((x) => x.description === d.description));
  const unusedRx = suggestions.medications.filter((m) => !s.dischargeMedications.some((x) => x.drugText === m.drugText));

  return (
    <div className="space-y-2 text-[12px]">
      <fieldset disabled={busy}>
        <legend className="text-[11px] font-semibold text-slate-600">Final diagnoses</legend>
        <table className="w-full">
          <thead><tr><th className="th">Diagnosis</th><th className="th w-24">ICD-10</th><th className="th w-16">Primary</th><th /></tr></thead>
          <tbody>
            {s.finalDiagnoses.map((d, i) => (
              <tr key={i}>
                <td className="td"><input aria-label={`Diagnosis ${i + 1}`} className="field" maxLength={500} value={d.description} onChange={(e) => setDx(i, { description: e.target.value })} /></td>
                <td className="td"><input aria-label={`ICD-10 ${i + 1}`} className="field font-mono uppercase" maxLength={8} value={d.icd10Code ?? ''} onChange={(e) => setDx(i, { icd10Code: e.target.value })} /></td>
                <td className="td text-center"><input type="radio" name="primary-dx" aria-label={`Primary diagnosis ${i + 1}`} checked={d.primary}
                  onChange={() => set({ finalDiagnoses: s.finalDiagnoses.map((x, j) => ({ ...x, primary: j === i })) })} /></td>
                <td className="td"><button type="button" className="btn-ghost h-6" aria-label={`Remove diagnosis ${i + 1}`} onClick={() => set({ finalDiagnoses: s.finalDiagnoses.filter((_, j) => j !== i) })}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="mt-1 flex flex-wrap gap-1">
          <button type="button" className="btn-ghost h-6" onClick={() => set({ finalDiagnoses: [...s.finalDiagnoses, { description: '', primary: s.finalDiagnoses.length === 0 }] })}>+ Diagnosis</button>
          {unusedDx.map((d) => (
            <button key={d.description} type="button" className="btn h-6 border border-dashed border-slate-300 text-slate-600"
              onClick={() => set({ finalDiagnoses: [...s.finalDiagnoses, { ...d, primary: s.finalDiagnoses.length === 0 }] })}>
              + {d.description}{d.icd10Code ? ` (${d.icd10Code})` : ''}
            </button>
          ))}
        </div>
      </fieldset>

      <label className="block text-[11px] font-semibold text-slate-600">Hospital course
        <textarea className="field h-24 py-1 font-normal" maxLength={20000} disabled={busy} value={s.hospitalCourse ?? ''} onChange={(e) => set({ hospitalCourse: e.target.value })}
          placeholder="Presentation, investigations, treatment and response during the stay" />
      </label>

      <fieldset disabled={busy}>
        <legend className="text-[11px] font-semibold text-slate-600">Procedures</legend>
        {s.procedures.map((p, i) => (
          <div key={i} className="mb-1 grid grid-cols-[1fr_8.5rem_1fr_auto] gap-1">
            <input aria-label={`Procedure ${i + 1}`} className="field" maxLength={300} value={p.name} onChange={(e) => setPx(i, { name: e.target.value })} />
            <input aria-label={`Procedure ${i + 1} date`} type="date" className="field" value={p.performedOn ?? ''} onChange={(e) => setPx(i, { performedOn: e.target.value })} />
            <input aria-label={`Procedure ${i + 1} notes`} className="field" maxLength={500} placeholder="Notes" value={p.notes ?? ''} onChange={(e) => setPx(i, { notes: e.target.value })} />
            <button type="button" className="btn-ghost h-7" aria-label={`Remove procedure ${i + 1}`} onClick={() => set({ procedures: s.procedures.filter((_, j) => j !== i) })}>×</button>
          </div>
        ))}
        <button type="button" className="btn-ghost h-6" onClick={() => set({ procedures: [...s.procedures, { name: '' }] })}>+ Procedure</button>
      </fieldset>

      <label className="block text-[11px] font-semibold text-slate-600">Condition at discharge
        <input className="field font-normal" maxLength={500} disabled={busy} value={s.conditionAtDischarge ?? ''} onChange={(e) => set({ conditionAtDischarge: e.target.value })} placeholder="e.g. Afebrile, ambulant, tolerating oral diet" />
      </label>

      <fieldset disabled={busy}>
        <legend className="text-[11px] font-semibold text-slate-600">Discharge medications</legend>
        {s.dischargeMedications.length > 0 && (
          <table className="w-full">
            <thead><tr><th className="th">Medicine</th><th className="th w-20">Dose</th><th className="th w-24">Route</th><th className="th w-20">Freq</th><th className="th w-12">Days</th><th className="th">Instructions</th><th /></tr></thead>
            <tbody>
              {s.dischargeMedications.map((m, i) => (
                <tr key={i}>
                  <td className="td"><input aria-label={`Discharge medicine ${i + 1}`} className="field" maxLength={200} value={m.drugText} onChange={(e) => setRx(i, { drugText: e.target.value })} /></td>
                  <td className="td"><input aria-label={`Discharge dose ${i + 1}`} className="field" maxLength={40} value={m.dose ?? ''} onChange={(e) => setRx(i, { dose: e.target.value })} /></td>
                  <td className="td"><select aria-label={`Discharge route ${i + 1}`} className="field" value={m.route ?? ''} onChange={(e) => setRx(i, { route: (e.target.value || undefined) as Route | undefined })}>
                    <option value="" />{ROUTES.map((r) => <option key={r} value={r}>{r}</option>)}</select></td>
                  <td className="td"><select aria-label={`Discharge frequency ${i + 1}`} className="field" value={m.frequency ?? ''} onChange={(e) => setRx(i, { frequency: (e.target.value || undefined) as Frequency | undefined })}>
                    <option value="" />{FREQUENCIES.map((f) => <option key={f} value={f}>{f}</option>)}</select></td>
                  <td className="td"><input aria-label={`Discharge days ${i + 1}`} className="field" inputMode="numeric" value={m.durationDays ?? ''}
                    onChange={(e) => setRx(i, { durationDays: e.target.value.trim() ? Number(e.target.value) : undefined })} /></td>
                  <td className="td"><input aria-label={`Discharge instructions ${i + 1}`} className="field" maxLength={300} value={m.instructions ?? ''} onChange={(e) => setRx(i, { instructions: e.target.value })} /></td>
                  <td className="td"><button type="button" className="btn-ghost h-6" aria-label={`Remove discharge medicine ${i + 1}`} onClick={() => set({ dischargeMedications: s.dischargeMedications.filter((_, j) => j !== i) })}>×</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="mt-1 flex flex-wrap gap-1">
          <button type="button" className="btn-ghost h-6" onClick={() => set({ dischargeMedications: [...s.dischargeMedications, { drugText: '', route: 'ORAL' }] })}>+ Medicine</button>
          {unusedRx.map((m) => (
            <button key={m.drugText} type="button" className="btn h-6 border border-dashed border-slate-300 text-slate-600"
              onClick={() => set({ dischargeMedications: [...s.dischargeMedications, { ...m }] })}>+ {m.drugText}</button>
          ))}
        </div>
      </fieldset>

      <div className="grid grid-cols-[1fr_9rem] gap-2">
        <label className="block text-[11px] font-semibold text-slate-600">Follow-up advice
          <textarea className="field h-16 py-1 font-normal" maxLength={4000} disabled={busy} value={s.followUpAdvice ?? ''} onChange={(e) => set({ followUpAdvice: e.target.value })}
            placeholder="Diet, activity, warning signs, when to return" />
        </label>
        <label className="block text-[11px] font-semibold text-slate-600">Review on
          <input type="date" className="field font-normal" disabled={busy} value={s.followUpDate ?? ''} onChange={(e) => set({ followUpDate: e.target.value || undefined })} />
        </label>
      </div>
    </div>
  );
}
