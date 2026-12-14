// Operation theatre (Patient Service, /api/v1/ot): the day's board, bookings, PAC, theatre records.
import { api } from './http';

const enc = encodeURIComponent;

export type Anaesthesia = 'GA' | 'SPINAL' | 'EPIDURAL' | 'REGIONAL' | 'LOCAL' | 'SEDATION';
export type BookingStatus = 'SCHEDULED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
export type OtPriority = 'ELECTIVE' | 'URGENT' | 'EMERGENCY';
export type Laterality = 'LEFT' | 'RIGHT' | 'BILATERAL' | 'NA';
export type PacOutcome = 'FIT' | 'FIT_WITH_RISK' | 'UNFIT' | 'DEFERRED';

export const ANAESTHESIA: Anaesthesia[] = ['GA', 'SPINAL', 'EPIDURAL', 'REGIONAL', 'LOCAL', 'SEDATION'];
export const ANAESTHESIA_LABEL: Record<Anaesthesia, string> = {
  GA: 'General', SPINAL: 'Spinal', EPIDURAL: 'Epidural', REGIONAL: 'Regional block', LOCAL: 'Local', SEDATION: 'Sedation',
};

export interface Theatre { id: string; code: string; name: string; active: boolean }
export interface OtDoctor { id: string; name: string; department?: string }
export interface ConsumableItem { code: string; name: string }

export interface Booking {
  id: string;
  number: string;
  theatreCode: string;
  theatreName: string;
  admissionId: string;
  admissionNumber: string;
  patientId: string;
  uhid: string;
  patientName: string;
  gender: string;
  bedCode?: string;
  procedure: string;
  laterality: Laterality;
  priority: OtPriority;
  surgeonId: string;
  surgeon: string;
  assistant?: string;
  anaesthetistId?: string;
  anaesthetist?: string;
  plannedAnaesthesia?: Anaesthesia;
  scheduledStart: string;
  scheduledEnd: string;
  status: BookingStatus;
  wheelsInAt?: string;
  incisionAt?: string;
  closureAt?: string;
  wheelsOutAt?: string;
  cancelReason?: string;
  remarks?: string;
  pacOutcome?: PacOutcome;
  pacValidUntil?: string;
  anaesthesiaSigned: boolean;
  intraopSigned: boolean;
  version: number;
}

export interface BookingView { booking: Booking; ageYears?: number; pacClears: boolean }

export interface Pac {
  id: string;
  assessedBy: string;
  assessedAt: string;
  asaClass: number;
  asaEmergency: boolean;
  mallampati?: number;
  comorbidities?: string;
  currentMedication?: string;
  allergiesReviewed: boolean;
  investigationsReviewed: boolean;
  consentObtained: boolean;
  npoFrom?: string;
  plannedAnaesthesia: Anaesthesia;
  outcome: PacOutcome;
  riskNote?: string;
  validUntil: string;
}

export interface AnaesthesiaRecord {
  anaesthetist?: string;
  technique: Anaesthesia;
  airway?: string;
  agents?: string;
  startedAt: string;
  endedAt?: string;
  fluids?: string;
  bloodLossMl?: number;
  urineOutputMl?: number;
  events?: string;
  recoveryNote?: string;
  aldreteScore?: number;
  signedAt?: string;
}

export interface IntraopRecord {
  surgeon?: string;
  procedurePerformed: string;
  findings?: string;
  implants?: string;
  specimens?: string;
  signInDone: boolean;
  timeOutDone: boolean;
  signOutDone: boolean;
  countsCorrect: boolean;
  countsNote?: string;
  bloodLossMl?: number;
  complications?: string;
  postOpInstructions?: string;
  signedAt?: string;
}

export interface Amendment { id: string; recordKind: 'ANAESTHESIA' | 'INTRAOP'; reason: string; content: string; author: string; recordedAt: string }
export interface ConsumableLine { id: string; serviceCode: string; name: string; quantity: number; loggedBy: string; loggedAt: string }

export interface BookingDetail {
  summary: BookingView;
  pacs: Pac[];
  anaesthesia?: AnaesthesiaRecord;
  intraop?: IntraopRecord;
  amendments: Amendment[];
  consumables: ConsumableLine[];
}

export interface NewBooking {
  admissionId: string;
  theatreCode: string;
  procedure: string;
  laterality: Laterality;
  priority: OtPriority;
  surgeonId: string;
  assistantId?: string;
  anaesthetistId?: string;
  plannedAnaesthesia?: Anaesthesia;
  start: string;
  durationMinutes: number;
  remarks?: string;
}

export interface NewPac {
  asaClass: number;
  asaEmergency: boolean;
  mallampati?: number;
  comorbidities?: string;
  currentMedication?: string;
  allergiesReviewed: boolean;
  investigationsReviewed: boolean;
  consentObtained: boolean;
  plannedAnaesthesia: Anaesthesia;
  outcome: PacOutcome;
  riskNote?: string;
  validDays: number;
}

const booking = (id: string) => `/api/v1/ot/bookings/${enc(id)}`;

export const ot = {
  theatres: () => api<Theatre[]>('/api/v1/ot/theatres'),
  doctors: () => api<OtDoctor[]>('/api/v1/ot/doctors'),
  consumables: () => api<ConsumableItem[]>('/api/v1/ot/consumables'),
  schedule: (date: string) => api<BookingView[]>(`/api/v1/ot/bookings?date=${date}`),
  detail: (id: string) => api<BookingDetail>(booking(id)),
  book: (input: NewBooking) => api<BookingDetail>('/api/v1/ot/bookings', { method: 'POST', body: input }),
  reschedule: (id: string, theatreCode: string, start: string, durationMinutes: number) =>
    api<BookingDetail>(`${booking(id)}/reschedule`, { method: 'POST', body: { theatreCode, start, durationMinutes } }),
  cancel: (id: string, reason: string) => api<BookingDetail>(`${booking(id)}/cancel`, { method: 'POST', body: { reason } }),
  pac: (id: string, input: NewPac) => api<BookingDetail>(`${booking(id)}/pac`, { method: 'POST', body: input }),
  start: (id: string) => api<BookingDetail>(`${booking(id)}/start`, { method: 'POST', body: {} }),
  times: (id: string, incisionAt?: string, closureAt?: string) =>
    api<BookingDetail>(`${booking(id)}/times`, { method: 'PUT', body: { incisionAt, closureAt } }),
  anaesthesia: (id: string, record: AnaesthesiaRecord, sign: boolean) =>
    api<BookingDetail>(`${booking(id)}/anaesthesia`, { method: 'PUT', body: { ...record, sign } }),
  intraop: (id: string, record: IntraopRecord, sign: boolean) =>
    api<BookingDetail>(`${booking(id)}/intraop`, { method: 'PUT', body: { ...record, sign } }),
  amend: (id: string, recordKind: Amendment['recordKind'], reason: string, content: string) =>
    api<BookingDetail>(`${booking(id)}/amendments`, { method: 'POST', body: { recordKind, reason, content } }),
  addConsumable: (id: string, serviceCode: string, quantity: number) =>
    api<BookingDetail>(`${booking(id)}/consumables`, { method: 'POST', body: { serviceCode, quantity } }),
  removeConsumable: (id: string, consumableId: string) =>
    api<BookingDetail>(`${booking(id)}/consumables/${enc(consumableId)}`, { method: 'DELETE' }),
  complete: (id: string) => api<BookingDetail>(`${booking(id)}/complete`, { method: 'POST', body: {} }),
};
