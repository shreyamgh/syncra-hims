import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Booking, BookingDetail, BookingView } from '../../api/ot';
import type { Session } from '../../auth/session';
import { OtDesk, istInstant } from './OtDesk';

const session = (subject: string, ...roles: string[]): Session => ({ token: 't', subject, roles, expiresAt: Date.now() + 3_600_000 });
const SURGEON = session('dr.rao', 'DOCTOR');
const NURSE = session('sr.mary', 'NURSE');

interface Call { method: string; url: string; body?: Record<string, unknown> }
let calls: Call[];
let detail: BookingDetail;
const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url);

function booking(patch: Partial<Booking>): Booking {
  return {
    id: 'b1', number: 'OTB/26-27/000007', theatreCode: 'OT-1', theatreName: 'Operation Theatre 1 (Major)', admissionId: 'adm-1',
    admissionNumber: 'ADM/26-27/000031', patientId: 'p1', uhid: 'SYNC-20261201-0004', patientName: 'Kavya Iyer', gender: 'F', bedCode: 'GFW-04',
    procedure: 'Laparoscopic cholecystectomy', laterality: 'NA', priority: 'ELECTIVE', surgeonId: 's1', surgeon: 'Dr Priya Nair',
    anaesthetistId: 'a1', anaesthetist: 'Dr Farhan Qureshi', plannedAnaesthesia: 'GA', scheduledStart: '2026-12-15T03:30:00Z',
    scheduledEnd: '2026-12-15T05:30:00Z', status: 'SCHEDULED', anaesthesiaSigned: false, intraopSigned: false, version: 0, ...patch,
  };
}
const view = (b: Booking, pacClears = false): BookingView => ({ booking: b, ageYears: 46, pacClears });

function mockGateway() {
  calls = [];
  detail = { summary: view(booking({})), pacs: [], amendments: [], consumables: [] };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
    if (url === '/api/v1/ot/theatres') {
      return json([{ id: 't1', code: 'OT-1', name: 'Operation Theatre 1 (Major)', active: true }, { id: 't2', code: 'OT-2', name: 'Operation Theatre 2 (Major / Minor)', active: true }]);
    }
    if (url === '/api/v1/ot/doctors') return json([{ id: 's1', name: 'Dr Priya Nair', department: 'General Surgery' }, { id: 'a1', name: 'Dr Farhan Qureshi', department: 'Anaesthesiology' }]);
    if (url === '/api/v1/ot/consumables') return json([{ code: 'CNS-SUT', name: 'Suture Pack' }]);
    if (url.startsWith('/api/v1/ot/bookings?date=')) return json([detail.summary]);
    if (url === '/api/v1/ot/bookings/b1' && method === 'GET') return json(detail);
    if (url === '/api/v1/ot/bookings/b1/pac') {
      detail = { ...detail, summary: { ...detail.summary, pacClears: true, booking: { ...detail.summary.booking, pacOutcome: 'FIT', pacValidUntil: '2026-12-21' } },
        pacs: [{ id: 'pac1', assessedBy: 'Dr Farhan Qureshi', assessedAt: '2026-12-14T05:00:00Z', ...body, validUntil: '2026-12-21' }] };
      return json(detail, 201);
    }
    if (url === '/api/v1/ot/bookings/b1/start') {
      detail = { ...detail, summary: { ...detail.summary, booking: { ...detail.summary.booking, status: 'IN_PROGRESS', wheelsInAt: '2026-12-15T03:35:00Z', version: 1 } } };
      return json(detail);
    }
    if (url === '/api/v1/ipd/admissions') {
      return json([{ admissionId: 'adm-2', admissionNumber: 'ADM/26-27/000040', encounterId: 'e2', uhid: 'SYNC-20261210-0002', patientName: 'Ravi Shankar',
        gender: 'M', departmentCode: 'ORTH', departmentName: 'Orthopaedics', admittingDoctor: { id: 's1', name: 'Dr Priya Nair' }, admissionType: 'ELECTIVE',
        status: 'ADMITTED', admittedAt: '2026-12-13T05:00:00Z', currentBed: { bedCode: 'GMW-07', wardCode: 'GMW', wardName: 'General Ward - Male', bedCategory: 'GENERAL', assignedAt: '2026-12-13T05:00:00Z' } }]);
    }
    if (url === '/api/v1/ot/bookings' && method === 'POST') {
      return json({ code: 'SLOT_UNAVAILABLE', detail: 'Operation Theatre 1 (Major) is booked from 15 Dec 09:00 to 11:00 (OTB/26-27/000007)' }, 409);
    }
    return json({ detail: `unexpected ${method} ${url}` }, 404);
  }));
}

beforeEach(mockGateway);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('OT desk', () => {
  it('shows the day by theatre, and holds surgery back until the anaesthetist clears the patient', async () => {
    const user = userEvent.setup();
    render(<OtDesk session={SURGEON} />);
    const ot1 = await screen.findByRole('table', { name: 'Operation Theatre 1 (Major)' });
    const row = await within(ot1).findByRole('row', { name: 'OTB/26-27/000007 Kavya Iyer' });
    expect(row).toHaveTextContent('09:00–11:00');
    expect(row).toHaveTextContent('pending');
    expect(within(screen.getByRole('table', { name: 'Operation Theatre 2 (Major / Minor)' })).getByText('Free all day.')).toBeInTheDocument();

    await user.click(row);
    const panel = await screen.findByRole('region', { name: 'Surgery' });
    expect(within(panel).getByRole('button', { name: 'Wheels in (start surgery)' })).toBeDisabled();
    expect(panel).toHaveTextContent('Waiting for a valid pre-anaesthesia clearance.');

    // Clearing needs allergies, investigations and consent.
    const pac = within(panel).getByRole('form', { name: 'Record the PAC' });
    await user.selectOptions(within(pac).getByRole('combobox', { name: 'ASA class' }), '2');
    await user.click(within(pac).getByRole('button', { name: 'Record PAC' }));
    expect(within(pac).getByRole('alert')).toHaveTextContent('review allergies and investigations, and take anaesthesia consent');
    expect(sent('POST', '/api/v1/ot/bookings/b1/pac')).toHaveLength(0);
    await user.click(within(pac).getByRole('checkbox', { name: 'Allergies reviewed' }));
    await user.click(within(pac).getByRole('checkbox', { name: 'Investigations reviewed' }));
    await user.click(within(pac).getByRole('checkbox', { name: 'Anaesthesia consent taken' }));
    await user.click(within(pac).getByRole('button', { name: 'Record PAC' }));
    await waitFor(() => expect(sent('POST', '/api/v1/ot/bookings/b1/pac')).toHaveLength(1));
    expect(sent('POST', '/api/v1/ot/bookings/b1/pac')[0]!.body).toMatchObject({
      asaClass: 2, allergiesReviewed: true, investigationsReviewed: true, consentObtained: true, plannedAnaesthesia: 'GA', outcome: 'FIT', validDays: 7,
    });

    const cleared = await screen.findByRole('region', { name: 'Surgery' });
    await waitFor(() => expect(within(cleared).getByRole('button', { name: 'Wheels in (start surgery)' })).toBeEnabled());
    await user.click(within(cleared).getByRole('button', { name: 'Wheels in (start surgery)' }));
    await waitFor(() => expect(sent('POST', '/api/v1/ot/bookings/b1/start')).toHaveLength(1));
    expect(await screen.findByRole('form', { name: 'Intra-operative record' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Wheels out (close surgery)' })).toBeDisabled();
  });

  it('gives the OT nurse the floor actions but not the PAC or the theatre records', async () => {
    detail = { ...detail, summary: view(booking({ status: 'IN_PROGRESS', wheelsInAt: '2026-12-15T03:35:00Z', pacOutcome: 'FIT' }), true) };
    const user = userEvent.setup();
    render(<OtDesk session={NURSE} />);
    await user.click(await screen.findByRole('row', { name: 'OTB/26-27/000007 Kavya Iyer' }));
    const panel = await screen.findByRole('region', { name: 'Surgery' });
    expect(within(panel).getByRole('button', { name: 'Incision now' })).toBeInTheDocument();
    expect(within(panel).getByRole('combobox', { name: 'Consumable' })).toBeInTheDocument();
    expect(within(panel).queryByRole('form', { name: 'Record the PAC' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('form', { name: 'Intra-operative record' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('form', { name: 'Anaesthesia record' })).not.toBeInTheDocument();
  });

  it('books a slot for an admitted patient and shows the clash the theatre reports', async () => {
    const user = userEvent.setup();
    render(<OtDesk session={NURSE} />);
    await user.click(screen.getByRole('tab', { name: 'Book a slot' }));
    const form = await screen.findByRole('form', { name: 'Book an OT slot' });
    await user.click(within(form).getByRole('button', { name: 'Book slot' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('Choose the admitted patient');
    await within(form).findByRole('option', { name: /Ravi Shankar · SYNC-20261210-0002 · ADM\/26-27\/000040 · GMW-07/ });
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Admitted patient' }), 'adm-2');
    await user.type(within(form).getByRole('textbox', { name: 'Procedure' }), 'ORIF right distal radius');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Side' }), 'RIGHT');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Surgeon' }), 's1');
    fireEvent.change(within(form).getByLabelText('Start'), { target: { value: '2026-12-15T09:30' } });
    await user.clear(within(form).getByRole('textbox', { name: 'Minutes' }));
    await user.type(within(form).getByRole('textbox', { name: 'Minutes' }), '90');
    await user.click(within(form).getByRole('button', { name: 'Book slot' }));
    await waitFor(() => expect(sent('POST', '/api/v1/ot/bookings')).toHaveLength(1));
    expect(sent('POST', '/api/v1/ot/bookings')[0]!.body).toEqual({
      admissionId: 'adm-2', theatreCode: 'OT-1', procedure: 'ORIF right distal radius', laterality: 'RIGHT', priority: 'ELECTIVE',
      surgeonId: 's1', plannedAnaesthesia: 'GA', start: '2026-12-15T04:00:00.000Z', durationMinutes: 90,
    });
    expect(await within(form).findByRole('alert')).toHaveTextContent('Operation Theatre 1 (Major) is booked from 15 Dec 09:00 to 11:00');
  });

  it('reads a slot typed in hospital time as an instant', () => {
    expect(istInstant('2026-12-15T09:30')).toBe('2026-12-15T04:00:00.000Z');
  });
});
