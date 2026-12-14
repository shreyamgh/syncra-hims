import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErVisit, MlcDetail, VisitDetail, VisitView } from '../../api/emergency';
import type { Session } from '../../auth/session';
import { EmergencyDesk } from './EmergencyDesk';

const session = (subject: string, ...roles: string[]): Session => ({ token: 't', subject, roles, expiresAt: Date.now() + 3_600_000 });
const DOCTOR = session('dr.emer', 'DOCTOR');
const RECEPTION = session('dev.reception', 'RECEPTIONIST');

interface Call { method: string; url: string; body?: Record<string, unknown> }
let calls: Call[];
let visits: VisitView[];
let mlc: MlcDetail | null;
const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url);

function visit(patch: Partial<ErVisit>): ErVisit {
  return {
    id: 'v1', number: 'ERV/26-27/000021', encounterId: 'e1', patientId: 'p1', uhid: 'SYNC-20261214-0007', patientName: 'Unknown Male', gender: 'M',
    unidentified: true, arrivedAt: new Date(Date.now() - 12 * 60_000).toISOString(), arrivalMode: 'AMBULANCE', broughtByName: '108 ambulance',
    registeredUnidentified: true, identificationNote: 'Male, about 35, tattoo on right forearm', chiefComplaint: 'RTA, head injury',
    status: 'WAITING', version: 0, ...patch,
  };
}
const detailOf = (v: VisitView): VisitDetail => ({ summary: v, triages: v.visit.triageCategory
  ? [{ id: 't1', category: v.visit.triageCategory, gcsEye: 2, gcsVerbal: 3, gcsMotor: 5, gcsTotal: 10, reason: 'GCS 10', assessedBy: 'Sr Mary', assessedAt: new Date().toISOString() }] : [] });

function mockGateway() {
  calls = [];
  mlc = null;
  visits = [
    { visit: visit({}), ageYears: 35, waitingMinutes: 12 },
    { visit: visit({ id: 'v2', number: 'ERV/26-27/000020', patientName: 'Lata Desai', gender: 'F', unidentified: false, registeredUnidentified: false,
      identificationNote: undefined, uhid: 'SYNC-20250101-0042', triageCategory: 'GREEN', triagedAt: new Date().toISOString(), chiefComplaint: 'Sprained ankle' }), ageYears: 52, waitingMinutes: 40 },
  ];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
    let m: RegExpMatchArray | null;
    if (url === '/api/v1/emergency/board') return json(visits);
    if (url === '/api/v1/emergency/visits' && method === 'POST') {
      const created: VisitView = { visit: visit({ id: 'v3', number: 'ERV/26-27/000022', identificationNote: body.identificationNote, chiefComplaint: body.chiefComplaint }), waitingMinutes: 0 };
      visits = [...visits, created];
      return json(detailOf(created), 201);
    }
    if ((m = url.match(/^\/api\/v1\/emergency\/visits\/(v\d)$/))) return json(detailOf(visits.find((v) => v.visit.id === m![1])!));
    if ((m = url.match(/^\/api\/v1\/emergency\/visits\/(v\d)\/triage$/))) {
      visits = visits.map((v) => (v.visit.id === m![1] ? { ...v, visit: { ...v.visit, triageCategory: body.category, gcs: 10, version: v.visit.version + 1 } } : v));
      return json(detailOf(visits.find((v) => v.visit.id === m![1])!));
    }
    if ((m = url.match(/^\/api\/v1\/emergency\/visits\/(v\d)\/mlc$/))) {
      mlc = { mlc: { id: 'mlc-1', number: 'MLC/26-27/000005', visitId: m[1]!, erNumber: 'ERV/26-27/000021', uhid: 'SYNC-20261214-0007', patientName: 'Unknown Male',
        examiningDoctorId: 'd1', examiningDoctor: 'Dr Emer', examinedAt: new Date().toISOString(), status: 'DRAFT', ...body },
      injuries: (body.injuries as MlcDetail['injuries']).map((i, n) => ({ ...i, injuryNo: n + 1 })), amendments: [] };
      visits = visits.map((v) => (v.visit.id === m![1] ? { ...v, visit: { ...v.visit, mlcId: 'mlc-1', mlcNumber: 'MLC/26-27/000005', mlcStatus: 'DRAFT' } } : v));
      return json(mlc, 201);
    }
    if (url === '/api/v1/emergency/mlc/mlc-1' && method === 'GET') return json(mlc);
    if (url === '/api/v1/emergency/mlc/mlc-1/sign') {
      return json({ code: 'POLICE_NOT_INFORMED', detail: 'Record when and to whom the police were informed before signing' }, 422);
    }
    if (url === '/api/v1/emergency/mlc?from=2026-11-14&to=2026-12-14' || url.startsWith('/api/v1/emergency/mlc?')) return json([]);
    if (url.startsWith('/api/v1/emergency/visits?date=')) return json(visits);
    return json({ detail: `unexpected ${method} ${url}` }, 404);
  }));
}

beforeEach(mockGateway);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Casualty desk', () => {
  it('registers an unidentified arrival with a description, which the front desk cannot triage', async () => {
    const user = userEvent.setup();
    render(<EmergencyDesk session={RECEPTION} />);
    const form = screen.getByRole('form', { name: 'Register an arrival' });
    expect(within(form).getByRole('radio', { name: 'Unidentified' })).toBeChecked();
    await user.click(within(form).getByRole('button', { name: 'Register arrival' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('Describe the patient');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Gender' }), 'M');
    await user.type(within(form).getByRole('textbox', { name: 'Age (approx.)' }), '30');
    await user.type(within(form).getByRole('textbox', { name: 'Description (for identification)' }), 'Male, about 30, red T-shirt');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Arrived by' }), 'POLICE');
    await user.type(within(form).getByRole('textbox', { name: 'Brought by' }), 'PC Shinde, Kothrud PS');
    await user.type(within(form).getByRole('textbox', { name: 'Chief complaint' }), 'Found unconscious');
    await user.click(within(form).getByRole('button', { name: 'Register arrival' }));
    await waitFor(() => expect(sent('POST', '/api/v1/emergency/visits')).toHaveLength(1));
    expect(sent('POST', '/api/v1/emergency/visits')[0]!.body).toEqual({
      gender: 'M', ageYears: 30, unidentified: true, identificationNote: 'Male, about 30, red T-shirt', arrivalMode: 'POLICE',
      broughtByName: 'PC Shinde, Kothrud PS', chiefComplaint: 'Found unconscious',
    });
    const panel = await screen.findByRole('region', { name: 'Patient in casualty' });
    expect(panel).toHaveTextContent('Description: Male, about 30, red T-shirt');
    expect(within(panel).queryByRole('form', { name: 'Triage the patient' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('region', { name: 'Disposition' })).not.toBeInTheDocument();
    expect(within(panel).getByRole('region', { name: 'Identify the patient' })).toBeInTheDocument();
    // The front desk does not open the MLC register.
    expect(screen.queryByRole('tab', { name: 'MLC register' })).not.toBeInTheDocument();
  });

  it('triages with GCS, then opens a medico-legal case that cannot be signed before the police are informed', async () => {
    const user = userEvent.setup();
    render(<EmergencyDesk session={DOCTOR} />);
    const board = await screen.findByRole('table', { name: 'In casualty now' });
    const row = within(board).getByRole('row', { name: 'ERV/26-27/000021 Unknown Male' });
    expect(row).toHaveTextContent('Not triaged');
    await user.click(row);
    const panel = await screen.findByRole('region', { name: 'Patient in casualty' });
    expect(within(panel).getByRole('button', { name: 'Admit to a bed' })).toBeDisabled();

    const triage = within(panel).getByRole('form', { name: 'Triage the patient' });
    await user.selectOptions(within(triage).getByRole('combobox', { name: 'GCS E' }), '2');
    await user.click(within(triage).getByRole('radio', { name: 'RED' }));
    await user.type(within(triage).getByRole('textbox', { name: 'Key findings' }), 'GCS 10, scalp laceration');
    await user.click(within(triage).getByRole('button', { name: 'Triage' }));
    expect(within(triage).getByRole('alert')).toHaveTextContent('Record all three GCS components or none');
    await user.selectOptions(within(triage).getByRole('combobox', { name: 'V' }), '3');
    await user.selectOptions(within(triage).getByRole('combobox', { name: 'M' }), '5');
    await user.click(within(triage).getByRole('button', { name: 'Triage' }));
    await waitFor(() => expect(sent('POST', '/api/v1/emergency/visits/v1/triage')).toHaveLength(1));
    expect(sent('POST', '/api/v1/emergency/visits/v1/triage')[0]!.body).toEqual({ category: 'RED', reason: 'GCS 10, scalp laceration', gcsEye: 2, gcsVerbal: 3, gcsMotor: 5 });
    const triaged = await screen.findByRole('region', { name: 'Patient in casualty' });
    await waitFor(() => expect(within(triaged).getByRole('button', { name: 'Admit to a bed' })).toBeEnabled());

    await user.click(within(triaged).getByRole('button', { name: 'Open medico-legal case (MLC)…' }));
    const form = within(triaged).getByRole('form', { name: 'Medico-legal case' });
    expect(within(form).getByRole('textbox', { name: 'Brought by (name)' })).toHaveValue('108 ambulance');
    await user.click(within(form).getByRole('button', { name: 'Open MLC' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('The police station with jurisdiction');
    await user.type(within(form).getByRole('textbox', { name: 'Police station' }), 'Shivajinagar PS');
    await user.type(within(form).getByRole('textbox', { name: 'Injury 1 site' }), 'Left parietal scalp');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Injury 1 type' }), 'LACERATION');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Injury 1 weapon' }), 'BLUNT');
    await user.click(within(form).getByRole('button', { name: 'Open MLC' }));
    await waitFor(() => expect(sent('POST', '/api/v1/emergency/visits/v1/mlc')).toHaveLength(1));
    expect(sent('POST', '/api/v1/emergency/visits/v1/mlc')[0]!.body).toMatchObject({
      caseType: 'ROAD_ACCIDENT', broughtByName: '108 ambulance', policeStation: 'Shivajinagar PS',
      injuries: [{ injuryType: 'LACERATION', bodySite: 'Left parietal scalp', weapon: 'BLUNT', nature: 'PENDING' }],
    });
    const opened = await screen.findByRole('region', { name: 'Medico-legal case' });
    expect(opened).toHaveTextContent('MLC/26-27/000005');
    expect(opened).toHaveTextContent('not yet informed');
    await user.click(within(opened).getByRole('button', { name: 'Sign MLC' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Record when and to whom the police were informed before signing');
  });

  it('shows the MLC register to clinical staff', async () => {
    const user = userEvent.setup();
    render(<EmergencyDesk session={DOCTOR} />);
    await user.click(screen.getByRole('tab', { name: 'MLC register' }));
    expect(await screen.findByText('No medico-legal cases in this period.')).toBeInTheDocument();
    expect(calls.some((c) => c.url.startsWith('/api/v1/emergency/mlc?from='))).toBe(true);
  });
});
