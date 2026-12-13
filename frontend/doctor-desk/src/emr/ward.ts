// Rules behind the nursing station. The Patient and Pharmacy services are the authority (the
// database enforces bed, MAR and indent rules); these mirror them so the desk can say what is
// wrong before a round trip, and lay the ward out for the eye.

import type { BedStatus, BoardEntry } from '../api/frontoffice';
import type {
  Administration, DischargeMedication, FinalDiagnosis, IndentItemType, IndentStatus, MarItem, Sections, VitalsInput,
} from '../api/ward';

// ---------------------------------------------------------------- bed board

/** Housekeeping moves a nurse may make from each state (as {@code BedStatus.MANUAL_FROM}). */
export const BED_ACTIONS: Record<BedStatus, { to: BedStatus; label: string }[]> = {
  AVAILABLE: [{ to: 'RESERVED', label: 'Reserve' }, { to: 'MAINTENANCE', label: 'Maintenance' }, { to: 'BLOCKED', label: 'Block' }],
  CLEANING: [{ to: 'AVAILABLE', label: 'Mark clean' }, { to: 'MAINTENANCE', label: 'Maintenance' }, { to: 'BLOCKED', label: 'Block' }],
  MAINTENANCE: [{ to: 'AVAILABLE', label: 'Back in service' }, { to: 'BLOCKED', label: 'Block' }],
  BLOCKED: [{ to: 'AVAILABLE', label: 'Unblock' }, { to: 'MAINTENANCE', label: 'Maintenance' }],
  RESERVED: [{ to: 'AVAILABLE', label: 'Release' }],
  OCCUPIED: [],
};

export const BED_STATUSES: BedStatus[] = ['AVAILABLE', 'OCCUPIED', 'RESERVED', 'CLEANING', 'MAINTENANCE', 'BLOCKED'];

export interface WardGroup {
  wardCode: string;
  wardName: string;
  wardType: string;
  beds: BoardEntry[];
  counts: Record<BedStatus, number>;
}

const zero = (): Record<BedStatus, number> => ({ AVAILABLE: 0, OCCUPIED: 0, RESERVED: 0, CLEANING: 0, MAINTENANCE: 0, BLOCKED: 0 });

/** Beds by ward in board order, with a count of each state. */
export function wardGroups(board: BoardEntry[]): WardGroup[] {
  const wards = new Map<string, WardGroup>();
  for (const bed of board) {
    const ward = wards.get(bed.wardCode)
      ?? { wardCode: bed.wardCode, wardName: bed.wardName, wardType: bed.wardType, beds: [], counts: zero() };
    ward.beds.push(bed);
    ward.counts[bed.bedStatus] += 1;
    wards.set(bed.wardCode, ward);
  }
  return [...wards.values()];
}

export function totals(board: BoardEntry[]): Record<BedStatus, number> {
  const counts = zero();
  for (const bed of board) counts[bed.bedStatus] += 1;
  return counts;
}

/** Board entries matching a search (bed, UHID, name or admission number). */
export function matchesBed(bed: BoardEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const o = bed.occupant;
  return [bed.bedCode, o?.uhid, o?.patientName, o?.admissionNumber, o?.admittingDoctor]
    .some((v) => v?.toLowerCase().includes(q));
}

// ---------------------------------------------------------------- MAR

/** Scheduled doses in a day for a frequency; null when given as needed (SOS, STAT, other). */
export function dosesPerDay(frequency: string | undefined): number | null {
  switch (frequency) {
    case 'OD': case 'HS': case 'WEEKLY': case 'ALT_DAYS': return 1;
    case 'BD': return 2;
    case 'TDS': case 'Q8H': return 3;
    case 'QID': case 'Q6H': return 4;
    case 'Q4H': return 6;
    default: return null;
  }
}

export const charted = (item: MarItem): Administration[] => item.administrations.filter((a) => !a.enteredInError);

export type DoseState = 'STOPPED' | 'PRN' | 'DUE' | 'DONE';

/** Where a medicine stands for the day shown: doses given against those scheduled. */
export function doseState(item: MarItem): { state: DoseState; given: number; scheduled: number | null } {
  const given = charted(item).filter((a) => a.status === 'GIVEN').length;
  const scheduled = dosesPerDay(item.frequency);
  if (!item.active) return { state: 'STOPPED', given, scheduled };
  if (scheduled === null) return { state: 'PRN', given, scheduled };
  // A dose not given (held, refused…) still accounts for that slot.
  const accounted = charted(item).length;
  return { state: accounted >= scheduled ? 'DONE' : 'DUE', given, scheduled };
}

/** "1 tab · oral · TDS · after food" */
export function regimen(item: Pick<MarItem, 'dose' | 'route' | 'frequency' | 'timing'>): string {
  return [item.dose, item.route?.toLowerCase(), item.frequency,
    item.timing && item.timing !== 'ANY' ? item.timing.replace(/_/g, ' ').toLowerCase() : undefined]
    .filter(Boolean).join(' · ');
}

/** Problems with a dose about to be charted. */
export function doseProblems(status: string, reason: string, at: string, now = new Date()): string[] {
  const problems: string[] = [];
  if (status !== 'GIVEN' && !reason.trim()) problems.push('Say why the dose was not given');
  if (at) {
    const when = new Date(at);
    if (Number.isNaN(when.getTime())) problems.push('Enter a valid time');
    else if (when.getTime() - now.getTime() > 10 * 60_000) problems.push('A dose cannot be charted in the future');
  }
  return problems;
}

// ---------------------------------------------------------------- vitals

const VITAL_LIMITS: { key: keyof VitalsInput; label: string; min: number; max: number; integer: boolean }[] = [
  { key: 'temperatureC', label: 'Temperature', min: 25, max: 45, integer: false },
  { key: 'pulseBpm', label: 'Pulse', min: 20, max: 250, integer: true },
  { key: 'respiratoryRate', label: 'Respiratory rate', min: 4, max: 80, integer: true },
  { key: 'bpSystolic', label: 'Systolic BP', min: 40, max: 300, integer: true },
  { key: 'bpDiastolic', label: 'Diastolic BP', min: 20, max: 200, integer: true },
  { key: 'spo2Percent', label: 'SpO₂', min: 30, max: 100, integer: true },
  { key: 'weightKg', label: 'Weight', min: 0.3, max: 400, integer: false },
  { key: 'bloodGlucoseMgDl', label: 'Blood glucose', min: 10, max: 1500, integer: true },
  { key: 'painScore', label: 'Pain score', min: 0, max: 10, integer: true },
];

export type VitalsForm = Partial<Record<keyof VitalsInput, string>>;

/** The vitals to send and any problems, from what was typed (blank fields are left out). */
export function vitalsPayload(form: VitalsForm): { vitals: VitalsInput; problems: string[] } {
  const vitals: VitalsInput = {};
  const problems: string[] = [];
  for (const limit of VITAL_LIMITS) {
    const text = form[limit.key]?.trim();
    if (!text) continue;
    const value = Number(text);
    if (!Number.isFinite(value) || (limit.integer && !Number.isInteger(value))) {
      problems.push(`${limit.label}: enter ${limit.integer ? 'a whole number' : 'a number'}`);
    } else if (value < limit.min || value > limit.max) {
      problems.push(`${limit.label} must be between ${limit.min} and ${limit.max}`);
    } else {
      vitals[limit.key] = value;
    }
  }
  if (vitals.bpSystolic !== undefined && vitals.bpDiastolic !== undefined && vitals.bpSystolic <= vitals.bpDiastolic) {
    problems.push('Systolic pressure must be higher than diastolic');
  }
  if (problems.length === 0 && Object.keys(vitals).length === 0) problems.push('Enter at least one reading');
  return { vitals, problems };
}

// ---------------------------------------------------------------- discharge summary

export const ICD10 = /^[A-Za-z][0-9]{2}(\.[0-9A-Za-z]{1,4})?$/;

export const MISSING_LABEL: Record<string, string> = {
  finalDiagnoses: 'Add at least one final diagnosis',
  hospitalCourse: 'Write the hospital course',
  followUpAdvice: 'Write the follow-up advice',
  onePrimaryDiagnosis: 'Mark only one diagnosis as primary',
};

export function emptySections(): Sections {
  return { finalDiagnoses: [], procedures: [], dischargeMedications: [] };
}

/** A new summary starts from the stay's recorded diagnoses and current medicines. */
export function startingSections(suggestions: { diagnoses: FinalDiagnosis[]; medications: DischargeMedication[] }): Sections {
  const diagnoses = suggestions.diagnoses.map((d) => ({ ...d }));
  if (diagnoses.length > 0 && !diagnoses.some((d) => d.primary)) diagnoses[0] = { ...diagnoses[0]!, primary: true };
  return { ...emptySections(), finalDiagnoses: diagnoses, dischargeMedications: suggestions.medications.map((m) => ({ ...m })) };
}

/** Problems that stop a draft being saved (the server would refuse it). */
export function sectionProblems(s: Sections): string[] {
  const problems: string[] = [];
  s.finalDiagnoses.forEach((d, i) => {
    if (!d.description.trim()) problems.push(`Diagnosis ${i + 1}: describe it or remove the row`);
    if (d.icd10Code?.trim() && !ICD10.test(d.icd10Code.trim())) problems.push(`Diagnosis ${i + 1}: ICD-10 code like J18.9`);
  });
  s.procedures.forEach((p, i) => {
    if (!p.name.trim()) problems.push(`Procedure ${i + 1}: name it or remove the row`);
  });
  s.dischargeMedications.forEach((m, i) => {
    if (!m.drugText.trim()) problems.push(`Medicine ${i + 1}: name it or remove the row`);
    if (m.durationDays !== undefined && (!Number.isInteger(m.durationDays) || m.durationDays < 1 || m.durationDays > 365)) {
      problems.push(`Medicine ${i + 1}: days between 1 and 365`);
    }
  });
  return problems;
}

/** What is still needed before signing (as the server's {@code Sections.missing()}). */
export function missingForSign(s: Sections): string[] {
  const missing: string[] = [];
  if (s.finalDiagnoses.length === 0) missing.push('finalDiagnoses');
  if (!s.hospitalCourse?.trim()) missing.push('hospitalCourse');
  if (!s.followUpAdvice?.trim()) missing.push('followUpAdvice');
  if (s.finalDiagnoses.filter((d) => d.primary).length > 1) missing.push('onePrimaryDiagnosis');
  return missing;
}

/** The sections as sent: blank optional text left out, ICD-10 upper-cased. */
export function cleanSections(s: Sections): Sections {
  const text = (v: string | undefined) => (v?.trim() ? v.trim() : undefined);
  return {
    finalDiagnoses: s.finalDiagnoses.map((d) => ({ description: d.description.trim(), icd10Code: text(d.icd10Code)?.toUpperCase(), primary: d.primary })),
    hospitalCourse: text(s.hospitalCourse),
    procedures: s.procedures.map((p) => ({ name: p.name.trim(), performedOn: text(p.performedOn), notes: text(p.notes) })),
    conditionAtDischarge: text(s.conditionAtDischarge),
    dischargeMedications: s.dischargeMedications.map((m) => ({
      drugText: m.drugText.trim(), dose: text(m.dose), route: m.route || undefined, frequency: m.frequency || undefined,
      durationDays: m.durationDays, instructions: text(m.instructions),
    })),
    followUpAdvice: text(s.followUpAdvice),
    followUpDate: text(s.followUpDate),
  };
}

// ---------------------------------------------------------------- ward indents

export const INDENT_TONE: Record<IndentStatus, 'slate' | 'amber' | 'emerald' | 'red'> = {
  DRAFT: 'slate',
  SUBMITTED: 'amber',
  ISSUED: 'emerald',
  CANCELLED: 'red',
};

export const INDENT_LABEL: Record<IndentStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Sent',
  ISSUED: 'Issued',
  CANCELLED: 'Cancelled',
};

export interface DraftLine {
  key: string;
  itemType: IndentItemType;
  drugId?: string;
  itemText: string;
  unit?: string;
  quantity: string;
}

export function indentProblems(lines: DraftLine[]): string[] {
  const problems: string[] = [];
  if (lines.length === 0) problems.push('Add at least one item');
  const drugs = new Set<string>();
  lines.forEach((line, i) => {
    const n = i + 1;
    if (line.itemType === 'DRUG' && !line.drugId) problems.push(`Line ${n}: choose the medicine from the formulary`);
    if (line.itemType === 'CONSUMABLE' && !line.itemText.trim()) problems.push(`Line ${n}: name the item`);
    const quantity = Number(line.quantity);
    if (!line.quantity.trim() || !Number.isFinite(quantity) || quantity <= 0 || quantity > 10_000) {
      problems.push(`Line ${n}: quantity between 1 and 10000`);
    }
    if (line.drugId) {
      if (drugs.has(line.drugId)) problems.push(`Line ${n}: ${line.itemText} is already on the indent`);
      drugs.add(line.drugId);
    }
  });
  return problems;
}

/** Issue quantities: one per line, a number from 0 up to what was asked, not all zero. */
export function issueProblems(lines: { itemText: string; requested: number }[], quantities: string[]): string[] {
  const problems: string[] = [];
  lines.forEach((line, i) => {
    const q = Number(quantities[i] ?? '');
    if ((quantities[i] ?? '').trim() === '' || !Number.isFinite(q) || q < 0) problems.push(`${line.itemText}: enter the quantity issued (0 if none)`);
    else if (q > line.requested) problems.push(`${line.itemText}: the ward asked for ${line.requested}`);
  });
  if (problems.length === 0 && quantities.every((q) => Number(q) === 0)) {
    problems.push('Nothing would be issued: cancel the indent with the reason instead');
  }
  return problems;
}
