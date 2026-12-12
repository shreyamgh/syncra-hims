import { useCallback, useEffect, useRef, useState } from 'react';
import { endpoints } from '../../api/endpoints';
import { type QueueAction, frontOffice } from '../../api/frontoffice';
import type { Department, Queue, QueueStatus, Visit } from '../../api/types';
import { PRIORITY_LABEL } from '../../emr/frontoffice';
import { Badge, label } from '../ui';

const REFRESH_MS = 15_000;
const DEPARTMENT_KEY = 'syncra.front.queueDepartment';

/** What the desk may do to a token in each state (the doctor starts and finishes consultations). */
export const ACTIONS: Record<QueueStatus, QueueAction[]> = {
  WAITING: ['call', 'hold', 'no-show', 'cancel'],
  CALLED: ['requeue', 'hold', 'no-show', 'cancel'],
  ON_HOLD: ['requeue', 'call', 'cancel'],
  IN_CONSULTATION: [],
  COMPLETED: [],
  NO_SHOW: [],
  CANCELLED: [],
};

const ACTION: Record<QueueAction, { label: string; key: string; confirm?: string; done: string }> = {
  call: { label: 'Call', key: 'c', done: 'called' },
  requeue: { label: 'Back to queue', key: 'r', done: 'put back in the queue' },
  hold: { label: 'Hold', key: 'h', done: 'put on hold' },
  'no-show': { label: 'No-show', key: 'n', confirm: 'Mark token #{n} as not present? It leaves today’s queue.', done: 'marked no-show' },
  cancel: { label: 'Cancel', key: 'x', confirm: 'Cancel token #{n}? It cannot be undone.', done: 'cancelled' },
};

const STATUS_TONE: Partial<Record<QueueStatus, 'emerald' | 'amber' | 'indigo' | 'slate' | 'red'>> = {
  CALLED: 'indigo', IN_CONSULTATION: 'emerald', ON_HOLD: 'amber', NO_SHOW: 'slate', CANCELLED: 'slate', COMPLETED: 'slate',
};

function storedDepartment(): string {
  try {
    return localStorage.getItem(DEPARTMENT_KEY) ?? '';
  } catch {
    return '';
  }
}

const minutesSince = (iso: string, now: number) => Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));

/**
 * The day's OPD queue for one department, in board order (with the doctor, called, waiting by
 * priority, on hold, then finished). Keyboard: ↑/↓ choose a token, then C call, R back to queue,
 * H hold, N no-show, X cancel; Alt+N calls the next token.
 */
export function OpdQueuePanel({ canAct = true, onError, onDone }: { canAct?: boolean; onError(error: unknown): void; onDone(text: string): void }) {
  const [departments, setDepartments] = useState<Department[]>([]);
  const [department, setDepartment] = useState(storedDepartment);
  const [queue, setQueue] = useState<Queue | null>(null);
  const [showFinished, setShowFinished] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const table = useRef<HTMLTableElement>(null);

  useEffect(() => {
    endpoints.departments().then((list) => {
      setDepartments(list);
      setDepartment((current) => current || list[0]?.code || '');
    }, onError);
  }, [onError]);

  const load = useCallback(async () => {
    if (!department) return;
    try {
      setQueue(await frontOffice.queue(department));
      setNow(Date.now());
    } catch (error) {
      onError(error);
    }
  }, [department, onError]);

  useEffect(() => {
    setQueue(null);
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const choose = (code: string) => {
    setDepartment(code);
    setSelected(null);
    try {
      localStorage.setItem(DEPARTMENT_KEY, code);
    } catch {
      // per-browser convenience only
    }
  };

  const finished = (v: Visit) => ['COMPLETED', 'NO_SHOW', 'CANCELLED'].includes(v.queueStatus);
  const shown = (queue?.visits ?? []).filter((v) => showFinished || !finished(v));

  const act = async (visit: Visit, action: QueueAction) => {
    const spec = ACTION[action];
    if (spec.confirm && !window.confirm(spec.confirm.replace('{n}', String(visit.tokenNumber)))) return;
    setBusy(true);
    try {
      await frontOffice.queueAction(visit.visitId, action);
      onDone(`Token #${visit.tokenNumber} ${spec.done}.`);
      await load();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const callNext = async () => {
    setBusy(true);
    try {
      const called = await frontOffice.callNext(department);
      onDone(`Token #${called.tokenNumber} called.`);
      setSelected(called.visitId);
      await load();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const keys = (e: React.KeyboardEvent) => {
    if (!canAct) return;
    if (e.altKey && e.code === 'KeyN') {
      e.preventDefault();
      if (!busy && department) void callNext();
      return;
    }
    if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement || !shown.length) return;
    const index = shown.findIndex((v) => v.visitId === selected);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? Math.min(shown.length - 1, index + 1) : Math.max(0, index - 1);
      setSelected(shown[next]!.visitId);
      return;
    }
    const visit = shown[index];
    if (!visit || busy || e.altKey || e.ctrlKey || e.metaKey) return;
    const action = ACTIONS[visit.queueStatus].find((a) => ACTION[a].key === e.key.toLowerCase());
    if (action) {
      e.preventDefault();
      void act(visit, action);
    }
  };

  const counts = queue?.counts ?? {};
  return (
    <section aria-label="OPD queue" className="flex min-h-0 flex-1 flex-col bg-white" onKeyDown={keys}>
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-2">
        <select aria-label="Department" className="field h-7 w-56" value={department} onChange={(e) => choose(e.target.value)}>
          {departments.map((d) => <option key={d.code} value={d.code}>{d.name}</option>)}
        </select>
        <span className="flex gap-3 text-[12px] text-slate-600" aria-label="Queue counts">
          <span>Waiting <b>{counts.WAITING ?? 0}</b></span>
          <span>Called <b>{counts.CALLED ?? 0}</b></span>
          <span>With doctor <b>{counts.IN_CONSULTATION ?? 0}</b></span>
          <span>On hold <b>{counts.ON_HOLD ?? 0}</b></span>
          <span>Done <b>{counts.COMPLETED ?? 0}</b></span>
        </span>
        <label className="ml-auto flex items-center gap-1 text-[12px]">
          <input type="checkbox" checked={showFinished} onChange={(e) => setShowFinished(e.target.checked)} /> Show finished
        </label>
        <button type="button" className="btn-ghost h-7" disabled={!department}
          onClick={() => window.open(`/queue-display?department=${encodeURIComponent(department)}`, `syncra-queue-${department}`)}>
          Open waiting-area display
        </button>
        {canAct && (
          <button type="button" className="btn-primary h-7" disabled={busy || !department} title="Call next (Alt+N)" onClick={() => void callNext()}>
            Call next
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <table ref={table} tabIndex={0} className="w-full border-collapse outline-none" aria-label="Tokens">
          <thead className="sticky top-0 bg-white">
            <tr className="border-b border-slate-200">
              <th className="th w-16">Token</th><th className="th">Patient</th><th className="th w-20">Age / sex</th>
              <th className="th w-36">Priority</th><th className="th w-40">Doctor</th><th className="th w-32">Status</th>
              <th className="th w-16 text-right">Wait</th><th className="th w-72" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {queue === null && <tr><td colSpan={8} className="td py-2 text-slate-400">Loading…</td></tr>}
            {queue && shown.length === 0 && <tr><td colSpan={8} className="td py-2 text-slate-400">No tokens.</td></tr>}
            {shown.map((v) => (
              <tr key={v.visitId} aria-label={`Token ${v.tokenNumber}`} aria-selected={selected === v.visitId}
                className={`cursor-pointer ${selected === v.visitId ? 'bg-indigo-50' : 'hover:bg-slate-50'} ${finished(v) ? 'text-slate-400' : ''}`}
                onClick={() => { setSelected(v.visitId); table.current?.focus(); }}>
                <td className="td font-mono text-[15px] font-bold">{v.tokenNumber}</td>
                <td className="td"><span className="font-medium">{v.patientName}</span> <span className="font-mono text-[11px] text-slate-500">{v.uhid}</span></td>
                <td className="td text-[12px]">{v.ageYears ?? '?'} / {v.gender}</td>
                <td className="td">{v.priority !== 'NORMAL' ? <Badge tone={v.priority === 'EMERGENCY' ? 'red' : 'amber'}>{PRIORITY_LABEL[v.priority]}</Badge> : <span className="text-[12px] text-slate-400">Normal</span>}</td>
                <td className="td text-[12px]">{v.doctor?.name ?? '—'}</td>
                <td className="td"><Badge tone={STATUS_TONE[v.queueStatus] ?? 'slate'}>{label(v.queueStatus)}</Badge></td>
                <td className="td text-right text-[12px] tabular-nums">{v.queueStatus === 'WAITING' ? `${minutesSince(v.registeredAt, now)}m` : ''}</td>
                <td className="td">
                  <div className="flex justify-end gap-1">
                    {canAct && ACTIONS[v.queueStatus].map((a) => (
                      <button key={a} type="button" disabled={busy} title={`${ACTION[a].label} (${ACTION[a].key.toUpperCase()})`}
                        className={`h-6 ${a === 'call' ? 'btn-primary' : a === 'cancel' || a === 'no-show' ? 'btn-ghost text-red-700' : 'btn-secondary'}`}
                        onClick={(e) => { e.stopPropagation(); void act(v, a); }}>{ACTION[a].label}</button>
                    ))}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
