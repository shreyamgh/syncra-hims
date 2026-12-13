import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Indent } from '../../api/ward';
import type { Session } from '../../auth/session';
import { PharmacyDesk } from '../pharmacy/PharmacyDesk';
import { IndentsPanel } from './IndentsPanel';

interface Call { method: string; url: string; body?: Record<string, unknown> }
let calls: Call[];
let shortOnce: boolean;
const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url);

const SENT: Indent = {
  id: 'ind-1', number: 'IND/26-27/000004', wardCode: 'GMW', wardName: 'General Male Ward', bedCode: 'GMW-01', admissionId: 'adm-1',
  admissionNumber: 'ADM/26-27/000011', uhid: 'SYNC-20261201-0001', patientName: 'Ravi Kumar', store: 'DISPENSARY', storeName: 'OPD pharmacy',
  priority: 'STAT', status: 'SUBMITTED', raisedBy: 'Asha Rao', createdAt: '2026-12-12T03:00:00Z', submittedAt: '2026-12-12T03:01:00Z', version: 1,
  lines: [
    { id: 'l1', lineNo: 1, itemType: 'DRUG', drugId: 'pcm', drugCode: 'PCM-650', itemText: 'Dolo 650', unit: 'tablet', requested: 10 },
    { id: 'l2', lineNo: 2, itemType: 'CONSUMABLE', itemText: 'IV cannula 22G', unit: 'piece', requested: 2 },
  ],
};
const DRAFT: Indent = { ...SENT, id: 'ind-2', number: 'IND/26-27/000005', status: 'DRAFT', priority: 'ROUTINE', submittedAt: undefined, version: 0 };

beforeEach(() => {
  calls = [];
  shortOnce = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
    if (url === '/api/v1/pharmacy/indents/ind-1/issue') {
      if (shortOnce) {
        shortOnce = false;
        return json({ status: 409, code: 'INSUFFICIENT_STOCK', detail: 'Dolo 650: only 6 in date at OPD pharmacy', available: 6 }, 409);
      }
      return json({ ...SENT, status: 'ISSUED', issuedBy: 'Nandini Shetty', issuedAt: '2026-12-12T03:30:00Z', version: 2,
        lines: SENT.lines.map((l, i) => ({ ...l, issued: (body?.lines as { quantity: number }[])[i]!.quantity })) });
    }
    if (url === '/api/v1/pharmacy/indents/ind-1/cancel') return json({ ...SENT, status: 'CANCELLED', cancelReason: body?.reason, version: 2 });
    if (url.startsWith('/api/v1/pharmacy/indents')) return json([SENT, DRAFT]);
    if (url === '/api/v1/pharmacy/drugs') return json([]);
    if (url === '/api/v1/pharmacy/prescriptions') return json([]);
    return json({ detail: `unexpected ${method} ${url}` }, 404);
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const pharmacy = () => render(<IndentsPanel mode="pharmacy" canRaise={false} canCancel canIssue onError={vi.fn()} onDone={vi.fn()} />);

describe('Ward indents at the pharmacy', () => {
  it('issues a sent indent, lowering a quantity when the stock is short', async () => {
    const user = userEvent.setup();
    pharmacy();
    await user.click(await screen.findByText('IND/26-27/000004'));
    const detail = screen.getByRole('complementary', { name: 'Indent detail' });
    expect(detail).toHaveTextContent('Ravi Kumar');
    expect(within(detail).getByLabelText('Issue Dolo 650')).toHaveValue('10');

    await user.clear(within(detail).getByLabelText('Issue Dolo 650'));
    await user.type(within(detail).getByLabelText('Issue Dolo 650'), '12');
    await user.click(within(detail).getByRole('button', { name: 'Issue' }));
    expect(within(detail).getByRole('alert')).toHaveTextContent('Dolo 650: the ward asked for 10');

    await user.clear(within(detail).getByLabelText('Issue Dolo 650'));
    await user.type(within(detail).getByLabelText('Issue Dolo 650'), '10');
    await user.click(within(detail).getByRole('button', { name: 'Issue' }));
    expect(await within(detail).findByRole('alert')).toHaveTextContent('only 6 in date');

    await user.clear(within(detail).getByLabelText('Issue Dolo 650'));
    await user.type(within(detail).getByLabelText('Issue Dolo 650'), '6');
    await user.click(within(detail).getByRole('button', { name: 'Issue' }));
    await waitFor(() => expect(sent('POST', '/api/v1/pharmacy/indents/ind-1/issue')).toHaveLength(2));
    expect(sent('POST', '/api/v1/pharmacy/indents/ind-1/issue')[1]!.body).toEqual({ lines: [{ lineId: 'l1', quantity: 6 }, { lineId: 'l2', quantity: 2 }] });
  });

  it('declines a sent indent with a reason, and leaves the ward its drafts', async () => {
    const user = userEvent.setup();
    pharmacy();
    await user.click(await screen.findByText('IND/26-27/000005'));
    let detail = screen.getByRole('complementary', { name: 'Indent detail' });
    expect(within(detail).queryByRole('button', { name: 'Decline' })).not.toBeInTheDocument();
    expect(within(detail).queryByRole('button', { name: 'Issue' })).not.toBeInTheDocument();

    await user.click(screen.getByText('IND/26-27/000004'));
    detail = screen.getByRole('complementary', { name: 'Indent detail' });
    await user.click(within(detail).getByRole('button', { name: 'Decline' }));
    expect(within(detail).getByRole('button', { name: 'Cancel indent' })).toBeDisabled();
    await user.type(within(detail).getByLabelText('Reason for cancelling'), 'Not stocked: substitute with Calpol');
    await user.click(within(detail).getByRole('button', { name: 'Cancel indent' }));
    await waitFor(() => expect(sent('POST', '/api/v1/pharmacy/indents/ind-1/cancel')[0]?.body).toEqual({ reason: 'Not stocked: substitute with Calpol' }));
  });

  it('is a tab of the pharmacy desk', async () => {
    const session: Session = { token: 't', subject: 'dev.pharmacist', roles: ['PHARMACIST'], expiresAt: Date.now() + 3_600_000 };
    const user = userEvent.setup();
    render(<PharmacyDesk session={session} />);
    await user.click(screen.getByRole('tab', { name: 'Ward indents' }));
    expect(await screen.findByText('IND/26-27/000004')).toBeInTheDocument();
    await waitFor(() => expect(calls.some((c) => c.url === '/api/v1/pharmacy/indents?status=SUBMITTED')).toBe(true));
  });
});
