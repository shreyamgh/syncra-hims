import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type TeleConfig, type TeleDetail, type TeleView, intakeProblems } from '../../api/teleconsult';
import type { Session } from '../../auth/session';
import { DoctorDesk } from '../DoctorDesk';
import { TeleconsultDesk } from './TeleconsultDesk';
import { VideoCall } from './VideoCall';

const session = (subject: string, ...roles: string[]): Session => ({ token: 't', subject, roles, expiresAt: Date.now() + 3_600_000 });

const CONFIG: TeleConfig = {
  screening: [
    { code: 'BREATHLESS', question: 'Difficulty in breathing, or breathless at rest?', redFlag: true },
    { code: 'FEVER', question: 'Fever in the last three days?', redFlag: false },
    { code: 'CHRONIC', question: 'Known diabetes, high blood pressure, or heart, kidney or lung disease?', redFlag: false },
  ],
  departments: [{ code: 'GMED', name: 'General Medicine' }, { code: 'PAED', name: 'Paediatrics' }],
  iceServers: [],
  externalVideo: false,
};

const REQUEST: TeleView = {
  request: {
    id: 'r1', number: 'TCR/26-27/000001', patientId: 'p1', uhid: 'SYNC-20261214-0001', patientName: 'Kamla Bai', gender: 'F',
    provisional: true, encounterId: 'enc-t1', departmentCode: 'GMED', departmentName: 'General Medicine', source: 'HEALTH_WORKER',
    centreName: 'HWC Rampur', requestedById: 's1', requestedByName: 'ASHA Sunita', contactMobile: '9876543210',
    chiefComplaint: 'Fever for 3 days, now breathless on walking', symptomDays: 3, severity: 'URGENT', redFlags: 1,
    status: 'WAITING', videoRoom: 'a'.repeat(32), requestedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
  },
  ageYears: 52,
  waitingMinutes: 12,
  documents: [],
};
const ANSWERS = [
  { code: 'BREATHLESS', question: CONFIG.screening[0]!.question, redFlag: true, answer: true },
  { code: 'FEVER', question: CONFIG.screening[1]!.question, redFlag: false, answer: true },
  { code: 'CHRONIC', question: CONFIG.screening[2]!.question, redFlag: false, answer: false },
];
const detail = (patch: Partial<TeleView['request']> = {}, documents: TeleView['documents'] = []): TeleDetail => ({
  summary: { ...REQUEST, request: { ...REQUEST.request, ...patch }, documents }, answers: ANSWERS,
});

interface Call { method: string; url: string; body?: Record<string, unknown> }
let calls: Call[];
let routes: (url: string, method: string, body?: Record<string, unknown>) => unknown;

beforeEach(() => {
  calls = [];
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const answer = routes(url, method, body);
    if (answer instanceof Response) return answer;
    if (answer === undefined) return new Response(JSON.stringify({ detail: `unexpected ${method} ${url}` }), { status: 404 });
    return new Response(JSON.stringify(answer), { status: method === 'POST' ? 201 : 200 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('m-Consultation intake', () => {
  it('lists what still stops a request', () => {
    const base = { departmentCode: 'GMED', chiefComplaint: 'Fever', severity: 'ROUTINE' as const, centreName: 'HWC',
      needsCentre: true, contactMobile: '9876543210' };
    const all = { BREATHLESS: false, FEVER: true, CHRONIC: false };
    expect(intakeProblems(base, CONFIG.screening, all)).toEqual([]);
    expect(intakeProblems({ ...base, centreName: ' ', contactMobile: '12' }, CONFIG.screening, { FEVER: true })).toEqual([
      'Name your centre (HWC, PHC or sub-centre)', 'Answer every screening question (2 left)',
      'Give a 10-digit mobile number the doctor can call back on']);
    expect(intakeProblems(base, CONFIG.screening, { ...all, BREATHLESS: true }))
      .toEqual(['Red-flag symptoms were reported: the request is URGENT or EMERGENCY']);
  });

  it('a health worker registers a new patient provisionally and sends a red-flag request as urgent', async () => {
    const user = userEvent.setup();
    let raised: Record<string, unknown> | undefined;
    routes = (url, method, body) => {
      if (url === '/api/v1/teleconsult/config') return CONFIG;
      if (url.startsWith('/api/v1/teleconsult/requests?date=')) return raised ? [REQUEST] : [];
      if (url === '/api/v1/teleconsult/patients?mobile=9876543210') return [];
      if (url === '/api/v1/teleconsult/patients' && method === 'POST') {
        return { id: 'p1', uhid: 'SYNC-20261214-0001', name: 'Kamla Bai', gender: 'F', ageYears: 52, provisional: true };
      }
      if (url === '/api/v1/ai/triage/screen') {
        return { red_flags: [{ code: 'BREATHLESS', label: 'Difficulty in breathing', severity: 'URGENT', phrase: 'breathless' }],
          suggested_severity: 'URGENT' };
      }
      if (url === '/api/v1/teleconsult/requests' && method === 'POST') {
        raised = body;
        return detail();
      }
      return undefined;
    };
    render(<TeleconsultDesk session={session('asha.rampur', 'HEALTH_WORKER')} />);

    await user.type(await screen.findByRole('textbox', { name: 'Mobile or UHID' }), '9876543210');
    await user.click(screen.getByRole('button', { name: 'Find' }));
    expect(await screen.findByText('No patient with this mobile.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /register provisionally/ }));
    const form = screen.getByRole('form', { name: 'Provisional registration' });
    expect(within(form).getByRole('textbox', { name: 'Mobile' })).toHaveValue('9876543210');
    await user.type(within(form).getByRole('textbox', { name: 'First name' }), 'Kamla');
    await user.type(within(form).getByRole('textbox', { name: 'Last name' }), 'Bai');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'Gender' }), 'F');
    await user.type(within(form).getByRole('textbox', { name: 'Age in years' }), '52');
    await user.type(within(form).getByRole('textbox', { name: 'Village or town' }), 'Rampur');
    await user.click(within(form).getByRole('button', { name: 'Register' }));
    expect(calls.find((c) => c.url === '/api/v1/teleconsult/patients' && c.method === 'POST')?.body)
      .toMatchObject({ firstName: 'Kamla', lastName: 'Bai', gender: 'F', ageYears: 52, mobile: '9876543210', village: 'Rampur' });
    expect(await screen.findByText('provisional')).toBeInTheDocument();

    const request = screen.getByRole('form', { name: 'm-Consultation request' });
    await user.click(within(request).getByRole('button', { name: "Send to the doctors' queue" }));
    expect(within(request).getByRole('alert')).toHaveTextContent('Choose the department');
    await user.selectOptions(within(request).getByRole('combobox', { name: 'Department' }), 'GMED');
    await user.type(within(request).getByRole('textbox', { name: 'Main complaint' }), 'Fever for 3 days, now breathless on walking');
    // The AI service reads the complaint and points at the red-flag question.
    expect(await within(request).findByRole('note', {}, { timeout: 3000 })).toHaveTextContent('difficulty in breathing ("breathless")');
    await user.click(within(request).getByRole('radio', { name: /breathless at rest\? Yes/ }));
    await user.click(within(request).getByRole('radio', { name: /three days\? Yes/ }));
    await user.click(within(request).getByRole('radio', { name: /lung disease\? No/ }));
    expect(within(request).getByRole('radio', { name: 'routine' })).toBeDisabled();
    await user.click(within(request).getByRole('radio', { name: 'urgent' }));
    await user.type(within(request).getByRole('textbox', { name: 'Centre' }), 'HWC Rampur');
    await user.type(within(request).getByRole('textbox', { name: 'SpO₂ %' }), '92');
    await user.click(within(request).getByRole('button', { name: "Send to the doctors' queue" }));

    await waitFor(() => expect(raised).toBeDefined());
    expect(raised).toEqual({
      patientId: 'p1', departmentCode: 'GMED', source: 'HEALTH_WORKER', centreName: 'HWC Rampur', contactMobile: '9876543210',
      chiefComplaint: 'Fever for 3 days, now breathless on walking', severity: 'URGENT',
      answers: { BREATHLESS: true, FEVER: true, CHRONIC: false }, vitals: { spo2Percent: 92 },
    });
    expect(await screen.findByRole('status')).toHaveTextContent("TCR/26-27/000001 sent: it waits in the doctors' queue.");
    expect(localStorage.getItem('syncra.teleconsult.centre')).toBe('HWC Rampur');
    expect(await screen.findByRole('region', { name: 'Request TCR/26-27/000001' })).toBeInTheDocument();
  });

  it('the patient side joins the call and downloads the signed prescription; a waiting request is cancelled with a reason', async () => {
    const user = userEvent.setup();
    const inCall = detail({ status: 'IN_CALL', doctorId: 'd1', doctorName: 'Dr Mehta' });
    const completed = detail({ status: 'COMPLETED', doctorName: 'Dr Mehta', outcome: 'PRESCRIBED' },
      [{ id: 'doc-1', title: 'Prescription 2026-12-14', createdAt: new Date().toISOString(), sha256: 'f'.repeat(64), sizeBytes: 2048 }]);
    routes = (url, method) => {
      if (url === '/api/v1/teleconsult/config') return CONFIG;
      if (url.startsWith('/api/v1/teleconsult/requests?date=')) {
        return [inCall.summary, { ...completed.summary, request: { ...completed.summary.request, id: 'r2', number: 'TCR/26-27/000002' } },
          { ...REQUEST, request: { ...REQUEST.request, id: 'r3', number: 'TCR/26-27/000003' } }];
      }
      if (url === '/api/v1/teleconsult/requests/r1') return inCall;
      if (url === '/api/v1/teleconsult/requests/r2') {
        return { ...completed, summary: { ...completed.summary, request: { ...completed.summary.request, id: 'r2', number: 'TCR/26-27/000002' } } };
      }
      if (url === '/api/v1/teleconsult/requests/r3') return detail({ id: 'r3', number: 'TCR/26-27/000003' });
      if (url === '/api/v1/teleconsult/requests/r2/documents/doc-1') return new Response(new Blob(['%PDF-1.7']), { status: 200 });
      if (url === '/api/v1/teleconsult/requests/r3/cancel' && method === 'POST') return detail({ id: 'r3', status: 'CANCELLED', cancelReason: 'Came to OPD' });
      return undefined;
    };
    const createObjectURL = vi.fn(() => 'blob:pdf');
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    render(<TeleconsultDesk session={session('tele.desk', 'RECEPTIONIST')} />);

    const table = await screen.findByRole('region', { name: "Today's m-Consultations" });
    await user.click(await within(table).findByText('TCR/26-27/000001'));
    const call = await screen.findByRole('region', { name: 'Request TCR/26-27/000001' });
    expect(within(call).getByRole('button', { name: 'Join video call' })).toBeEnabled();
    expect(within(call).getByText(/Difficulty in breathing, or breathless at rest; Fever in the last three days/)).toBeInTheDocument();

    await user.click(within(table).getByText('TCR/26-27/000002'));
    const done = await screen.findByRole('region', { name: 'Request TCR/26-27/000002' });
    await user.click(within(done).getByRole('button', { name: 'Download prescription PDF' }));
    await waitFor(() => expect(clicked).toHaveBeenCalled());
    const download = calls.find((c) => c.url.endsWith('/documents/doc-1'))!;
    expect(download.method).toBe('GET');
    expect(createObjectURL).toHaveBeenCalled();

    await user.click(within(table).getByText('TCR/26-27/000003'));
    const waiting = await screen.findByRole('region', { name: 'Request TCR/26-27/000003' });
    await user.click(within(waiting).getByRole('button', { name: 'Cancel request…' }));
    await user.type(within(waiting).getByRole('textbox', { name: 'Reason' }), 'Came to OPD');
    await user.click(within(waiting).getByRole('button', { name: 'Cancel request' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/v1/teleconsult/requests/r3/cancel')).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/r3/cancel'))?.body).toEqual({ reason: 'Came to OPD' });
  });
});

// ---------------------------------------------------------------- video

class FakeTrack {
  enabled = true;
  stop = vi.fn();
}
class FakeStream {
  tracks = [new FakeTrack(), new FakeTrack()];
  getTracks() { return this.tracks; }
  getAudioTracks() { return [this.tracks[0]!]; }
  getVideoTracks() { return [this.tracks[1]!]; }
}
const peers: FakePeer[] = [];
class FakePeer {
  remoteDescription: RTCSessionDescriptionInit | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  connectionState = 'new';
  onicecandidate: ((e: { candidate: unknown }) => void) | null = null;
  ontrack: unknown = null;
  onconnectionstatechange: unknown = null;
  added: unknown[] = [];
  candidates: unknown[] = [];
  constructor(readonly config: RTCConfiguration) {
    peers.push(this);
  }
  addTrack(track: unknown) { this.added.push(track); }
  async createOffer() { return { type: 'offer', sdp: 'v=0 offer' }; }
  async createAnswer() { return { type: 'answer', sdp: 'v=0 answer' }; }
  async setLocalDescription(d: RTCSessionDescriptionInit) { this.localDescription = d; }
  async setRemoteDescription(d: RTCSessionDescriptionInit) { this.remoteDescription = d; }
  async addIceCandidate(c: unknown) { this.candidates.push(c); }
  close() { this.connectionState = 'closed'; }
}

describe('Video consultation (WebRTC)', () => {
  beforeEach(() => {
    peers.length = 0;
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true, value: { getUserMedia: vi.fn(async () => new FakeStream()) },
    });
  });

  it('the doctor calls with an offer and takes the answer and candidates from the patient side', async () => {
    const user = userEvent.setup();
    routes = (url, method) => {
      if (url === '/api/v1/teleconsult/requests/r1/signals' && method === 'POST') return { id: 1 };
      if (url.startsWith('/api/v1/teleconsult/requests/r1/signals?after=')) {
        const after = Number(url.split('after=')[1]);
        return { status: 'IN_CALL', signals: [
          { id: 2, sender: 'SITE', kind: 'candidate', payload: JSON.stringify({ candidate: 'candidate:1', sdpMid: '0' }) },
          { id: 3, sender: 'SITE', kind: 'answer', payload: JSON.stringify({ type: 'answer', sdp: 'v=0 answer' }) }]
          .filter((signal) => signal.id > after) };
      }
      return undefined;
    };
    render(<VideoCall requestId="r1" side="DOCTOR" iceServers={[{ urls: ['turn:turn.hospital.test:3478'] }]} active onError={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Start video call' }));

    await waitFor(() => expect(peers[0]?.remoteDescription).toEqual({ type: 'answer', sdp: 'v=0 answer' }));
    expect(peers[0]!.config).toEqual({ iceServers: [{ urls: ['turn:turn.hospital.test:3478'] }] });
    expect(peers[0]!.added).toHaveLength(2);
    const offer = calls.find((c) => c.method === 'POST' && c.body?.kind === 'offer');
    expect(JSON.parse(offer!.body!.payload as string)).toEqual({ type: 'offer', sdp: 'v=0 offer' });
    // The candidate that arrived before the answer is applied once the answer is in.
    expect(peers[0]!.candidates).toEqual([{ candidate: 'candidate:1', sdpMid: '0' }]);

    await user.click(screen.getByRole('button', { name: 'Mute' }));
    expect(screen.getByRole('button', { name: 'Unmute' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Hang up' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.body?.kind === 'bye')).toBe(true));
    expect(screen.getByRole('status')).toHaveTextContent('Call ended');
  });

  it("the patient side answers the doctor's offer, ignoring a call that already ended", async () => {
    const user = userEvent.setup();
    routes = (url, method) => {
      if (url === '/api/v1/teleconsult/requests/r1/signals' && method === 'POST') return { id: 9 };
      if (url === '/api/v1/teleconsult/requests/r1/signals?after=0') {
        return { status: 'IN_CALL', signals: [
          { id: 1, sender: 'DOCTOR', kind: 'offer', payload: JSON.stringify({ type: 'offer', sdp: 'old call' }) },
          { id: 2, sender: 'DOCTOR', kind: 'bye', payload: '{}' },
          { id: 4, sender: 'DOCTOR', kind: 'offer', payload: JSON.stringify({ type: 'offer', sdp: 'v=0 offer' }) }] };
      }
      if (url.startsWith('/api/v1/teleconsult/requests/r1/signals?after=')) return { status: 'IN_CALL', signals: [] };
      return undefined;
    };
    render(<VideoCall requestId="r1" side="SITE" iceServers={[]} active onError={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Join video call' }));

    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.body?.kind === 'answer')).toBe(true));
    expect(peers[0]!.remoteDescription).toEqual({ type: 'offer', sdp: 'v=0 offer' });
    expect(calls.filter((c) => c.method === 'POST' && c.body?.kind === 'answer')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- the doctor

describe('m-Consultation on the Doctor Desk', () => {
  it('takes a request from the queue, sees the intake, opens the external records drawer and completes it', async () => {
    const user = userEvent.setup();
    let completed: Record<string, unknown> | undefined;
    const RECORD = {
      encounterId: 'enc-t1', encounterType: 'TELE', status: 'IN_PROGRESS',
      patient: { id: 'p1', uhid: 'SYNC-20261214-0001', name: 'Kamla Bai', gender: 'F', ageYears: 52 },
      departmentCode: 'GMED', departmentName: 'General Medicine', vitalsHistory: [], complaints: [], prescriptions: [], allergies: [],
    };
    routes = (url, method, body) => {
      if (url === '/api/v1/opd/departments') return [{ code: 'GMED', name: 'General Medicine' }];
      if (url.startsWith('/api/v1/opd/queue')) return { departmentCode: 'GMED', departmentName: 'General Medicine', date: '2026-12-14', counts: {}, visits: [] };
      if (url === '/api/v1/teleconsult/config') return CONFIG;
      if (url.startsWith('/api/v1/teleconsult/queue')) return completed ? [] : [REQUEST];
      if (url === '/api/v1/teleconsult/requests/r1/start' && method === 'POST') return detail({ status: 'IN_CALL', doctorId: 'd1', doctorName: 'Dr Mehta' });
      if (url === '/api/v1/teleconsult/requests/r1/complete' && method === 'POST') {
        completed = body;
        return detail({ status: 'COMPLETED', doctorName: 'Dr Mehta', outcome: 'VISIT_HOSPITAL', outcomeNote: String(body?.note) });
      }
      if (url === '/api/v1/emr/encounters/enc-t1') return completed ? { ...RECORD, status: 'FINISHED' } : RECORD;
      if (url === '/api/v1/abdm/hiu/patients/SYNC-20261214-0001/consent-requests') return [];
      if (url === '/api/v1/abdm/hiu/patients/SYNC-20261214-0001/records') return [];
      return undefined;
    };
    render(<DoctorDesk session={session('dr.mehta', 'DOCTOR')} />);

    const toggle = await screen.findByRole('button', { name: /m-Consultation/ });
    await waitFor(() => expect(toggle).toHaveTextContent('1'));
    await user.click(toggle);
    const queue = screen.getByRole('complementary', { name: 'm-Consultation queue' });
    await user.click(await within(queue).findByText('Kamla Bai'));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/v1/teleconsult/requests/r1/start')).toBe(true));

    const header = await screen.findByRole('region', { name: 'm-Consultation' });
    expect(within(header).getByText(/now breathless on walking/)).toBeInTheDocument();
    expect(within(header).getByText(/⚑ Difficulty in breathing/)).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: 'Start video call' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Sign & complete m-Consultation Ctrl+↵' })).toBeInTheDocument();

    // Records from other hospitals open in a drawer over the consultation.
    await user.click(screen.getByRole('button', { name: 'Other hospitals (ABDM)' }));
    const drawer = await screen.findByRole('dialog', { name: 'External records' });
    expect(within(drawer).getByText(/Kamla Bai/)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'External records' })).not.toBeInTheDocument();

    await user.selectOptions(within(header).getByRole('combobox', { name: 'Outcome' }), 'VISIT_HOSPITAL');
    const complete = within(header).getByRole('button', { name: 'Complete m-Consultation' });
    expect(complete).toBeDisabled();
    await user.type(within(header).getByRole('textbox', { name: 'Outcome note' }), 'Medicine OPD today for a chest X-ray');
    await user.click(complete);
    await waitFor(() => expect(completed).toEqual({ outcome: 'VISIT_HOSPITAL', note: 'Medicine OPD today for a chest X-ray' }));
    expect(await screen.findByText(/Visit the hospital — Medicine OPD today/)).toBeInTheDocument();
  });
});
