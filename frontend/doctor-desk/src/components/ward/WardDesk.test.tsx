import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission, BoardEntry } from '../../api/frontoffice';
import type { Mar } from '../../api/ward';
import type { Session } from '../../auth/session';
import { WardDesk } from './WardDesk';

const session = (subject: string, ...roles: string[]): Session => ({ token: 't', subject, roles, expiresAt: Date.now() + 3_600_000 });
const NURSE = session('dev.nurse', 'NURSE');
const DOCTOR = session('dev.doctor', 'DOCTOR');
const ADMIN = session('dev.admin', 'ADMINISTRATOR');

interface Call { method: string; url: string; body?: Record<string, unknown>; headers: Record<string, string> }
let calls: Call[];
const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url);

const BOARD: BoardEntry[] = [
  { wardCode: 'GMW', wardName: 'General Male Ward', wardType: 'GENERAL', bedCode: 'GMW-01', bedCategory: 'GENERAL', bedStatus: 'OCCUPIED',
    occupant: { admissionId: 'adm-1', admissionNumber: 'ADM/26-27/000011', uhid: 'SYNC-20261201-0001', patientName: 'Ravi Kumar', gender: 'M',
      ageYears: 54, admittedAt: '2026-12-10T05:00:00Z', admittingDoctor: 'Dr Anil Mehta' } },
  { wardCode: 'GMW', wardName: 'General Male Ward', wardType: 'GENERAL', bedCode: 'GMW-02', bedCategory: 'GENERAL', bedStatus: 'CLEANING' },
  { wardCode: 'GFW', wardName: 'General Female Ward', wardType: 'GENERAL', bedCode: 'GFW-01', bedCategory: 'GENERAL', bedStatus: 'AVAILABLE' },
  { wardCode: 'ICU', wardName: 'Intensive Care Unit', wardType: 'ICU', bedCode: 'ICU-01', bedCategory: 'ICU', bedStatus: 'MAINTENANCE' },
];

let admissionStatus = 'ADMITTED';
const admission = (): Admission => ({
  admissionId: 'adm-1', admissionNumber: 'ADM/26-27/000011', encounterId: 'enc-1', uhid: 'SYNC-20261201-0001', patientName: 'Ravi Kumar', gender: 'M',
  ageYears: 54, departmentCode: 'GMED', departmentName: 'General Medicine', admittingDoctor: { id: 'st-doc', name: 'Dr Anil Mehta' },
  admissionType: 'EMERGENCY', status: admissionStatus, admittedAt: '2026-12-10T05:00:00Z', provisionalDiagnosis: 'Community-acquired pneumonia',
  currentBed: { bedCode: 'GMW-01', wardCode: 'GMW', wardName: 'General Male Ward', bedCategory: 'GENERAL', assignedAt: '2026-12-10T05:00:00Z' },
});

const todayIst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const MAR: Mar = {
  admissionId: 'adm-1', admissionNumber: 'ADM/26-27/000011', encounterId: 'enc-1', patientId: 'p-1', stayOpen: true, date: todayIst,
  items: [{
    prescriptionItemId: 'pi-1', prescriptionId: 'rx-1', lineNo: 1, drugText: 'Inj Ceftriaxone 1 g', dose: '1 g', route: 'IV', frequency: 'BD',
    durationDays: 5, prescribedBy: 'Dr Anil Mehta', issuedAt: '2026-12-10T05:30:00Z', active: true, lastGivenAt: new Date(Date.now() - 3_600_000).toISOString(),
    administrations: [{ id: 'ad-1', prescriptionItemId: 'pi-1', status: 'GIVEN', administeredAt: new Date(Date.now() - 3_600_000).toISOString(), doseGiven: '1 g',
      administeredBy: 'Asha Rao', recordedBy: 'Asha Rao', recordedAt: new Date().toISOString(), enteredInError: false }],
  }],
};

const BRIEF = {
  admissionId: 'adm-1', admissionNumber: 'ADM/26-27/000011', encounterId: 'enc-1', patientId: 'p-1', uhid: 'SYNC-20261201-0001',
  patientName: 'Ravi Kumar', gender: 'M', ageYears: 54, departmentName: 'General Medicine', admittingDoctor: 'Dr Anil Mehta',
  admittedAt: '2026-12-10T05:00:00Z', status: 'ADMITTED',
};
const SUGGESTIONS = {
  diagnoses: [{ description: 'Community-acquired pneumonia', icd10Code: 'J18.9', primary: false }],
  medications: [{ drugText: 'Tab Amoxiclav 625 mg', dose: '1 tab', route: 'ORAL', frequency: 'BD', durationDays: 5 }],
};

function mockGateway() {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const json = (payload: unknown, status = 200) => new Response(payload === undefined ? null : JSON.stringify(payload), { status });
    const problem = (status: number, code: string, detail: string, extra: object = {}) => json({ status, code, detail, ...extra }, status);

    if (url === '/api/v1/ipd/beds') return json(BOARD);
    if (url === '/api/v1/ipd/admissions' && method === 'GET') return json([admission()]);
    if (url === '/api/v1/emr/me') {
      return json(currentRole === 'DOCTOR'
        ? { linked: true, staffId: 'st-doc', name: 'Dr Anil Mehta', staffRole: 'DOCTOR', doctor: true }
        : { linked: true, staffId: 'st-nurse', name: 'Asha Rao', staffRole: 'NURSE', doctor: false });
    }
    if (url === '/api/v1/emr/encounters/enc-1') {
      return json({ encounterId: 'enc-1', encounterType: 'IPD', status: 'IN_PROGRESS', patient: { id: 'p-1', uhid: 'SYNC-20261201-0001', name: 'Ravi Kumar', gender: 'M', ageYears: 54 },
        departmentCode: 'GMED', departmentName: 'General Medicine', vitalsHistory: [], complaints: [], prescriptions: [], allergies: [], notes: [] });
    }
    if (url === '/api/v1/emr/encounters/enc-1/vitals') {
      return json({ encounterId: 'enc-1', encounterType: 'IPD', status: 'IN_PROGRESS', patient: { id: 'p-1', uhid: 'SYNC-20261201-0001', name: 'Ravi Kumar', gender: 'M' },
        departmentCode: 'GMED', departmentName: 'General Medicine', complaints: [], prescriptions: [], allergies: [], notes: [],
        vitalsHistory: [{ id: 'v1', recordedAt: new Date().toISOString(), recordedBy: 'Asha Rao', temperatureC: 38.4, pulseBpm: 104, source: 'MANUAL' }] }, 201);
    }
    if (url === '/api/v1/emr/patients/SYNC-20261201-0001/allergies') return json([]);
    if (url.startsWith('/api/v1/ipd/admissions/adm-1/mar?date=')) return json(MAR);
    if (url === '/api/v1/ipd/admissions/adm-1/mar') {
      return problem(409, 'REPEAT_DOSE', 'Inj Ceftriaxone 1 g was given less than an hour ago. Chart again only if a second dose was really given.');
    }
    if (url === '/api/v1/ipd/admissions/adm-1/mar?confirmRepeat=true') {
      return json({ id: 'ad-2', prescriptionItemId: 'pi-1', status: 'GIVEN', administeredAt: new Date().toISOString(), administeredBy: 'Asha Rao',
        recordedBy: 'Asha Rao', recordedAt: new Date().toISOString(), enteredInError: false }, 201);
    }
    if (url === '/api/v1/ipd/admissions/adm-1/discharge-summary' && method === 'GET') {
      return json({ admission: BRIEF, history: [], suggestions: SUGGESTIONS, missing: [] });
    }
    if (url === '/api/v1/ipd/admissions/adm-1/discharge-summary' && method === 'PUT') {
      return json({ admission: BRIEF, history: [], suggestions: SUGGESTIONS, missing: [],
        current: { noteId: 'n-1', status: 'DRAFT', version: 0, authorId: 'st-doc', author: 'Dr Anil Mehta', createdAt: new Date().toISOString(), sections: body, content: 'DISCHARGE SUMMARY' } });
    }
    if (url === '/api/v1/ipd/admissions/adm-1/discharge-summary/sign') {
      return json({ admission: BRIEF, suggestions: SUGGESTIONS, missing: [],
        history: [{ noteId: 'n-1', status: 'SIGNED', author: 'Dr Anil Mehta', createdAt: new Date().toISOString(), signedAt: new Date().toISOString(), enteredInError: false }],
        current: { noteId: 'n-1', status: 'SIGNED', version: 1, authorId: 'st-doc', author: 'Dr Anil Mehta', createdAt: new Date().toISOString(), signedAt: new Date().toISOString(),
          sections: {}, content: 'DISCHARGE SUMMARY\n\nFinal diagnoses\n1. Community-acquired pneumonia (ICD-10 J18.9) - primary' } });
    }
    if (url.startsWith('/api/v1/ipd/beds/available')) {
      return json([{ bedCode: 'GMW-05', wardCode: 'GMW', wardName: 'General Male Ward', bedCategory: 'GENERAL', hasOxygen: true, hasMonitor: false, hasVentilator: false }]);
    }
    if (url === '/api/v1/ipd/admissions/adm-1/bed') {
      return problem(409, 'BED_UNAVAILABLE', 'Bed GFW-01 is in a female-only ward and cannot take a male patient');
    }
    if (url === '/api/v1/ipd/beds/GMW-02/status') return json({ bedCode: 'GMW-02', status: body?.status });
    if (url === '/api/v1/ipd/admissions/adm-1/discharge') return json({ ...admission(), status: body?.outcome === 'EXPIRED' ? 'EXPIRED' : 'DISCHARGED' });
    if (url === '/api/v1/opd/departments') return json([{ code: 'GMED', name: 'General Medicine' }]);
    if (url === '/api/v1/opd/departments/GMED/doctors') return json([{ id: 'st-doc', name: 'Dr Anil Mehta' }]);
    if (url.startsWith('/api/v1/patients?q=')) {
      return json([{ uhid: 'SYNC-20261201-0002', fullName: 'Meera Pillai', gender: 'F', ageYears: 34, abhaLinked: false, deceased: false, registeredOn: '2026-12-01' }]);
    }
    if (url === '/api/v1/ipd/admissions' && method === 'POST') {
      return json({ ...admission(), admissionId: 'adm-2', admissionNumber: 'ADM/26-27/000012', patientName: 'Meera Pillai',
        currentBed: { bedCode: body?.bedCode, wardCode: 'GFW', wardName: 'General Female Ward', bedCategory: 'GENERAL', assignedAt: new Date().toISOString() } }, 201);
    }
    if (url.startsWith('/api/v1/pharmacy/indents/items?q=')) {
      return json([{ drugId: 'pcm', code: 'PCM-650', name: 'Dolo 650', dosageForm: 'TABLET', unit: 'tablet', inPharmacy: 100, inMainStore: 500 }]);
    }
    if (url === '/api/v1/pharmacy/indents' && method === 'POST') {
      return json({ id: 'ind-1', number: 'IND/26-27/000001', wardCode: 'GMW', wardName: 'General Male Ward', bedCode: 'GMW-01', store: 'DISPENSARY',
        storeName: 'OPD pharmacy', priority: body?.priority, status: 'SUBMITTED', raisedBy: 'Asha Rao', createdAt: new Date().toISOString(), version: 1, lines: [] }, 201);
    }
    if (url.startsWith('/api/v1/pharmacy/indents')) return json([]);
    return problem(404, 'NOT_FOUND', `unexpected ${method} ${url}`);
  }));
}

let currentRole = 'NURSE';
beforeEach(() => {
  admissionStatus = 'ADMITTED';
  currentRole = 'NURSE';
  mockGateway();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const openBed = async (user: ReturnType<typeof userEvent.setup>, name: RegExp) => {
  await user.click(await screen.findByRole('button', { name }));
};

describe('Nursing station', () => {
  it('shows every ward with occupancy, the patient in each bed and the bed state', async () => {
    render(<WardDesk session={NURSE} />);
    const board = await screen.findByRole('region', { name: 'Ward board' });
    expect(await within(board).findByText('1 of 4 occupied · 1 free')).toBeInTheDocument();
    expect(within(board).getByRole('region', { name: 'General Male Ward' })).toHaveTextContent('1/2 occupied · 1 cleaning');
    const tile = within(board).getByRole('button', { name: 'Bed GMW-01: Ravi Kumar' });
    expect(tile).toHaveTextContent('SYNC-20261201-0001');
    expect(tile).toHaveTextContent('54/M');
    expect(tile).toHaveTextContent('ADM/26-27/000011');
    expect(tile).toHaveTextContent('Dr Anil Mehta');
    expect(within(board).getByRole('button', { name: 'Bed ICU-01: maintenance' })).toBeInTheDocument();

    // Filter to one ward, then search.
    await userEvent.click(within(board).getByRole('button', { name: 'ICU 0/1' }));
    expect(within(board).queryByRole('region', { name: 'General Male Ward' })).not.toBeInTheDocument();
    await userEvent.click(within(board).getByRole('button', { name: 'All wards' }));
    await userEvent.type(within(board).getByRole('searchbox', { name: 'Find a bed or patient' }), 'ravi');
    expect(within(board).queryByRole('region', { name: 'General Female Ward' })).not.toBeInTheDocument();
  });

  it('marks a cleaned bed available', async () => {
    const user = userEvent.setup();
    render(<WardDesk session={NURSE} />);
    await openBed(user, /Bed GMW-02/);
    const detail = screen.getByRole('complementary', { name: 'Bed detail' });
    expect(within(detail).getByRole('button', { name: 'Mark clean' })).toBeInTheDocument();
    expect(within(detail).queryByRole('button', { name: 'Reserve' })).not.toBeInTheDocument();
    await user.click(within(detail).getByRole('button', { name: 'Mark clean' }));
    await waitFor(() => expect(sent('PUT', '/api/v1/ipd/beds/GMW-02/status')[0]?.body).toEqual({ status: 'AVAILABLE' }));
    expect(await screen.findByText('Bed GMW-02: cleaning → available')).toBeInTheDocument();
  });

  it('admits a patient into a free bed, offering beds suitable for their gender and category', async () => {
    const user = userEvent.setup();
    render(<WardDesk session={NURSE} />);
    await openBed(user, /Bed GFW-01/);
    await user.click(screen.getByRole('button', { name: 'Admit a patient to GFW-01' }));
    const form = screen.getByRole('form', { name: 'Admit to this bed' });
    await user.type(within(form).getByLabelText('Patient (name, UHID or mobile)'), 'meera');
    await user.click(await within(form).findByRole('button', { name: /Meera Pillai/ }));
    await waitFor(() => expect(sent('GET', '/api/v1/ipd/beds/available?gender=F&category=GENERAL')).toHaveLength(1));
    await user.selectOptions(within(form).getByLabelText('Department'), 'GMED');
    await user.selectOptions(await within(form).findByLabelText('Admitting doctor'), await within(form).findByRole('option', { name: 'Dr Anil Mehta' }));
    // GFW-01 is not in the (mocked) suitable list: the desk warns before the server refuses.
    expect(within(form).getByRole('note')).toHaveTextContent('GFW-01 is not among the free general beds suitable for this patient');
    await user.click(within(form).getByRole('button', { name: 'Admit' }));
    await waitFor(() => expect(sent('POST', '/api/v1/ipd/admissions')[0]?.body).toMatchObject({
      uhid: 'SYNC-20261201-0002', departmentCode: 'GMED', admittingDoctorId: 'st-doc', bedCode: 'GFW-01', admissionType: 'EMERGENCY',
    }));
  });

  it('shows why a transfer was refused', async () => {
    const user = userEvent.setup();
    render(<WardDesk session={NURSE} />);
    await openBed(user, /Bed GMW-01/);
    await user.click(await screen.findByRole('button', { name: 'Transfer bed' }));
    const transfer = screen.getByRole('group', { name: 'Transfer' });
    await user.type(within(transfer).getByLabelText(/To bed/), 'gfw-01');
    await user.click(within(transfer).getByRole('button', { name: 'Move' }));
    expect(await within(transfer).findByRole('alert')).toHaveTextContent('female-only ward');
    expect(sent('POST', '/api/v1/ipd/admissions/adm-1/bed')[0]?.body).toEqual({ bedCode: 'GFW-01', reason: 'TRANSFER' });
  });

  it('records bedside vitals on the inpatient encounter', async () => {
    const user = userEvent.setup();
    render(<WardDesk session={NURSE} />);
    await openBed(user, /Bed GMW-01/);
    const vitals = await screen.findByRole('region', { name: 'Vitals' });
    await user.type(within(vitals).getByLabelText('Pulse (/min)'), '300');
    await user.click(within(vitals).getByRole('button', { name: 'Record' }));
    expect(within(vitals).getByRole('alert')).toHaveTextContent('Pulse must be between 20 and 250');
    await user.clear(within(vitals).getByLabelText('Pulse (/min)'));
    await user.type(within(vitals).getByLabelText('Pulse (/min)'), '104');
    await user.type(within(vitals).getByLabelText('Temp (°C)'), '38.4');
    await user.click(within(vitals).getByRole('button', { name: 'Record' }));
    await waitFor(() => expect(sent('POST', '/api/v1/emr/encounters/enc-1/vitals')[0]?.body).toEqual({ temperatureC: 38.4, pulseBpm: 104 }));
    expect(await within(vitals).findByText('38.4')).toBeInTheDocument();
  });

  it('charts a dose on the MAR, confirming a repeat dose', async () => {
    const user = userEvent.setup();
    render(<WardDesk session={NURSE} />);
    await openBed(user, /Bed GMW-01/);
    await user.click(await screen.findByRole('tab', { name: 'MAR' }));
    expect(await screen.findByText('Inj Ceftriaxone 1 g')).toBeInTheDocument();
    expect(screen.getByText('1/2')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Chart' }));
    const form = screen.getByRole('form', { name: 'Chart Inj Ceftriaxone 1 g' });
    // Not given needs a reason.
    await user.selectOptions(within(form).getByLabelText('Dose'), 'HELD');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('Say why the dose was not given');
    await user.selectOptions(within(form).getByLabelText('Dose'), 'GIVEN');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByText(/given less than an hour ago/)).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Chart anyway' }));
    await waitFor(() => expect(sent('POST', '/api/v1/ipd/admissions/adm-1/mar?confirmRepeat=true')).toHaveLength(1));
    expect(sent('POST', '/api/v1/ipd/admissions/adm-1/mar?confirmRepeat=true')[0]?.body).toMatchObject({ prescriptionItemId: 'pi-1', status: 'GIVEN', doseGiven: '1 g' });
  });

  it('lets a doctor draft and sign a structured discharge summary', async () => {
    currentRole = 'DOCTOR';
    const user = userEvent.setup();
    render(<WardDesk session={DOCTOR} />);
    await openBed(user, /Bed GMW-01/);
    await user.click(await screen.findByRole('tab', { name: 'Discharge' }));
    const summary = await screen.findByRole('region', { name: 'Discharge summary' });
    await user.click(within(summary).getByRole('button', { name: 'Write discharge summary' }));
    // Starts from the stay: its diagnosis (made primary) and current medicines.
    expect(within(summary).getByLabelText('Diagnosis 1')).toHaveValue('Community-acquired pneumonia');
    expect(within(summary).getByLabelText('Primary diagnosis 1')).toBeChecked();
    expect(within(summary).getByLabelText('Discharge medicine 1')).toHaveValue('Tab Amoxiclav 625 mg');

    await user.click(within(summary).getByRole('button', { name: 'Sign summary' }));
    expect(within(summary).getByRole('alert')).toHaveTextContent('Write the hospital course');
    expect(sent('PUT', '/api/v1/ipd/admissions/adm-1/discharge-summary')).toHaveLength(0);

    await user.type(within(summary).getByLabelText('Hospital course'), 'IV antibiotics for 5 days; afebrile from day 3.');
    await user.click(within(summary).getByRole('button', { name: '+ Procedure' }));
    await user.type(within(summary).getByLabelText('Procedure 1'), 'Chest X-ray');
    await user.type(within(summary).getByLabelText('Follow-up advice'), 'Review in OPD after a week.');
    await user.click(within(summary).getByRole('button', { name: 'Sign summary' }));

    await waitFor(() => expect(sent('POST', '/api/v1/ipd/admissions/adm-1/discharge-summary/sign')).toHaveLength(1));
    const put = sent('PUT', '/api/v1/ipd/admissions/adm-1/discharge-summary')[0]!;
    expect(put.headers['If-Match']).toBeUndefined();
    expect(put.body).toMatchObject({
      finalDiagnoses: [{ description: 'Community-acquired pneumonia', icd10Code: 'J18.9', primary: true }],
      hospitalCourse: 'IV antibiotics for 5 days; afebrile from day 3.',
      procedures: [{ name: 'Chest X-ray' }],
      dischargeMedications: [{ drugText: 'Tab Amoxiclav 625 mg', frequency: 'BD', durationDays: 5 }],
      followUpAdvice: 'Review in OPD after a week.',
    });
    expect(sent('POST', '/api/v1/ipd/admissions/adm-1/discharge-summary/sign')[0]!.headers['If-Match']).toBe('"0"');
    expect(await within(summary).findByText(/ICD-10 J18.9/)).toBeInTheDocument();
    expect(within(summary).getByRole('button', { name: 'Amend' })).toBeInTheDocument();
  });

  it('records a death only with the time and a confirmation, releasing the bed', async () => {
    admissionStatus = 'DISCHARGE_INITIATED';
    const user = userEvent.setup();
    render(<WardDesk session={NURSE} />);
    await openBed(user, /Bed GMW-01/);
    await user.click(await screen.findByRole('tab', { name: 'Discharge' }));
    const discharge = await screen.findByRole('region', { name: 'Discharge' });
    await user.selectOptions(within(discharge).getByLabelText('Outcome'), 'EXPIRED');
    await user.click(within(discharge).getByRole('button', { name: 'Record death & release bed' }));
    expect(within(discharge).getByRole('alert')).toHaveTextContent('Enter the time of death and confirm');
    expect(sent('POST', '/api/v1/ipd/admissions/adm-1/discharge')).toHaveLength(0);

    fireEvent.change(within(discharge).getByLabelText('Time of death'), { target: { value: '2026-12-12T04:15' } });
    await user.click(within(discharge).getByRole('checkbox'));
    await user.click(within(discharge).getByRole('button', { name: 'Record death & release bed' }));
    await waitFor(() => expect(sent('POST', '/api/v1/ipd/admissions/adm-1/discharge')).toHaveLength(1));
    const body = sent('POST', '/api/v1/ipd/admissions/adm-1/discharge')[0]!.body!;
    expect(body.outcome).toBe('EXPIRED');
    expect(new Date(body.dischargedAt as string).getTime()).toBe(new Date('2026-12-12T04:15').getTime());
  });

  it('gives administrators the board and ADT but not the clinical chart', async () => {
    const user = userEvent.setup();
    render(<WardDesk session={ADMIN} />);
    await openBed(user, /Bed GMW-01/);
    expect(await screen.findByRole('tab', { name: 'Discharge' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'MAR' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Discharge summary' })).not.toBeInTheDocument();
    expect(sent('GET', '/api/v1/emr/encounters/enc-1')).toHaveLength(0);
    expect(sent('GET', '/api/v1/emr/me')).toHaveLength(0);
  });

  it('raises an indent for a bed from the board', async () => {
    const user = userEvent.setup();
    render(<WardDesk session={NURSE} />);
    await openBed(user, /Bed GMW-01/);
    await user.click(await screen.findByRole('button', { name: 'Raise indent' }));
    const form = await screen.findByRole('form', { name: 'New indent' });
    await waitFor(() => expect(within(form).getByLabelText('Ward')).toHaveValue('GMW'));
    expect(within(form).getByLabelText('For bed (optional)')).toHaveValue('GMW-01');

    await user.selectOptions(within(form).getByLabelText('Priority'), 'URGENT');
    await user.type(within(form).getByLabelText('Add a medicine (formulary)'), 'dolo');
    await user.click(await within(form).findByRole('button', { name: /Dolo 650/ }));
    await user.type(within(form).getByLabelText('Quantity of Dolo 650'), '10');
    await user.type(within(form).getByLabelText('Or a consumable'), 'IV cannula 22G');
    await user.type(within(form).getByLabelText('Unit'), 'piece');
    await user.click(within(form).getByRole('button', { name: 'Add' }));
    await user.click(within(form).getByRole('button', { name: 'Send to pharmacy' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('Line 2: quantity between 1 and 10000');
    await user.type(within(form).getByLabelText('Quantity of IV cannula 22G'), '2');
    await user.click(within(form).getByRole('button', { name: 'Send to pharmacy' }));

    await waitFor(() => expect(sent('POST', '/api/v1/pharmacy/indents')).toHaveLength(1));
    expect(sent('POST', '/api/v1/pharmacy/indents')[0]!.body).toEqual({
      wardCode: 'GMW', bedCode: 'GMW-01', store: 'DISPENSARY', priority: 'URGENT', submit: true,
      lines: [
        { itemType: 'DRUG', drugId: 'pcm', unit: 'tablet', quantity: 10 },
        { itemType: 'CONSUMABLE', itemText: 'IV cannula 22G', unit: 'piece', quantity: 2 },
      ],
    });
    expect(await screen.findByText('IND/26-27/000001 sent to OPD pharmacy')).toBeInTheDocument();
  });
});
