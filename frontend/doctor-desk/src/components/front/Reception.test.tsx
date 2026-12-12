import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScanShare } from '../../api/abha';
import type { Patient, PatientSummary } from '../../api/frontoffice';
import { PatientsPanel } from './PatientsPanel';

interface Call { method: string; url: string; body?: Record<string, unknown>; headers: Record<string, string> }
let calls: Call[];
let patients: Record<string, Patient>;
let shares: ScanShare[];
let staleOnce: boolean;
let enrolmentDown: boolean;
const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url);

const KAVYA: Patient = {
  id: 'p1', uhid: 'SYNC-20261121-0007', fullName: 'Kavya Reddy', firstName: 'Kavya', lastName: 'Reddy', gender: 'F', ageYears: 34,
  dateOfBirth: '1992-04-01', dobEstimated: false, mobile: '9876543210', abhaVerified: false, deceased: false,
  registeredAt: '2026-11-21T04:00:00Z', version: 0,
};
const LAKSHMI: Patient = {
  id: 'p9', uhid: 'SYNC-20261121-0009', fullName: 'Lakshmi Iyer', firstName: 'Lakshmi', lastName: 'Iyer', gender: 'F', ageYears: 64,
  dateOfBirth: '1962-12-12', dobEstimated: true, bloodGroup: 'B+', email: 'lakshmi@example.in', mobile: '9845012345',
  abhaNumber: '91-1111-2222-3333', abhaVerified: false, deceased: false, registeredAt: '2026-11-21T04:00:00Z', version: 3,
};
const summary = (p: Patient): PatientSummary => ({
  uhid: p.uhid, fullName: p.fullName, gender: p.gender, ageYears: p.ageYears, maskedMobile: `******${p.mobile!.slice(6)}`,
  abhaLinked: Boolean(p.abhaNumber), deceased: false, registeredOn: '2026-11-21',
});
const MEERA_SHARE: ScanShare = {
  id: 's-7', shareDate: '2026-12-12', context: 'OPD-1', tokenNumber: 7, abhaAddress: 'meera.p@sbx', abhaNumber: '91-5555-6666-7777',
  name: 'Meera Pillai', gender: 'F', yearOfBirth: 1996, monthOfBirth: 12, dayOfBirth: 1, mobile: '9845012350', pincode: '682001',
  status: 'PENDING', expiresAt: '2026-12-12T08:00:00Z', receivedAt: '2026-12-12T05:00:00Z',
};
const KAVYA_SHARE: ScanShare = { ...MEERA_SHARE, id: 's-8', tokenNumber: 8, name: 'Kavya Reddy', abhaAddress: 'kavya.r@sbx', matchedPatientId: 'p1' };

function mockGateway() {
  calls = [];
  staleOnce = false;
  enrolmentDown = false;
  patients = { [KAVYA.uhid]: { ...KAVYA }, [LAKSHMI.uhid]: { ...LAKSHMI } };
  shares = [MEERA_SHARE, KAVYA_SHARE];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const json = (payload: unknown, status = 200) => new Response(payload === undefined ? null : JSON.stringify(payload), { status });
    const byUhid = url.match(/^\/api\/v1\/patients\/(SYNC-[\d-]+)$/);
    if (url.startsWith('/api/v1/patients?q=')) {
      const q = decodeURIComponent(url.slice('/api/v1/patients?q='.length).split('&')[0]!).toLowerCase();
      return json(Object.values(patients).filter((p) => [p.uhid, p.fullName, p.mobile, p.abhaAddress].some((v) => v?.toLowerCase().includes(q)))
        .map(summary).concat(q === 'kavya.r@sbx' ? [summary(patients[KAVYA.uhid]!)] : []));
    }
    if (url === '/api/v1/patients/SYNC-20250102-0042') return json({ ...KAVYA, uhid: 'SYNC-20250102-0042', registeredAt: '2025-01-02T04:00:00Z' });
    if (byUhid && method === 'GET') return json(patients[byUhid[1]!]);
    if (byUhid && method === 'PUT') {
      const current = patients[byUhid[1]!]!;
      if (staleOnce) {
        staleOnce = false;
        patients[current.uhid] = { ...current, mobile: '9845099999', version: current.version + 1 };
        return json({ status: 412, code: 'STALE_VERSION', detail: 'The record was changed by someone else. Reload it and try again.' }, 412);
      }
      if ((init!.headers as Record<string, string>)['If-Match'] !== `"${current.version}"`) return json({ status: 412, code: 'STALE_VERSION' }, 412);
      patients[current.uhid] = { ...current, ...body, version: current.version + 1 };
      return json(patients[current.uhid]);
    }
    if (url.startsWith('/api/v1/patients') && method === 'POST') {
      if (body.firstName === 'Kavya' && !url.includes('confirmNotDuplicate=true')) {
        return json({ status: 409, code: 'POSSIBLE_DUPLICATE', detail: 'A similar patient is already registered.',
          candidates: [{ uhid: 'SYNC-20250102-0042', fullName: 'Kavya Reddy', gender: 'F', ageYears: 34, maskedMobile: '******3210', abhaLinked: false, deceased: false, registeredOn: '2025-01-02' }] }, 409);
      }
      const created: Patient = { ...KAVYA, ...body, id: `p-${body.firstName.toLowerCase()}`, uhid: 'SYNC-20261212-0011', fullName: `${body.firstName} ${body.lastName ?? ''}`.trim(), version: 0 };
      patients[created.uhid] = created;
      return json(created, 201);
    }
    if (url === '/api/v1/opd/departments') return json([{ code: 'GMED', name: 'General Medicine' }]);
    if (url === '/api/v1/opd/departments/GMED/doctors') return json([{ id: 'd1', name: 'Dr Anil Mehta' }]);
    if (url === '/api/v1/abdm/scan-share') return json(shares);
    const linkShare = url.match(/^\/api\/v1\/abdm\/scan-share\/([^/]+)\/register$/);
    const linkAbha = url.match(/^\/api\/v1\/abdm\/patients\/([^/]+)\/abha$/);
    if (linkShare || linkAbha) {
      const target = Object.values(patients).find((p) => p.id === body.patientId || p.id === linkAbha?.[1])!;
      patients[target.uhid] = { ...target, abhaNumber: '91-5555-6666-7777', abhaAddress: 'meera.p@sbx', abhaVerified: true, version: target.version + 1 };
      return json({ patientId: target.id, uhid: target.uhid, abhaNumber: '91555566667777', abhaAddress: 'meera.p@sbx', verifiedAt: '2026-12-12T05:10:00Z' });
    }
    if (url === '/api/v1/abdm/abha/otp') return json({ txnId: 't-1', abhaNumber: 'XX-XXXX-XXXX-4444', message: 'OTP sent' });
    if (url === '/api/v1/abdm/abha/verify') {
      const target = Object.values(patients).find((p) => p.id === body.patientId)!;
      patients[target.uhid] = { ...target, abhaNumber: '91-2222-3333-4444', abhaVerified: true, version: target.version + 1 };
      return json({ verificationId: 'v-1', profile: { name: target.fullName, gender: 'F', yearOfBirth: 1992, abhaNumber: '91222233334444' },
        linked: { patientId: target.id, uhid: target.uhid, abhaNumber: '91222233334444', verifiedAt: '2026-12-12T05:00:00Z' } });
    }
    if (url === '/api/v1/abdm/abha/enrolments' && enrolmentDown) return json({ status: 503, code: 'ABDM_UNREACHABLE', detail: 'ABDM is not answering' }, 503);
    if (url === '/api/v1/abdm/abha/enrolments') return json({ enrolmentId: 'e-1', aadhaar: 'XXXX-XXXX-0124', message: 'OTP sent to ******7788' });
    if (url === '/api/v1/abdm/abha/enrolments/e-1/verify') {
      return json({ enrolmentId: 'e-1', verificationId: 'v-9', isNew: true, mobileVerificationRequired: false,
        profile: { name: 'Ravi Kumar Sharma', gender: 'M', yearOfBirth: 1980, monthOfBirth: 3, dayOfBirth: 7, mobile: '9876500000',
          abhaNumber: '91999988887777', abhaAddress: 'ravi.k1980@sbx', districtName: 'Bengaluru Urban', stateName: 'Karnataka', pincode: '560001' } });
    }
    return json({ detail: `unexpected ${method} ${url}` }, 404);
  }));
}

beforeEach(mockGateway);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

const renderDesk = () => {
  const onDone = vi.fn();
  const onError = vi.fn();
  render(<PatientsPanel canRegister canCollect onError={onError} onDone={onDone} onAdmit={vi.fn()} onBills={vi.fn()} />);
  return { onDone, onError };
};

describe('Reception desk: finding and registering patients', () => {
  it('says what a search matches and opens a result from the keyboard', async () => {
    const user = userEvent.setup();
    renderDesk();
    const search = screen.getByRole('textbox', { name: 'Search patients' });
    await user.type(search, '9845012345');
    expect(screen.getByLabelText('Searching by')).toHaveTextContent('Mobile number');
    const found = await screen.findByRole('row', { selected: true });
    expect(found).toHaveTextContent('Lakshmi Iyer');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: 'Lakshmi Iyer' })).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'SYNC-20261121-0007');
    expect(screen.getByLabelText('Searching by')).toHaveTextContent('UHID');
  });

  it('shows a possible duplicate side by side, and uses the existing record', async () => {
    const user = userEvent.setup();
    const { onDone } = renderDesk();
    await user.click(screen.getByRole('button', { name: 'Register new patient' }));
    const form = screen.getByRole('form', { name: 'Register a patient' });
    await user.type(within(form).getByRole('textbox', { name: 'First name' }), 'Kavya');
    await user.type(within(form).getByRole('textbox', { name: 'Last name' }), 'Reddy');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Sex' }), 'F');
    await user.type(within(form).getByLabelText('Date of birth'), '1992-04-01');
    await user.type(within(form).getByRole('textbox', { name: 'Mobile' }), '9876543210');
    await user.click(within(form).getByRole('button', { name: 'Register' }));

    const table = await within(form).findByRole('table', { name: 'Side-by-side comparison' });
    expect(within(table).getByRole('columnheader', { name: 'SYNC-20250102-0042' })).toBeInTheDocument();
    const mobile = within(table).getByRole('row', { name: /Mobile/ });
    expect(within(mobile).getByText('******3210')).toHaveClass('bg-emerald-50');
    await user.click(within(table).getByRole('button', { name: 'Compare full details of SYNC-20250102-0042' }));
    const dob = within(table).getByRole('row', { name: /Date of birth/ });
    await waitFor(() => expect(within(dob).getAllByText('1992-04-01')).toHaveLength(2));
    expect(within(dob).getAllByText('1992-04-01')[1]).toHaveClass('bg-emerald-50');
    await user.click(within(table).getByRole('button', { name: 'Use the existing record SYNC-20250102-0042' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Using the existing record SYNC-20250102-0042.'));
    expect(sent('POST', '/api/v1/patients?confirmNotDuplicate=true')).toHaveLength(0);
  });

  it('edits demographics with the ETag, and recovers when someone else saved first', async () => {
    const user = userEvent.setup();
    const { onDone } = renderDesk();
    await user.type(screen.getByRole('textbox', { name: 'Search patients' }), 'Lakshmi');
    await user.click(await screen.findByText('Lakshmi Iyer'));
    await screen.findByRole('button', { name: 'Edit details' });
    // Alt+E edits the open patient, wherever the focus is.
    screen.getByRole('textbox', { name: 'Search patients' }).focus();
    await user.keyboard('{Alt>}e{/Alt}');
    let form = screen.getByRole('form', { name: 'Edit patient details' });
    expect(within(form).getByRole('textbox', { name: 'Age (years, estimated)' })).toHaveValue('64');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Relation' }), 'W/O');
    await user.type(within(form).getByRole('textbox', { name: 'Name of father / husband / guardian' }), 'Suresh Iyer');
    staleOnce = true;
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));

    expect(await within(form).findByRole('alert')).toHaveTextContent('Someone else changed this record');
    expect(sent('PUT', `/api/v1/patients/${LAKSHMI.uhid}`)[0]!.headers['If-Match']).toBe('"3"');
    await user.click(within(form).getByRole('button', { name: 'Reload the latest' }));
    form = await screen.findByRole('form', { name: 'Edit patient details' });
    await waitFor(() => expect(within(form).getByRole('textbox', { name: 'Mobile' })).toHaveValue('9845099999'));
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Relation' }), 'W/O');
    await user.type(within(form).getByRole('textbox', { name: 'Name of father / husband / guardian' }), 'Suresh Iyer');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Saved changes to Lakshmi Iyer (SYNC-20261121-0009).'));
    const put = sent('PUT', `/api/v1/patients/${LAKSHMI.uhid}`)[1]!;
    expect(put.headers['If-Match']).toBe('"4"');
    expect(put.body).toMatchObject({
      relationType: 'W/O', relationName: 'Suresh Iyer', mobile: '9845099999',
      dateOfBirth: '1962-12-12', dobEstimated: true, bloodGroup: 'B+', email: 'lakshmi@example.in', abhaNumber: '91-1111-2222-3333',
    });
    expect(put.body).not.toHaveProperty('ageYears');
  });
});

describe('Reception desk: ABHA (Milestone 1)', () => {
  it('verifies an ABHA by OTP and attaches it to the patient', async () => {
    const user = userEvent.setup();
    const { onDone } = renderDesk();
    await user.type(screen.getByRole('textbox', { name: 'Search patients' }), 'Kavya');
    await user.click(await within(screen.getByRole('table', { name: 'Patients found' })).findByText('Kavya Reddy'));
    const status = await screen.findByRole('region', { name: 'ABHA status' });
    await user.click(within(status).getByRole('button', { name: 'Verify ABHA' }));
    const panel = within(status).getByRole('region', { name: 'ABHA' });
    await user.type(within(panel).getByRole('textbox', { name: 'ABHA number' }), '91-2222-3333-4444');
    await user.click(within(panel).getByRole('button', { name: 'Send OTP' }));
    expect(sent('POST', '/api/v1/abdm/abha/otp')[0]!.body).toEqual({ method: 'MOBILE_OTP', abhaNumber: '91222233334444' });
    await user.type(await within(panel).findByRole('textbox', { name: 'OTP' }), '123456');
    await user.click(within(panel).getByRole('button', { name: 'Verify' }));

    await waitFor(() => expect(sent('POST', '/api/v1/abdm/abha/verify')).toHaveLength(1));
    expect(sent('POST', '/api/v1/abdm/abha/verify')[0]!.body).toEqual({
      method: 'MOBILE_OTP', txnId: 't-1', otp: '123456', abhaNumber: '91222233334444', patientId: 'p1',
    });
    expect(await within(screen.getByRole('region', { name: 'ABHA status' })).findByText('Verified')).toBeInTheDocument();
    expect(onDone).toHaveBeenCalledWith('ABHA 91-2222-3333-4444 verified and attached to SYNC-20261121-0007.');
  });

  it('creates an ABHA with Aadhaar without keeping the Aadhaar number, then registers from the profile', async () => {
    const user = userEvent.setup();
    renderDesk();
    await user.click(screen.getByRole('button', { name: 'Start from ABHA' }));
    const panel = screen.getByRole('region', { name: 'ABHA' });
    await user.click(within(panel).getByRole('tab', { name: 'Create ABHA with Aadhaar' }));
    const aadhaar = within(panel).getByLabelText('Aadhaar number');
    expect(aadhaar).toHaveAttribute('type', 'password');
    expect(aadhaar).toHaveAttribute('autocomplete', 'off');

    await user.type(aadhaar, '234567890124');
    await user.click(within(panel).getByRole('button', { name: 'Send OTP' }));
    expect(within(panel).getByRole('alert')).toHaveTextContent('Read the consent');
    await user.click(within(panel).getByRole('checkbox'));
    await user.clear(aadhaar);
    await user.type(aadhaar, '234567890125');
    await user.click(within(panel).getByRole('button', { name: 'Send OTP' }));
    expect(within(panel).getByRole('alert')).toHaveTextContent('typing mistake');
    expect(sent('POST', '/api/v1/abdm/abha/enrolments')).toHaveLength(0);

    await user.clear(aadhaar);
    await user.type(aadhaar, '2345 6789 0124');
    expect(within(panel).getByText('XXXX-XXXX-0124')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(sent('POST', '/api/v1/abdm/abha/enrolments')).toHaveLength(1));
    expect(sent('POST', '/api/v1/abdm/abha/enrolments')[0]!.body).toEqual({ aadhaarNumber: '234567890124', patientConsent: true });

    // After sending: only the masked form is on screen, in no input, and in no browser storage.
    expect(await within(panel).findByText('XXXX-XXXX-0124')).toBeInTheDocument();
    const everywhere = [document.body.textContent ?? '', ...[...document.querySelectorAll('input')].map((i) => i.value),
      JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })].join(' ').replace(/\s/g, '');
    expect(everywhere).not.toContain('234567890124');
    expect(within(panel).queryByLabelText('Aadhaar number')).not.toBeInTheDocument();

    await user.type(within(panel).getByRole('textbox', { name: 'Aadhaar OTP' }), '654321');
    await user.type(within(panel).getByRole('textbox', { name: 'Mobile for ABHA' }), '9876500000');
    await user.click(within(panel).getByRole('button', { name: 'Create ABHA' }));
    expect(await within(panel).findByText('New ABHA created')).toBeInTheDocument();
    expect(sent('POST', '/api/v1/abdm/abha/enrolments/e-1/verify')[0]!.body).toEqual({ otp: '654321', mobile: '9876500000' });

    await user.click(within(panel).getByRole('button', { name: 'Register with these details' }));
    const form = screen.getByRole('form', { name: 'Register a patient' });
    expect(within(form).getByText('From verified ABHA')).toBeInTheDocument();
    expect(within(form).getByRole('textbox', { name: 'First name' })).toHaveValue('Ravi');
    expect(within(form).getByRole('textbox', { name: 'Last name' })).toHaveValue('Sharma');
    expect(within(form).getByText(/91-9999-8888-7777 \(ravi.k1980@sbx\) is attached as verified/)).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Register' }));
    await waitFor(() => expect(sent('POST', '/api/v1/abdm/patients/p-ravi/abha')).toHaveLength(1));
    expect(sent('POST', '/api/v1/abdm/patients/p-ravi/abha')[0]!.body).toEqual({ verificationId: 'v-9' });
    expect(sent('POST', '/api/v1/patients')[0]!.body).not.toHaveProperty('abhaNumber');
  });

  it('clears the Aadhaar number even when sending it fails', async () => {
    const user = userEvent.setup();
    const { onError } = renderDesk();
    enrolmentDown = true;
    await user.click(screen.getByRole('button', { name: 'Start from ABHA' }));
    const panel = screen.getByRole('region', { name: 'ABHA' });
    await user.click(within(panel).getByRole('tab', { name: 'Create ABHA with Aadhaar' }));
    await user.click(within(panel).getByRole('checkbox'));
    await user.type(within(panel).getByLabelText('Aadhaar number'), '234567890124');
    await user.click(within(panel).getByRole('button', { name: 'Send OTP' }));
    await waitFor(() => expect(onError).toHaveBeenCalled());
    expect(within(panel).getByLabelText('Aadhaar number')).toHaveValue('');
    expect(within(panel).queryByText('XXXX-XXXX-0124')).not.toBeInTheDocument();
  });

  it('registers a patient from the Scan & Share queue in one flow', async () => {
    const user = userEvent.setup();
    const { onDone } = renderDesk();
    await user.click(screen.getByRole('tab', { name: /Scan & Share/ }));
    const row = await screen.findByRole('row', { name: 'Scan and Share token 7' });
    expect(row).toHaveTextContent('Meera Pillai');
    await user.click(within(row).getByRole('button', { name: 'Register' }));

    const form = screen.getByRole('form', { name: 'Register a patient' });
    expect(within(form).getByText('Scan & Share token 7')).toBeInTheDocument();
    expect(within(form).getByRole('textbox', { name: 'First name' })).toHaveValue('Meera');
    expect(within(form).getByLabelText('Date of birth')).toHaveValue('1996-12-01');
    expect(within(form).getByRole('textbox', { name: 'Mobile' })).toHaveValue('9845012350');
    await user.click(within(form).getByRole('button', { name: 'Register' }));

    await waitFor(() => expect(sent('POST', '/api/v1/abdm/scan-share/s-7/register')).toHaveLength(1));
    expect(sent('POST', '/api/v1/abdm/scan-share/s-7/register')[0]!.body).toEqual({ patientId: 'p-meera' });
    expect(sent('POST', '/api/v1/patients')[0]!.body).toMatchObject({ firstName: 'Meera', lastName: 'Pillai', gender: 'F', dateOfBirth: '1996-12-01' });
    expect(await within(await screen.findByRole('region', { name: 'ABHA status' })).findByText('Verified')).toBeInTheDocument();
    expect(onDone).toHaveBeenCalledWith('Registered Meera Pillai: UHID SYNC-20261212-0011.');
  });

  it('links a shared profile to the patient already on file', async () => {
    const user = userEvent.setup();
    renderDesk();
    await user.click(screen.getByRole('tab', { name: /Scan & Share/ }));
    const row = await screen.findByRole('row', { name: 'Scan and Share token 8' });
    expect(within(row).getByText('On file')).toBeInTheDocument();
    await user.click(within(row).getByRole('button', { name: 'Open and link' }));
    const status = await screen.findByRole('region', { name: 'ABHA status' });
    expect(status).toHaveTextContent('Link Scan & Share token 8 (Kavya Reddy) to this patient?');
    await user.click(within(status).getByRole('button', { name: 'Link ABHA' }));
    await waitFor(() => expect(sent('POST', '/api/v1/abdm/scan-share/s-8/register')[0]!.body).toEqual({ patientId: 'p1' }));
    expect(await within(screen.getByRole('region', { name: 'ABHA status' })).findByText('Verified')).toBeInTheDocument();
  });
});

describe('Reception desk: OPD token', () => {
  it('previews the automatic priority from age and visit type', async () => {
    const user = userEvent.setup();
    renderDesk();
    await user.type(screen.getByRole('textbox', { name: 'Search patients' }), 'Lakshmi');
    await user.click(await screen.findByText('Lakshmi Iyer'));
    const visit = await screen.findByRole('region', { name: 'OPD visit' });
    const priority = within(visit).getByRole('combobox', { name: 'Priority' });
    expect(within(priority).getByRole('option', { name: 'Automatic: Senior citizen (60+)' })).toBeInTheDocument();
    await user.click(within(visit).getByRole('radio', { name: 'Emergency' }));
    expect(within(priority).getByRole('option', { name: 'Automatic: Emergency' })).toBeInTheDocument();
  });
});
