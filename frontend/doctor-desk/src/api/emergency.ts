// Emergency & casualty (Patient Service, /api/v1/emergency): board, triage, transfers, MLC register.
import { api } from './http';

const enc = encodeURIComponent;

export type Triage = 'RED' | 'YELLOW' | 'GREEN';
export type ArrivalMode = 'WALK_IN' | 'AMBULANCE' | 'PRIVATE_VEHICLE' | 'POLICE' | 'REFERRED';
export type VisitStatus = 'WAITING' | 'IN_TREATMENT' | 'DISPOSED';
export type Disposition = 'ADMITTED' | 'SENT_TO_OT' | 'DISCHARGED' | 'REFERRED' | 'LAMA' | 'ABSCONDED' | 'DIED' | 'BROUGHT_DEAD';
export type CaseType = 'ROAD_ACCIDENT' | 'ASSAULT' | 'FALL' | 'BURNS' | 'POISONING' | 'DOG_BITE' | 'SNAKE_BITE' | 'HANGING'
  | 'DROWNING' | 'ELECTROCUTION' | 'FIREARM' | 'OTHER';
export type InjuryType = 'ABRASION' | 'CONTUSION' | 'LACERATION' | 'INCISED' | 'STAB' | 'FRACTURE' | 'BURN' | 'FIREARM' | 'BITE' | 'OTHER';
export type Weapon = 'BLUNT' | 'SHARP' | 'FIREARM' | 'THERMAL' | 'CHEMICAL' | 'ANIMAL' | 'UNKNOWN';
export type InjuryNature = 'SIMPLE' | 'GRIEVOUS' | 'DANGEROUS' | 'PENDING';

export const ARRIVAL_MODES: ArrivalMode[] = ['WALK_IN', 'AMBULANCE', 'PRIVATE_VEHICLE', 'POLICE', 'REFERRED'];
export const CASE_TYPES: CaseType[] = ['ROAD_ACCIDENT', 'ASSAULT', 'FALL', 'BURNS', 'POISONING', 'DOG_BITE', 'SNAKE_BITE', 'HANGING',
  'DROWNING', 'ELECTROCUTION', 'FIREARM', 'OTHER'];
export const INJURY_TYPES: InjuryType[] = ['ABRASION', 'CONTUSION', 'LACERATION', 'INCISED', 'STAB', 'FRACTURE', 'BURN', 'FIREARM', 'BITE', 'OTHER'];
export const WEAPONS: Weapon[] = ['BLUNT', 'SHARP', 'FIREARM', 'THERMAL', 'CHEMICAL', 'ANIMAL', 'UNKNOWN'];
export const NATURES: InjuryNature[] = ['PENDING', 'SIMPLE', 'GRIEVOUS', 'DANGEROUS'];

export interface ErVisit {
  id: string;
  number: string;
  encounterId: string;
  patientId: string;
  uhid: string;
  patientName: string;
  gender: string;
  unidentified: boolean;
  mergedIntoUhid?: string;
  arrivedAt: string;
  arrivalMode: ArrivalMode;
  broughtByName?: string;
  broughtByRelation?: string;
  broughtByMobile?: string;
  registeredUnidentified: boolean;
  identificationNote?: string;
  chiefComplaint?: string;
  triageCategory?: Triage;
  triagedAt?: string;
  triagedBy?: string;
  gcs?: number;
  status: VisitStatus;
  attendingDoctor?: string;
  disposition?: Disposition;
  dispositionAt?: string;
  dispositionNote?: string;
  admissionNumber?: string;
  bedCode?: string;
  otBookingNumber?: string;
  mlcId?: string;
  mlcNumber?: string;
  mlcStatus?: 'DRAFT' | 'SIGNED';
  version: number;
}

export interface VisitView { visit: ErVisit; ageYears?: number; waitingMinutes: number }

export interface TriageEntry {
  id: string;
  category: Triage;
  gcsEye?: number;
  gcsVerbal?: number;
  gcsMotor?: number;
  gcsTotal?: number;
  mechanism?: string;
  reason: string;
  assessedBy: string;
  assessedAt: string;
}

export interface VisitDetail { summary: VisitView; triages: TriageEntry[] }

export interface Registration {
  uhid?: string;
  firstName?: string;
  lastName?: string;
  gender?: string;
  ageYears?: number;
  mobile?: string;
  unidentified: boolean;
  identificationNote?: string;
  arrivalMode: ArrivalMode;
  broughtByName?: string;
  broughtByRelation?: string;
  broughtByMobile?: string;
  chiefComplaint?: string;
}

export interface Injury {
  injuryType: InjuryType;
  bodySite: string;
  size?: string;
  description?: string;
  weapon: Weapon;
  nature: InjuryNature;
}

export interface MlcFields {
  caseType: CaseType;
  incidentAt?: string;
  incidentPlace?: string;
  broughtByName: string;
  broughtByRelation?: string;
  broughtByAddress?: string;
  broughtByMobile?: string;
  policeStation: string;
  policeInformedAt?: string;
  policeInformedTo?: string;
  gdEntryNumber?: string;
  firNumber?: string;
  identificationMarks?: string;
  history?: string;
  examination?: string;
  opinion?: string;
}

export interface Mlc extends MlcFields {
  id: string;
  number: string;
  visitId: string;
  erNumber: string;
  uhid: string;
  patientName: string;
  examiningDoctorId: string;
  examiningDoctor: string;
  examinedAt: string;
  status: 'DRAFT' | 'SIGNED';
  signedAt?: string;
}

export interface MlcDetail {
  mlc: Mlc;
  injuries: (Injury & { injuryNo: number })[];
  amendments: { id: string; reason: string; content: string; author: string; recordedAt: string }[];
}

export interface MlcEntry {
  id: string;
  number: string;
  erNumber: string;
  uhid: string;
  patientName: string;
  caseType: CaseType;
  policeStation: string;
  gdEntryNumber?: string;
  firNumber?: string;
  examiningDoctor: string;
  status: 'DRAFT' | 'SIGNED';
  createdAt: string;
  amendments: number;
}

export interface AdmitInput { departmentCode: string; admittingDoctorId: string; bedCode?: string; provisionalDiagnosis?: string }
export interface TheatreInput extends AdmitInput {
  theatreCode: string;
  procedure: string;
  surgeonId: string;
  anaesthetistId?: string;
  plannedAnaesthesia?: string;
  durationMinutes: number;
}

const visit = (id: string) => `/api/v1/emergency/visits/${enc(id)}`;
const mlc = (id: string) => `/api/v1/emergency/mlc/${enc(id)}`;

export const emergency = {
  board: () => api<VisitView[]>('/api/v1/emergency/board'),
  register: (date: string) => api<VisitView[]>(`/api/v1/emergency/visits?date=${date}`),
  detail: (id: string) => api<VisitDetail>(visit(id)),
  registerVisit: (input: Registration) => api<VisitDetail>('/api/v1/emergency/visits', { method: 'POST', body: input }),
  triage: (id: string, input: { category: Triage; gcsEye?: number; gcsVerbal?: number; gcsMotor?: number; mechanism?: string; reason: string }) =>
    api<VisitDetail>(`${visit(id)}/triage`, { method: 'POST', body: input }),
  attend: (id: string) => api<VisitDetail>(`${visit(id)}/attend`, { method: 'POST', body: {} }),
  admit: (id: string, input: AdmitInput) => api<VisitDetail>(`${visit(id)}/admit`, { method: 'POST', body: input }),
  theatre: (id: string, input: TheatreInput) => api<VisitDetail>(`${visit(id)}/theatre`, { method: 'POST', body: input }),
  dispose: (id: string, disposition: Disposition, note?: string) =>
    api<VisitDetail>(`${visit(id)}/disposition`, { method: 'POST', body: { disposition, note } }),
  identify: (id: string, identity: { firstName: string; lastName?: string; gender: string; ageYears?: number; mobile?: string; city?: string }) =>
    api<VisitDetail>(`${visit(id)}/identify`, { method: 'POST', body: identity }),
  merge: (id: string, uhid: string) => api<VisitDetail>(`${visit(id)}/merge`, { method: 'POST', body: { uhid } }),
  mlcRegister: (from: string, to: string) => api<MlcEntry[]>(`/api/v1/emergency/mlc?from=${from}&to=${to}`),
  mlc: (id: string) => api<MlcDetail>(mlc(id)),
  openMlc: (visitId: string, fields: MlcFields, injuries: Injury[]) =>
    api<MlcDetail>(`${visit(visitId)}/mlc`, { method: 'POST', body: { ...fields, injuries } }),
  updateMlc: (id: string, fields: MlcFields, injuries: Injury[]) =>
    api<MlcDetail>(mlc(id), { method: 'PUT', body: { ...fields, injuries } }),
  signMlc: (id: string) => api<MlcDetail>(`${mlc(id)}/sign`, { method: 'POST', body: {} }),
  amendMlc: (id: string, reason: string, content: string) =>
    api<MlcDetail>(`${mlc(id)}/amendments`, { method: 'POST', body: { reason, content } }),
};
