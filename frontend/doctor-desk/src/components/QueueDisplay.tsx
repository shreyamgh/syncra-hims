import { useCallback, useEffect, useRef, useState } from 'react';
import { endpoints } from '../api/endpoints';
import type { Department, Queue, Visit } from '../api/types';
import type { Session } from '../auth/session';

export const DISPLAY_REFRESH_MS = 10_000;
const VIEW_ROLES = ['RECEPTIONIST', 'NURSE', 'DOCTOR', 'BILLING_CLERK', 'ADMINISTRATOR'];
const WAITING_SHOWN = 24;

const clock = (d: Date) => d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const stamp = (d: Date) => d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Kolkata' });

/** Only what may be shown in a public waiting area: token numbers, the doctor, and that a token has priority. */
export interface BoardToken {
  token: number;
  doctor?: string;
  priority: boolean;
}

export interface Board {
  calling: BoardToken[];
  withDoctor: BoardToken[];
  waiting: BoardToken[];
}

const toToken = (v: Visit): BoardToken => ({ token: v.tokenNumber, doctor: v.doctor?.name, priority: v.priority !== 'NORMAL' });

/**
 * The queue reduced to what the waiting area may see. Names, UHIDs, ages and the reason for
 * priority (pregnancy, disability…) are dropped here, before anything is rendered.
 */
export function toBoard(queue: Queue): Board {
  const calling = queue.visits.filter((v) => v.queueStatus === 'CALLED')
    .sort((a, b) => Date.parse(b.calledAt ?? b.registeredAt) - Date.parse(a.calledAt ?? a.registeredAt));
  return {
    calling: calling.map(toToken),
    withDoctor: queue.visits.filter((v) => v.queueStatus === 'IN_CONSULTATION').map(toToken),
    // The server sends waiting tokens in calling order: emergencies, priority groups, then by token.
    waiting: queue.visits.filter((v) => v.queueStatus === 'WAITING').map(toToken),
  };
}

function Token({ t, size }: { t: BoardToken; size: 'xl' | 'lg' | 'md' }) {
  return (
    <span className={`relative inline-flex items-baseline font-mono font-bold tabular-nums ${size === 'xl' ? 'text-8xl' : size === 'lg' ? 'text-6xl' : 'text-5xl'}`}>
      {t.token}
      {t.priority && <span aria-label="priority" className="ml-1 text-3xl text-amber-300">★</span>}
    </span>
  );
}

/**
 * The OPD waiting-area board (/queue-display?department=GMED): a full-screen, high-contrast view of
 * the tokens being called and those waiting, refreshed every 10 seconds. Open it on the waiting-area
 * screen from a front-office or nursing sign-in.
 */
export function QueueDisplay({ session }: { session: Session }) {
  const [department, setDepartment] = useState(() => new URLSearchParams(window.location.search).get('department') ?? '');
  const [departments, setDepartments] = useState<Department[]>([]);
  const [name, setName] = useState('');
  const [board, setBoard] = useState<Board | null>(null);
  const [fresh, setFresh] = useState<Set<number>>(new Set());
  const [updated, setUpdated] = useState<Date | null>(null);
  const [offline, setOffline] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [fullscreen, setFullscreen] = useState(false);
  const previous = useRef<Set<number> | null>(null);
  const allowed = VIEW_ROLES.some((r) => session.roles.includes(r));

  useEffect(() => {
    if (!department && allowed) endpoints.departments().then(setDepartments, () => setDepartments([]));
  }, [department, allowed]);

  const load = useCallback(async () => {
    try {
      const queue = await endpoints.queue(department);
      const next = toBoard(queue);
      const calledNow = new Set(next.calling.map((t) => t.token));
      // Tokens called since the last refresh are highlighted (none on the first load).
      setFresh(previous.current ? new Set([...calledNow].filter((t) => !previous.current!.has(t))) : new Set());
      previous.current = calledNow;
      setName(queue.departmentName);
      setBoard(next);
      setUpdated(new Date());
      setOffline(false);
    } catch {
      setOffline(true); // keep showing the last board
    }
  }, [department]);

  useEffect(() => {
    if (!department || !allowed) return undefined;
    void load();
    const timer = window.setInterval(() => void load(), DISPLAY_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [department, allowed, load]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('fullscreenchange', onChange);
    };
  }, []);

  const pick = (code: string) => {
    setDepartment(code);
    window.history.replaceState(null, '', `/queue-display?department=${encodeURIComponent(code)}`);
  };

  if (!allowed) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-950 p-8 text-center text-2xl text-white">
        This display needs a front-office, nursing or doctor sign-in.
      </main>
    );
  }

  if (!department) {
    return (
      <main aria-label="Choose a department" className="flex min-h-screen flex-col items-center justify-center gap-6 bg-slate-950 p-8 text-white">
        <h1 className="text-4xl font-semibold">Which department is this screen for?</h1>
        <div className="flex max-w-4xl flex-wrap justify-center gap-3">
          {departments.map((d) => (
            <button key={d.code} type="button" className="rounded-lg border border-slate-600 px-6 py-4 text-2xl hover:bg-slate-800" onClick={() => pick(d.code)}>
              {d.name}
            </button>
          ))}
        </div>
      </main>
    );
  }

  return (
    <main aria-label="Queue display" className="flex min-h-screen flex-col gap-6 bg-slate-950 p-8 text-white">
      <header className="flex items-end gap-6 border-b border-slate-700 pb-4">
        <h1 className="text-5xl font-semibold">{name || department}</h1>
        <span className="text-2xl text-slate-400">OPD queue</span>
        <span className="ml-auto text-5xl font-semibold tabular-nums" aria-label="Time">{clock(now)}</span>
      </header>

      <div className="grid flex-1 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-8">
        <div className="flex flex-col gap-8">
          <section aria-label="Now calling" aria-live="polite" className="rounded-2xl bg-amber-400 p-6 text-slate-950">
            <h2 className="mb-4 text-3xl font-semibold uppercase tracking-wide">Now calling</h2>
            {board === null ? <p className="text-3xl">Loading…</p> : board.calling.length === 0 ? (
              <p className="text-3xl">Please wait for your token number.</p>
            ) : (
              <ul className="flex flex-wrap gap-x-12 gap-y-4">
                {board.calling.map((t) => (
                  <li key={t.token} aria-label={`Token ${t.token}${t.doctor ? `, ${t.doctor}` : ''}`}
                    className={`flex flex-col ${fresh.has(t.token) ? 'animate-pulse' : ''}`}>
                    <Token t={t} size="xl" />
                    {t.doctor && <span className="text-2xl font-medium">{t.doctor}</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label="With the doctor">
            <h2 className="mb-3 text-2xl font-semibold text-slate-300">With the doctor</h2>
            <ul className="flex flex-wrap gap-x-10 gap-y-3">
              {board?.withDoctor.map((t) => (
                <li key={t.token} className="flex flex-col"><Token t={t} size="md" />{t.doctor && <span className="text-xl text-slate-400">{t.doctor}</span>}</li>
              ))}
              {board && board.withDoctor.length === 0 && <li className="text-2xl text-slate-500">—</li>}
            </ul>
          </section>
        </div>

        <section aria-label="Waiting" className="rounded-2xl border border-slate-700 p-6">
          <h2 className="mb-4 text-3xl font-semibold">Next in line</h2>
          {board && board.waiting.length === 0 && <p className="text-2xl text-slate-500">Nobody waiting.</p>}
          <ol className="grid grid-cols-3 gap-x-8 gap-y-4">
            {board?.waiting.slice(0, WAITING_SHOWN).map((t) => <li key={t.token}><Token t={t} size="lg" /></li>)}
          </ol>
          {board && board.waiting.length > WAITING_SHOWN && (
            <p className="mt-4 text-2xl text-slate-400">and {board.waiting.length - WAITING_SHOWN} more</p>
          )}
        </section>
      </div>

      <footer className="flex items-center gap-6 border-t border-slate-700 pt-4 text-xl text-slate-400">
        <span><span className="text-amber-300">★</span> Priority: emergencies, senior citizens, pregnant women, the differently abled and children under 5 are called first.</span>
        <span className="ml-auto" role="status">{offline ? 'Reconnecting…' : updated ? `Updated ${stamp(updated)}` : ''}</span>
        {!fullscreen && (
          <button type="button" className="rounded border border-slate-600 px-3 py-1 text-lg text-slate-200 hover:bg-slate-800"
            onClick={() => void document.documentElement.requestFullscreen?.().catch(() => undefined)}>Full screen</button>
        )}
      </footer>
    </main>
  );
}
