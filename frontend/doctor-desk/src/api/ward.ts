// The nursing station: bed board and housekeeping, inpatient charting (MAR), the structured
// discharge summary (Patient Service) and ward indents (Pharmacy Service).
import type { Admission, AvailableBed, BedCategory, BedStatus, BoardEntry, DischargeOutcome, WardCensus } from './frontoffice';
import { api } from './http';
import type { EncounterRecord, Gender } from './types';

const enc = encodeURIComponent;
const ifMatch = (version: number) => ({ 'If-Match': `"${version}"` });

export type Route =
  | 'ORAL' | 'IV' | 'IM' | 'SC' | 'TOPICAL' | 'INHALATION' | 'NASAL' | 'OPHTHALMIC' | 'OTIC' | 'RECTAL' | 'VAGINAL'
  | 'SUBLINGUAL' | 'TRANSDERMAL' | 'OTHER';
export type Frequency = 'OD' | 'BD' | 'TDS' | 'QID' | 'HS' | 'SOS' | 'STAT' | 'Q4H' | 'Q6H' | 'Q8H' | 'WEEKLY' | 'ALT_DAYS' | 'OTHER';

export const ROUTES: Route[] = ['ORAL', 'IV', 'IM', 'SC', 'SUBLINGUAL', 'INHALATION', 'TOPICAL', 'NASAL', 'OPHTHALMIC', 'OTIC',
  'RECTAL', 'VAGINAL', 'TRANSDERMAL', 'OTHER'];
export const FREQUENCIES: Frequency[] = ['OD', 'BD', 'TDS', 'QID', 'HS', 'Q4H', 'Q6H', 'Q8H', 'SOS', 'STAT', 'WEEKLY', 'ALT_DAYS', 'OTHER'];

// ---------------------------------------------------------------- MAR

export type DoseStatus = 'GIVEN' | 'HELD' | 'REFUSED' | 'MISSED' | 'NOT_AVAILABLE';

export interface Administration {
  id: string;
  prescriptionItemId: string;
  status: DoseStatus;
  administeredAt: string;
  doseGiven?: string;
  route?: string;
  reason?: string;
  administeredBy: string;
  recordedBy: string;
  recordedAt: string;
  enteredInError: boolean;
  errorReason?: string;
}

export interface MarItem {
  prescriptionItemId: string;
  prescriptionId: string;
  lineNo: number;
  drugText: string;
  dose?: string;
  route?: string;
  frequency?: string;
  timing?: string;
  durationDays?: number;
  instructions?: string;
  prescribedBy: string;
  issuedAt: string;
  endsOn?: string;
  active: boolean;
  lastGivenAt?: string;
  administrations: Administration[];
}

export interface Mar {
  admissionId: string;
  admissionNumber: string;
  encounterId: string;
  patientId: string;
  stayOpen: boolean;
  date: string;
  items: MarItem[];
}

export interface ChartDose {
  prescriptionItemId: string;
  status: DoseStatus;
  administeredAt?: string;
  doseGiven?: string;
  route?: Route;
  reason?: string;
}

// ---------------------------------------------------------------- discharge summary

export interface FinalDiagnosis { description: string; icd10Code?: string; primary: boolean }
export interface Procedure { name: string; performedOn?: string; notes?: string }
export interface DischargeMedication {
  drugText: string;
  dose?: string;
  route?: Route;
  frequency?: Frequency;
  durationDays?: number;
  instructions?: string;
}

export interface Sections {
  finalDiagnoses: FinalDiagnosis[];
  hospitalCourse?: string;
  procedures: Procedure[];
  conditionAtDischarge?: string;
  dischargeMedications: DischargeMedication[];
  followUpAdvice?: string;
  followUpDate?: string;
}

export interface AdmissionBrief {
  admissionId: string;
  admissionNumber: string;
  encounterId: string;
  patientId: string;
  uhid: string;
  patientName: string;
  gender: Gender;
  ageYears?: number;
  departmentName: string;
  admittingDoctor: string;
  admittedAt: string;
  dischargedAt?: string;
  status: string;
  provisionalDiagnosis?: string;
}

export interface SummaryNote {
  noteId: string;
  status: 'DRAFT' | 'SIGNED';
  version: number;
  authorId: string;
  author: string;
  createdAt: string;
  signedAt?: string;
  amendsNoteId?: string;
  sections: Sections;
  content: string;
}

export interface SummaryHistoryEntry {
  noteId: string;
  status: 'DRAFT' | 'SIGNED';
  author: string;
  createdAt: string;
  signedAt?: string;
  amendsNoteId?: string;
  enteredInError: boolean;
}

export interface DischargeSummary {
  admission: AdmissionBrief;
  current?: SummaryNote;
  history: SummaryHistoryEntry[];
  suggestions: { diagnoses: FinalDiagnosis[]; medications: DischargeMedication[] };
  missing: string[];
}

// ---------------------------------------------------------------- ward indents

export interface IssuedBatch {
  batchId: string;
  drugCode: string;
  brandName: string;
  batchNumber: string;
  expiryDate: string;
  issued: number;
  returned: number;
}

export type IndentStatus = 'DRAFT' | 'SUBMITTED' | 'ISSUED' | 'CANCELLED';
export type IndentPriority = 'ROUTINE' | 'URGENT' | 'STAT';
export type IndentItemType = 'DRUG' | 'CONSUMABLE';

export interface IndentLine {
  id: string;
  lineNo: number;
  itemType: IndentItemType;
  drugId?: string;
  drugCode?: string;
  itemText: string;
  unit?: string;
  requested: number;
  issued?: number;
  remarks?: string;
}

export interface Indent {
  id: string;
  number: string;
  wardCode: string;
  wardName: string;
  bedCode?: string;
  admissionId?: string;
  admissionNumber?: string;
  uhid?: string;
  patientName?: string;
  store: string;
  storeName: string;
  priority: IndentPriority;
  status: IndentStatus;
  remarks?: string;
  raisedBy: string;
  createdAt: string;
  submittedAt?: string;
  issuedAt?: string;
  issuedBy?: string;
  cancelledAt?: string;
  cancelReason?: string;
  version: number;
  lines: IndentLine[];
}

/** A formulary medicine for the indent picker, with what the pharmacy and main store hold in date. */
export interface IndentItem {
  drugId: string;
  code: string;
  name: string;
  dosageForm: string;
  unit: string;
  inPharmacy: number;
  inMainStore: number;
}

export interface IndentLineInput {
  itemType: IndentItemType;
  drugId?: string;
  itemText?: string;
  quantity: number;
  unit?: string;
  remarks?: string;
}

export interface IndentInput {
  wardCode: string;
  bedCode?: string;
  store?: string;
  priority: IndentPriority;
  remarks?: string;
  lines: IndentLineInput[];
  submit: boolean;
}

export interface VitalsInput {
  temperatureC?: number;
  pulseBpm?: number;
  respiratoryRate?: number;
  bpSystolic?: number;
  bpDiastolic?: number;
  spo2Percent?: number;
  weightKg?: number;
  bloodGlucoseMgDl?: number;
  painScore?: number;
}

const admissionPath = (id: string) => `/api/v1/ipd/admissions/${enc(id)}`;

export const ward = {
  wards: () => api<WardCensus[]>('/api/v1/ipd/wards'),
  board: () => api<BoardEntry[]>('/api/v1/ipd/beds'),
  availableBeds: (gender?: Gender, category?: BedCategory) => {
    const query = new URLSearchParams();
    if (gender) query.set('gender', gender);
    if (category) query.set('category', category);
    const qs = query.toString();
    return api<AvailableBed[]>(`/api/v1/ipd/beds/available${qs ? `?${qs}` : ''}`);
  },
  setBedStatus: (bedCode: string, status: BedStatus) =>
    api<unknown>(`/api/v1/ipd/beds/${enc(bedCode)}/status`, { method: 'PUT', body: { status } }),
  admissions: () => api<Admission[]>('/api/v1/ipd/admissions'),
  admission: (id: string) => api<Admission>(admissionPath(id)),
  moveBed: (id: string, bedCode: string, reason: 'TRANSFER' | 'UPGRADE' | 'DOWNGRADE') =>
    api<Admission>(`${admissionPath(id)}/bed`, { method: 'POST', body: { bedCode, reason } }),
  initiateDischarge: (id: string) => api<Admission>(`${admissionPath(id)}/discharge-initiation`, { method: 'POST' }),
  discharge: (id: string, outcome: DischargeOutcome, dischargedAt?: string) =>
    api<Admission>(`${admissionPath(id)}/discharge`, { method: 'POST', body: { outcome, dischargedAt } }),

  recordVitals: (encounterId: string, vitals: VitalsInput) =>
    api<EncounterRecord>(`/api/v1/emr/encounters/${enc(encounterId)}/vitals`, { method: 'POST', body: vitals }),

  mar: (id: string, date?: string) => api<Mar>(`${admissionPath(id)}/mar${date ? `?date=${enc(date)}` : ''}`),
  chartDose: (id: string, dose: ChartDose, confirmRepeat = false) =>
    api<Administration>(`${admissionPath(id)}/mar${confirmRepeat ? '?confirmRepeat=true' : ''}`, { method: 'POST', body: dose }),
  doseInError: (id: string, administrationId: string, reason: string) =>
    api<Administration>(`${admissionPath(id)}/mar/${enc(administrationId)}/entered-in-error`, { method: 'POST', body: { reason } }),

  summary: (id: string) => api<DischargeSummary>(`${admissionPath(id)}/discharge-summary`),
  /** Saves the doctor's draft; {@code version} is the open draft's, none for a new draft. */
  saveSummary: (id: string, sections: Sections, version?: number) =>
    api<DischargeSummary>(`${admissionPath(id)}/discharge-summary`, {
      method: 'PUT', body: sections, headers: version === undefined ? undefined : ifMatch(version),
    }),
  signSummary: (id: string, version: number) =>
    api<DischargeSummary>(`${admissionPath(id)}/discharge-summary/sign`, { method: 'POST', headers: ifMatch(version) }),

  indents: (wardCode?: string, statuses?: IndentStatus[]) => {
    const query = new URLSearchParams();
    if (wardCode) query.set('ward', wardCode);
    if (statuses?.length) query.set('status', statuses.join(','));
    const qs = query.toString();
    return api<Indent[]>(`/api/v1/pharmacy/indents${qs ? `?${qs}` : ''}`);
  },
  indent: (id: string) => api<Indent>(`/api/v1/pharmacy/indents/${enc(id)}`),
  /** What an issued indent sent out, batch by batch, and how much has come back. */
  issuedBatches: (id: string) => api<IssuedBatch[]>(`/api/v1/pharmacy/indents/${enc(id)}/batches`),
  returnToStock: (id: string, lines: { batchId: string; quantity: number }[], reason?: string) =>
    api<IssuedBatch[]>(`/api/v1/pharmacy/indents/${enc(id)}/returns`, { method: 'POST', body: { lines, reason } }),
  indentItems: (q: string, signal?: AbortSignal) => api<IndentItem[]>(`/api/v1/pharmacy/indents/items?q=${enc(q)}`, { signal }),
  raiseIndent: (input: IndentInput) => api<Indent>('/api/v1/pharmacy/indents', { method: 'POST', body: input }),
  replaceIndent: (indent: Indent, input: IndentInput) =>
    api<Indent>(`/api/v1/pharmacy/indents/${enc(indent.id)}`, { method: 'PUT', body: input, headers: ifMatch(indent.version) }),
  submitIndent: (id: string) => api<Indent>(`/api/v1/pharmacy/indents/${enc(id)}/submit`, { method: 'POST' }),
  cancelIndent: (id: string, reason: string) =>
    api<Indent>(`/api/v1/pharmacy/indents/${enc(id)}/cancel`, { method: 'POST', body: { reason } }),
  issueIndent: (id: string, lines: { lineId: string; quantity: number }[]) =>
    api<Indent>(`/api/v1/pharmacy/indents/${enc(id)}/issue`, { method: 'POST', body: { lines } }),
};
