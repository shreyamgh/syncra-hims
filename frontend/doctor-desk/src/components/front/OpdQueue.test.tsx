import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Queue, Visit } from '../../api/types';
import { ACTIONS, OpdQueuePanel } from './OpdQueuePanel';

interface Call { method: string; url: string }
let calls: Call[];
const posted = (url: string) => calls.filter((c) => c.method === 'POST' && c.url === url);

const visit = (n: number, patch: Partial<Visit>): Visit => ({
  visitId: `v${n}`, encounterId: `e${n}`, tokenNumber: n, visitDate: '2026-12-12', departmentCode: 'GMED', departmentName: 'General Medicine',
  uhid: `SYNC-20261212-000${n}`, patientName: `Patient ${n}`, gender: 'F', ageYears: 40, visitType: 'NEW', priority: 'NORMAL',
  queueStatus: 'WAITING', registeredAt: '2026-12-12T04:00:00Z', ...patch,
});

// Board order, as the server sends it.
const QUEUE: Queue = {
  departmentCode: 'GMED', departmentName: 'General Medicine', date: '2026-12-12',
  counts: { WAITING: 2, CALLED: 1, IN_CONSULTATION: 1, ON_HOLD: 1, COMPLETED: 1 },
  visits: [
    visit(6, { queueStatus: 'IN_CONSULTATION', doctor: { id: 'd1', name: 'Dr Anil Mehta' } }),
    visit(3, { queueStatus: 'CALLED', calledAt: '2026-12-12T04:20:00Z' }),
    visit(1, { priority: 'SENIOR_CITIZEN', ageYears: 68 }),
    visit(4, {}),
    visit(2, { queueStatus: 'ON_HOLD' }),
    visit(5, { queueStatus: 'COMPLETED' }),
  ],
};

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ method, url });
    const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
    if (url === '/api/v1/opd/departments') return json([{ code: 'GMED', name: 'General Medicine' }, { code: 'PAED', name: 'Paediatrics' }]);
    if (url === '/api/v1/opd/queue?department=GMED') return json(QUEUE);
    if (url === '/api/v1/opd/queue?department=PAED') return json({ ...QUEUE, departmentCode: 'PAED', departmentName: 'Paediatrics', counts: {}, visits: [] });
    if (url === '/api/v1/opd/queue/GMED/call-next') return json(visit(1, { queueStatus: 'CALLED' }));
    const action = url.match(/^\/api\/v1\/opd\/visits\/(v\d)\/(call|hold|requeue|no-show|cancel)$/);
    if (action && method === 'POST') return json(visit(Number(action[1]!.slice(1)), {}));
    return json({ detail: `unexpected ${method} ${url}` }, 404);
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('OPD queue at the front desk', () => {
  it('offers only the moves each token can make', () => {
    expect(ACTIONS.WAITING).toEqual(['call', 'hold', 'no-show', 'cancel']);
    expect(ACTIONS.CALLED).toEqual(['requeue', 'hold', 'no-show', 'cancel']);
    expect(ACTIONS.ON_HOLD).toEqual(['requeue', 'call', 'cancel']);
    expect(ACTIONS.IN_CONSULTATION).toEqual([]);
  });

  it('shows the live queue in board order and calls, holds and puts back tokens', async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    render(<OpdQueuePanel onError={vi.fn()} onDone={onDone} />);
    const tokens = await screen.findByRole('table', { name: 'Tokens' });
    await within(tokens).findByRole('row', { name: 'Token 6' });
    expect(within(tokens).getAllByRole('row').slice(1).map((r) => r.getAttribute('aria-label'))).toEqual(['Token 6', 'Token 3', 'Token 1', 'Token 4', 'Token 2']);
    expect(screen.getByLabelText('Queue counts')).toHaveTextContent('Waiting 2');
    expect(within(within(tokens).getByRole('row', { name: 'Token 1' })).getByText('Senior citizen (60+)')).toBeInTheDocument();
    expect(within(within(tokens).getByRole('row', { name: 'Token 6' })).queryAllByRole('button')).toHaveLength(0);

    await user.click(within(within(tokens).getByRole('row', { name: 'Token 1' })).getByRole('button', { name: 'Call' }));
    await waitFor(() => expect(posted('/api/v1/opd/visits/v1/call')).toHaveLength(1));
    expect(onDone).toHaveBeenCalledWith('Token #1 called.');
    await user.click(within(within(tokens).getByRole('row', { name: 'Token 2' })).getByRole('button', { name: 'Back to queue' }));
    await waitFor(() => expect(posted('/api/v1/opd/visits/v2/requeue')).toHaveLength(1));

    // Finished tokens appear on request.
    await user.click(screen.getByRole('checkbox', { name: 'Show finished' }));
    expect(within(tokens).getByRole('row', { name: 'Token 5' })).toBeInTheDocument();
  });

  it('works from the keyboard, and asks before a no-show or a cancellation', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm');
    render(<OpdQueuePanel onError={vi.fn()} onDone={vi.fn()} />);
    const tokens = await screen.findByRole('table', { name: 'Tokens' });
    await user.click(await within(tokens).findByRole('row', { name: 'Token 4' }));
    await user.keyboard('h');
    await waitFor(() => expect(posted('/api/v1/opd/visits/v4/hold')).toHaveLength(1));

    await user.keyboard('{ArrowUp}');
    expect(within(tokens).getByRole('row', { name: 'Token 1' })).toHaveAttribute('aria-selected', 'true');
    confirm.mockReturnValueOnce(false);
    await user.keyboard('x');
    expect(confirm).toHaveBeenCalledWith('Cancel token #1? It cannot be undone.');
    expect(posted('/api/v1/opd/visits/v1/cancel')).toHaveLength(0);
    confirm.mockReturnValueOnce(true);
    await user.keyboard('n');
    await waitFor(() => expect(posted('/api/v1/opd/visits/v1/no-show')).toHaveLength(1));

    await user.keyboard('{Alt>}n{/Alt}');
    await waitFor(() => expect(posted('/api/v1/opd/queue/GMED/call-next')).toHaveLength(1));
  });

  it('switches department, remembers it, and opens the waiting-area display', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<OpdQueuePanel onError={vi.fn()} onDone={vi.fn()} />);
    await screen.findByRole('row', { name: 'Token 6' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Department' }), 'PAED');
    expect(await screen.findByText('No tokens.')).toBeInTheDocument();
    expect(localStorage.getItem('syncra.front.queueDepartment')).toBe('PAED');
    await user.click(screen.getByRole('button', { name: 'Open waiting-area display' }));
    expect(open).toHaveBeenCalledWith('/queue-display?department=PAED', 'syncra-queue-PAED');
  });

  it('is read-only for a billing clerk', async () => {
    render(<OpdQueuePanel canAct={false} onError={vi.fn()} onDone={vi.fn()} />);
    const tokens = await screen.findByRole('table', { name: 'Tokens' });
    await within(tokens).findByRole('row', { name: 'Token 1' });
    expect(within(tokens).queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Call next' })).not.toBeInTheDocument();
  });
});
