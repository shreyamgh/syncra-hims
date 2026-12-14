import { useState } from 'react';
import {
  OUTCOME_LABEL, SEVERITY_TONE, type TeleConfig, type TeleDetail, type TeleOutcome, type TeleView, downloadDocument,
} from '../../api/teleconsult';
import type { Department } from '../../api/types';
import { Badge, when } from '../ui';
import { VideoCall } from './VideoCall';

/** The doctor's m-Consultation queue: emergencies first, then urgent, then by waiting time. */
export function TeleQueuePanel({ departments, department, onDepartmentChange, queue, selectedId, onTake, busy, locked }: {
  departments: Department[];
  department: string;
  onDepartmentChange(code: string): void;
  queue: TeleView[] | null;
  selectedId: string | null;
  onTake(view: TeleView): void;
  busy: boolean;
  locked: boolean;
}) {
  const waiting = queue?.filter((v) => v.request.status === 'WAITING').length ?? 0;
  return (
    <aside className="flex min-h-0 flex-1 flex-col bg-white" aria-label="m-Consultation queue">
      <div className="flex items-center gap-2 border-b border-slate-200 p-2">
        <select aria-label="Department" className="field w-auto min-w-0 flex-1" value={department}
          onChange={(e) => onDepartmentChange(e.target.value)} disabled={locked}>
          <option value="">All departments</option>
          {departments.map((d) => <option key={d.code} value={d.code}>{d.name}</option>)}
        </select>
        <span className="text-[11px] text-slate-500">Waiting <b className="text-slate-800">{waiting}</b></span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* Fixed layout: a long complaint is truncated instead of pushing severity and wait off the panel. */}
        <table className="w-full table-fixed border-collapse">
          <thead className="sticky top-0 bg-slate-50">
            <tr><th className="th">Patient</th><th className="th w-24">Severity</th><th className="th w-12 text-right">Wait</th></tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {queue?.map((view) => {
              const r = view.request;
              const selected = r.id === selectedId;
              return (
                <tr key={r.id} aria-selected={selected} onClick={() => !locked && !busy && onTake(view)}
                  className={`cursor-pointer ${selected ? 'bg-indigo-50' : 'hover:bg-slate-50'} ${locked && !selected ? 'opacity-60' : ''}`}>
                  <td className="td">
                    <div className="flex items-center gap-1">
                      <span className="truncate font-medium">{r.patientName}</span>
                      {r.status === 'IN_CALL' && <Badge tone="emerald">yours</Badge>}
                    </div>
                    <div className="truncate text-[11px] text-slate-500">{view.ageYears ?? '?'}{r.gender} · {r.chiefComplaint}</div>
                    <div className="text-[11px] text-slate-400">{r.source === 'HEALTH_WORKER' ? r.centreName : 'patient request'} · {r.departmentName}</div>
                  </td>
                  <td className="td">
                    <Badge tone={SEVERITY_TONE[r.severity]}>{r.severity.toLowerCase()}</Badge>
                    {r.redFlags > 0 && <div className="text-[11px] text-red-700">{r.redFlags} red flag{r.redFlags > 1 ? 's' : ''}</div>}
                  </td>
                  <td className="td text-right text-[11px] tabular-nums text-slate-500">{view.waitingMinutes}m</td>
                </tr>
              );
            })}
            {queue && queue.length === 0 && <tr><td colSpan={3} className="p-4 text-center text-slate-400">No m-Consultation requests waiting.</td></tr>}
          </tbody>
        </table>
      </div>
    </aside>
  );
}

/**
 * The consultation being held: who asked and why (the intake screening), the video call, and how it ends.
 * The prescription itself is written and signed in the consultation below, like any other.
 */
export function TeleHeader({ detail, config, busy, locked, onRelease, onComplete, onError }: {
  detail: TeleDetail;
  config: TeleConfig | null;
  busy: boolean;
  locked: boolean;
  onRelease(): void;
  onComplete(outcome: TeleOutcome, note: string): void;
  onError(e: unknown): void;
}) {
  const { request: r, ageYears, videoLink, documents } = detail.summary;
  const [outcome, setOutcome] = useState<TeleOutcome | ''>('');
  const [note, setNote] = useState('');
  const inCall = r.status === 'IN_CALL';
  const yes = detail.answers.filter((a) => a.answer);
  const noteNeeded = outcome === 'VISIT_HOSPITAL' || outcome === 'REFER_EMERGENCY';

  return (
    <section aria-label="m-Consultation" className="grid shrink-0 grid-cols-[1fr_22rem] gap-3 border-b border-slate-200 bg-slate-50 p-2 text-[12px]">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-semibold">{r.patientName}</h2>
          <span className="text-slate-500">{ageYears ?? '?'}{r.gender} · {r.uhid}</span>
          {r.provisional && <Badge tone="amber" title="Registered with minimal details for m-Consultation">provisional</Badge>}
          <Badge tone={SEVERITY_TONE[r.severity]}>{r.severity.toLowerCase()}</Badge>
          <span className="font-mono text-[11px] text-slate-500">{r.number}</span>
        </div>
        <p><b>Complaint:</b> {r.chiefComplaint}{r.symptomDays != null ? ` (${r.symptomDays} days)` : ''}</p>
        <p className={yes.some((a) => a.redFlag) ? 'text-red-700' : ''}>
          <b>Screening:</b> {yes.length === 0 ? 'nothing reported' : yes.map((a) => `${a.redFlag ? '⚑ ' : ''}${a.question.replace(/\?$/, '')}`).join('; ')}
        </p>
        <p className="text-slate-500">
          {r.source === 'HEALTH_WORKER' ? `${r.requestedByName}, ${r.centreName}` : `Patient request via ${r.requestedByName}`} · {when(r.requestedAt)} · call-back {r.contactMobile}
        </p>
        {r.outcome && <p><b>Outcome:</b> {OUTCOME_LABEL[r.outcome]}{r.outcomeNote ? ` — ${r.outcomeNote}` : ''}</p>}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {documents.map((d) => (
            <button key={d.id} type="button" className="btn-secondary h-6"
              onClick={() => void downloadDocument(r.id, d, `prescription-${r.uhid}.pdf`).catch(onError)}>
              Prescription PDF ({when(d.createdAt)})
            </button>
          ))}
          {inCall && (
            <>
              <select aria-label="Outcome" className="field h-6" value={outcome} disabled={busy || locked}
                onChange={(e) => setOutcome(e.target.value as TeleOutcome | '')}>
                <option value="">Outcome…</option>
                {(Object.keys(OUTCOME_LABEL) as TeleOutcome[]).map((o) => <option key={o} value={o}>{OUTCOME_LABEL[o]}</option>)}
              </select>
              {(noteNeeded || outcome === 'ADVICE_ONLY') && (
                <input aria-label="Outcome note" className="field h-6 min-w-0 flex-1" placeholder={noteNeeded ? 'Where and how soon' : 'Note (optional)'}
                  value={note} onChange={(e) => setNote(e.target.value)} />
              )}
              <button type="button" className="btn-primary h-6" disabled={busy || locked || !outcome || (noteNeeded && !note.trim())}
                onClick={() => outcome && onComplete(outcome, note.trim())}>
                Complete m-Consultation
              </button>
              <button type="button" className="btn-ghost h-6" disabled={busy || locked} onClick={onRelease} title="Back to the queue for later">
                Return to queue
              </button>
            </>
          )}
        </div>
      </div>
      {inCall && config ? (
        <VideoCall requestId={r.id} side="DOCTOR" iceServers={config.iceServers} videoLink={videoLink} active onError={onError} />
      ) : (
        <p className="self-center text-center text-slate-400">{r.status === 'COMPLETED' ? 'Completed' : ''}</p>
      )}
    </section>
  );
}
