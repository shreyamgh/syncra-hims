import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Queue, Visit } from '../api/types';
import type { Session } from '../auth/session';
import { DISPLAY_REFRESH_MS, QueueDisplay, toBoard } from './QueueDisplay';

const RECEPTION: Session = { token: 't', subject: 'dev.reception', roles: ['RECEPTIONIST'], expiresAt: Date.now() + 3_600_000 };

const visit = (n: number, patch: Partial<Visit>): Visit => ({
  visitId: `v${n}`, encounterId: `e${n}`, tokenNumber: n, visitDate: '2026-12-12', departmentCode: 'GMED', departmentName: 'General Medicine',
  uhid: `SYNC-20261212-00${String(n).padStart(2, '0')}`, patientName: `Secret Name ${n}`, gender: 'F', ageYears: 40 + n, visitType: 'NEW',
  priority: 'NORMAL', queueStatus: 'WAITING', registeredAt: '2026-12-12T04:00:00Z', ...patch,
});

let queue: Queue;
let polls: number;

beforeEach(() => {
  polls = 0;
  queue = {
    departmentCode: 'GMED', departmentName: 'General Medicine', date: '2026-12-12', counts: {},
    visits: [
      visit(6, { queueStatus: 'IN_CONSULTATION', doctor: { id: 'd1', name: 'Dr Anil Mehta' } }),
      visit(3, { queueStatus: 'CALLED', calledAt: '2026-12-12T04:20:00Z', doctor: { id: 'd2', name: 'Dr Kavita Rao' } }),
      visit(1, { priority: 'PREGNANT' }),
      visit(4, {}),
      visit(2, { queueStatus: 'ON_HOLD' }),
      visit(5, { queueStatus: 'COMPLETED' }),
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const json = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200 });
    if (url === '/api/v1/opd/queue?department=GMED') {
      polls++;
      return json(queue);
    }
    if (url === '/api/v1/opd/departments') return json([{ code: 'GMED', name: 'General Medicine' }, { code: 'PAED', name: 'Paediatrics' }]);
    return new Response(JSON.stringify({ detail: 'unexpected' }), { status: 404 });
  }));
  window.history.pushState({}, '', '/queue-display?department=GMED');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.pushState({}, '', '/');
});

describe('Queue display board', () => {
  it('keeps only token numbers, the doctor and a priority mark: no names, UHIDs, ages or why', () => {
    const board = toBoard(queue);
    expect(board.calling).toEqual([{ token: 3, doctor: 'Dr Kavita Rao', priority: false }]);
    expect(board.withDoctor).toEqual([{ token: 6, doctor: 'Dr Anil Mehta', priority: false }]);
    expect(board.waiting).toEqual([{ token: 1, doctor: undefined, priority: true }, { token: 4, doctor: undefined, priority: false }]);
    expect(JSON.stringify(board)).not.toMatch(/Secret|SYNC-|PREGNANT|ageYears/);
  });

  it('shows called and waiting tokens in calling order, high contrast, without personal details', async () => {
    render(<QueueDisplay session={RECEPTION} />);
    const calling = await screen.findByRole('region', { name: 'Now calling' });
    expect(await within(calling).findByRole('listitem', { name: 'Token 3, Dr Kavita Rao' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'General Medicine' })).toBeInTheDocument();
    const waiting = screen.getByRole('region', { name: 'Waiting' });
    expect(within(waiting).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['1★', '4']);
    expect(within(within(waiting).getAllByRole('listitem')[0]!).getByLabelText('priority')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'With the doctor' })).toHaveTextContent('6Dr Anil Mehta');
    expect(document.body.textContent).not.toMatch(/Secret Name|SYNC-20261212|Pregnant/);
    expect(screen.getByRole('main', { name: 'Queue display' })).toHaveClass('bg-slate-950');
  });

  it('refreshes every 10 seconds and highlights a newly called token', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<QueueDisplay session={RECEPTION} />);
    const calling = await screen.findByRole('region', { name: 'Now calling' });
    await within(calling).findByRole('listitem', { name: 'Token 3, Dr Kavita Rao' });
    expect(polls).toBe(1);

    queue = { ...queue, visits: queue.visits.map((v) => (v.tokenNumber === 1 ? { ...v, queueStatus: 'CALLED', calledAt: '2026-12-12T04:30:00Z' } : v)) };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DISPLAY_REFRESH_MS);
    });
    expect(polls).toBe(2);
    const fresh = await within(calling).findByRole('listitem', { name: 'Token 1' });
    expect(fresh).toHaveClass('animate-pulse');
    expect(within(calling).getByRole('listitem', { name: 'Token 3, Dr Kavita Rao' })).not.toHaveClass('animate-pulse');
    expect(within(screen.getByRole('region', { name: 'Waiting' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['4']);
  });

  it('asks which department when the address names none', async () => {
    window.history.pushState({}, '', '/queue-display');
    const user = userEvent.setup();
    render(<QueueDisplay session={RECEPTION} />);
    await user.click(await screen.findByRole('button', { name: 'General Medicine' }));
    expect(window.location.search).toBe('?department=GMED');
    expect(await screen.findByRole('region', { name: 'Now calling' })).toBeInTheDocument();
  });

  it('needs a sign-in that may see the queue', () => {
    render(<QueueDisplay session={{ ...RECEPTION, roles: ['PHARMACIST'] }} />);
    expect(screen.getByText('This display needs a front-office, nursing or doctor sign-in.')).toBeInTheDocument();
    expect(polls).toBe(0);
  });
});
