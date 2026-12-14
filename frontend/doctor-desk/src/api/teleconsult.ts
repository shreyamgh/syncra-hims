// m-Consultation (teleconsultation): intake, the doctor's queue, video signalling and the archived
// prescription (Patient Service), plus the AI service's red-flag reading of the complaint.
import { currentToken, signOut } from '../auth/session';
import { ApiError, api } from './http';

export type Severity = 'ROUTINE' | 'URGENT' | 'EMERGENCY';
export type TeleStatus = 'WAITING' | 'IN_CALL' | 'COMPLETED' | 'CANCELLED';
export type TeleOutcome = 'PRESCRIBED' | 'ADVICE_ONLY' | 'VISIT_HOSPITAL' | 'REFER_EMERGENCY';
export type SignalKind = 'offer' | 'answer' | 'candidate' | 'bye';

export interface ScreeningQuestion { code: string; question: string; redFlag: boolean }

export interface TeleConfig {
  screening: ScreeningQuestion[];
  departments: { code: string; name: string }[];
  iceServers: RTCIceServer[];
  externalVideo: boolean;
}

export interface PatientOption {
  id: string;
  uhid: string;
  name: string;
  gender: string;
  ageYears?: number;
  provisional: boolean;
}

export interface NewPatient {
  firstName: string;
  lastName?: string;
  gender: 'M' | 'F' | 'O';
  ageYears?: number;
  dateOfBirth?: string;
  mobile: string;
  village?: string;
  district?: string;
  state?: string;
}

export interface IntakeVitals {
  temperatureC?: number;
  pulseBpm?: number;
  respiratoryRate?: number;
  bpSystolic?: number;
  bpDiastolic?: number;
  spo2Percent?: number;
  weightKg?: number;
}

export interface NewRequest {
  patientId: string;
  departmentCode: string;
  source?: 'PATIENT' | 'HEALTH_WORKER';
  centreName?: string;
  contactMobile?: string;
  chiefComplaint: string;
  symptomDays?: number;
  severity: Severity;
  answers: Record<string, boolean>;
  vitals?: IntakeVitals;
}

export interface TeleRequest {
  id: string;
  number: string;
  patientId: string;
  uhid: string;
  patientName: string;
  gender: string;
  provisional: boolean;
  encounterId: string;
  departmentCode: string;
  departmentName: string;
  source: 'PATIENT' | 'HEALTH_WORKER';
  centreName?: string;
  requestedById: string;
  requestedByName: string;
  contactMobile: string;
  chiefComplaint: string;
  symptomDays?: number;
  severity: Severity;
  redFlags: number;
  preferredDoctorName?: string;
  status: TeleStatus;
  doctorId?: string;
  doctorName?: string;
  videoRoom: string;
  requestedAt: string;
  startedAt?: string;
  endedAt?: string;
  outcome?: TeleOutcome;
  outcomeNote?: string;
  cancelReason?: string;
}

export interface TeleDocument { id: string; title: string; createdAt: string; sha256: string; sizeBytes: number }

export interface TeleView {
  request: TeleRequest;
  ageYears?: number;
  waitingMinutes: number;
  videoLink?: string;
  documents: TeleDocument[];
}

export interface TeleAnswer { code: string; question: string; redFlag: boolean; answer: boolean }

export interface TeleDetail { summary: TeleView; answers: TeleAnswer[] }

export interface Signal { id: number; sender: 'DOCTOR' | 'SITE'; kind: SignalKind; payload: string }

export interface SignalBatch { status: TeleStatus; signals: Signal[] }

export interface RedFlagHint { code: string; label: string; severity: Severity; phrase: string }

export interface ScreeningHint { red_flags: RedFlagHint[]; suggested_severity: Severity }

const BASE = '/api/v1/teleconsult';
const enc = encodeURIComponent;

export const teleconsult = {
  config: () => api<TeleConfig>(`${BASE}/config`),
  findByMobile: (mobile: string) => api<PatientOption[]>(`${BASE}/patients?mobile=${enc(mobile)}`),
  findByUhid: (uhid: string) => api<PatientOption[]>(`${BASE}/patients?uhid=${enc(uhid)}`),
  register: (patient: NewPatient) => api<PatientOption>(`${BASE}/patients`, { method: 'POST', body: patient }),
  raise: (request: NewRequest) => api<TeleDetail>(`${BASE}/requests`, { method: 'POST', body: request }),
  requests: (date?: string) => api<TeleView[]>(`${BASE}/requests${date ? `?date=${date}` : ''}`),
  detail: (id: string) => api<TeleDetail>(`${BASE}/requests/${enc(id)}`),
  cancel: (id: string, reason: string) => api<TeleDetail>(`${BASE}/requests/${enc(id)}/cancel`, { method: 'POST', body: { reason } }),
  queue: (department?: string) => api<TeleView[]>(`${BASE}/queue${department ? `?department=${enc(department)}` : ''}`),
  start: (id: string) => api<TeleDetail>(`${BASE}/requests/${enc(id)}/start`, { method: 'POST' }),
  release: (id: string) => api<TeleDetail>(`${BASE}/requests/${enc(id)}/release`, { method: 'POST' }),
  complete: (id: string, outcome: TeleOutcome, note?: string) =>
    api<TeleDetail>(`${BASE}/requests/${enc(id)}/complete`, { method: 'POST', body: { outcome, note } }),
  signal: (id: string, kind: SignalKind, payload: string) =>
    api<{ id: number }>(`${BASE}/requests/${enc(id)}/signals`, { method: 'POST', body: { kind, payload } }),
  signals: (id: string, after: number) => api<SignalBatch>(`${BASE}/requests/${enc(id)}/signals?after=${after}`),
  screen: (text: string) => api<ScreeningHint>('/api/v1/ai/triage/screen', { method: 'POST', body: { text } }),
};

/**
 * Downloads the archived prescription PDF. The API takes a bearer token, so the file is fetched here
 * and handed to the browser as a blob (a plain link would carry no credentials).
 */
export async function downloadDocument(requestId: string, document: TeleDocument, fileName: string): Promise<void> {
  const headers: Record<string, string> = { Accept: 'application/pdf' };
  const token = currentToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${BASE}/requests/${enc(requestId)}/documents/${enc(document.id)}`, { headers, credentials: 'omit' });
  if (response.status === 401) {
    signOut();
    throw new ApiError(401, 'Your session has expired. Please sign in again.', 'UNAUTHENTICATED');
  }
  if (!response.ok) throw new ApiError(response.status, `Could not download the prescription (${response.status})`);
  const url = URL.createObjectURL(await response.blob());
  const link = Object.assign(window.document.createElement('a'), { href: url, download: fileName });
  link.click();
  URL.revokeObjectURL(url);
}

export const SEVERITY_TONE: Record<Severity, 'red' | 'amber' | 'slate'> = { EMERGENCY: 'red', URGENT: 'amber', ROUTINE: 'slate' };

export const OUTCOME_LABEL: Record<TeleOutcome, string> = {
  PRESCRIBED: 'Prescribed',
  ADVICE_ONLY: 'Advice only',
  VISIT_HOSPITAL: 'Visit the hospital',
  REFER_EMERGENCY: 'Refer to emergency',
};

export const STATUS_LABEL: Record<TeleStatus, string> = {
  WAITING: 'Waiting',
  IN_CALL: 'In consultation',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

/** Questions answered "yes" that are red flags. */
export function redFlagsAnswered(questions: ScreeningQuestion[], answers: Record<string, boolean | undefined>): string[] {
  return questions.filter((q) => q.redFlag && answers[q.code] === true).map((q) => q.code);
}

/** What still stops the request from being sent, in the order the form shows it. */
export function intakeProblems(form: {
  departmentCode: string; chiefComplaint: string; severity: Severity | ''; centreName: string; needsCentre: boolean;
  contactMobile: string; patientMobile?: string;
}, questions: ScreeningQuestion[], answers: Record<string, boolean | undefined>): string[] {
  const found: string[] = [];
  if (!form.departmentCode) found.push('Choose the department');
  if (!form.chiefComplaint.trim()) found.push('Describe the main complaint');
  if (form.needsCentre && !form.centreName.trim()) found.push('Name your centre (HWC, PHC or sub-centre)');
  const unanswered = questions.filter((q) => answers[q.code] === undefined).length;
  if (unanswered > 0) found.push(`Answer every screening question (${unanswered} left)`);
  if (!form.severity) found.push('Choose the severity');
  else if (form.severity === 'ROUTINE' && redFlagsAnswered(questions, answers).length > 0) {
    found.push('Red-flag symptoms were reported: the request is URGENT or EMERGENCY');
  }
  const mobile = form.contactMobile.trim() || form.patientMobile || '';
  if (!/^[6-9][0-9]{9}$/.test(mobile)) found.push('Give a 10-digit mobile number the doctor can call back on');
  return found;
}
