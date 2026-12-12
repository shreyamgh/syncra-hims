// Rules behind the front-office screens; the Patient and Billing services enforce the same.
import type { AbhaProfile, ScanShare } from '../api/abha';
import type { BedStatus, BoardEntry, Patient, PatientDetails, VisitType } from '../api/frontoffice';
import type { Gender, Priority } from '../api/types';

const MOBILE = /^[6-9]\d{9}$/;

export interface RegistrationDraft {
  title: string;
  firstName: string;
  middleName: string;
  lastName: string;
  gender: Gender | '';
  ageBy: 'DOB' | 'AGE';
  dateOfBirth: string;
  ageYears: string;
  mobile: string;
  relationType: string;
  relationName: string;
  line: string;
  cityVillage: string;
  district: string;
  state: string;
  pincode: string;
  abhaNumber: string;
  abhaAddress: string;
}

export const emptyRegistration = (): RegistrationDraft => ({
  title: '', firstName: '', middleName: '', lastName: '', gender: '', ageBy: 'DOB', dateOfBirth: '', ageYears: '', mobile: '',
  relationType: '', relationName: '', line: '', cityVillage: '', district: '', state: '', pincode: '', abhaNumber: '', abhaAddress: '',
});

const TITLES = ['Mr', 'Mrs', 'Ms', 'Miss', 'Master', 'Baby', 'Shri', 'Smt', 'Kumari', 'Dr'];

/** The form filled from a stored record, to edit it. An estimated date of birth is edited as an age. */
export function fromPatient(p: Patient): RegistrationDraft {
  return {
    title: p.title && TITLES.includes(p.title) ? p.title : '',
    firstName: p.firstName ?? '',
    middleName: p.middleName ?? '',
    lastName: p.lastName ?? '',
    gender: p.gender,
    ageBy: p.dobEstimated || !p.dateOfBirth ? 'AGE' : 'DOB',
    dateOfBirth: p.dobEstimated ? '' : p.dateOfBirth ?? '',
    ageYears: p.dobEstimated && p.ageYears !== undefined ? String(p.ageYears) : '',
    mobile: p.mobile ?? '',
    relationType: p.relationType ?? '',
    relationName: p.relationName ?? '',
    line: p.address?.line ?? '',
    cityVillage: p.address?.cityVillage ?? '',
    district: p.address?.district ?? '',
    state: p.address?.state ?? '',
    pincode: p.address?.pincode ?? '',
    abhaNumber: p.abhaNumber ?? '',
    abhaAddress: p.abhaAddress ?? '',
  };
}

/**
 * The edit to send for a stored record. An edit replaces the whole record, so everything the form
 * does not show (blood group, email, emergency contact, the ABHA and its verification…) is sent back
 * unchanged, and an untouched estimated date of birth stays an estimate.
 */
export function toUpdateDetails(original: Patient, d: RegistrationDraft): PatientDetails {
  const edited = toPatientDetails(d);
  let age: Pick<PatientDetails, 'dateOfBirth' | 'dobEstimated' | 'ageYears'>;
  if (d.ageBy === 'AGE' && original.dobEstimated && original.dateOfBirth && d.ageYears.trim() === String(original.ageYears ?? '')) {
    age = { dateOfBirth: original.dateOfBirth, dobEstimated: true, ageYears: undefined };
  } else {
    age = { dateOfBirth: edited.dateOfBirth, dobEstimated: undefined, ageYears: edited.ageYears };
  }
  return {
    ...edited,
    ...age,
    bloodGroup: original.bloodGroup,
    maritalStatus: original.maritalStatus,
    alternateMobile: original.alternateMobile,
    email: original.email,
    emergencyContact: original.emergencyContact,
    confidential: original.confidential,
    // The ABHA is set by verification, never typed over in an edit.
    abhaNumber: original.abhaNumber,
    abhaAddress: original.abhaAddress,
  };
}

const genderOf = (g?: string): Gender | '' => (g === 'M' || g === 'F' || g === 'O' ? g : g === 'T' ? 'O' : '');
const pad = (n: number) => String(n).padStart(2, '0');

/** A full date of birth from its parts, when all three are known (yyyy-mm-dd). */
function dob(year?: number, month?: number, day?: number): string {
  return year && month && day ? `${year}-${pad(month)}-${pad(day)}` : '';
}

/** Age in whole years from a year of birth only (an estimate). */
function ageFromYear(year: number | undefined, today: string): string {
  return year ? String(Math.max(0, Number(today.slice(0, 4)) - year)) : '';
}

/** A registration started from a verified ABHA profile (the ABHA itself is attached after registering). */
export function fromAbhaProfile(profile: AbhaProfile, today: string): RegistrationDraft {
  const birth = dob(profile.yearOfBirth, profile.monthOfBirth, profile.dayOfBirth);
  const [first = '', ...rest] = (profile.name ?? '').trim().split(/\s+/);
  return {
    ...emptyRegistration(),
    firstName: profile.firstName ?? first,
    middleName: profile.middleName ?? (profile.firstName ? '' : rest.slice(0, -1).join(' ')),
    lastName: profile.lastName ?? (profile.firstName ? '' : rest.slice(-1).join('')),
    gender: genderOf(profile.gender),
    ageBy: birth ? 'DOB' : 'AGE',
    dateOfBirth: birth,
    ageYears: birth ? '' : ageFromYear(profile.yearOfBirth, today),
    mobile: profile.mobile && /^[6-9]\d{9}$/.test(profile.mobile) ? profile.mobile : '',
    line: profile.address ?? '',
    district: profile.districtName ?? '',
    state: profile.stateName ?? '',
    pincode: profile.pincode ?? '',
  };
}

/** A registration started from a Scan & Share profile shared by the patient's app. */
export function fromShare(share: ScanShare, today: string): RegistrationDraft {
  return fromAbhaProfile({
    name: share.name, gender: share.gender, yearOfBirth: share.yearOfBirth, monthOfBirth: share.monthOfBirth,
    dayOfBirth: share.dayOfBirth, mobile: share.mobile, address: share.addressLine, districtName: share.districtName,
    stateName: share.stateName, pincode: share.pincode,
  }, today);
}

export type SearchKind = 'UHID' | 'MOBILE' | 'ABHA_NUMBER' | 'ABHA_ADDRESS' | 'NAME';

/** How the Patient Service will read a search, so the desk can say what it is looking for. */
export function searchKind(query: string): SearchKind | null {
  const q = query.trim();
  if (q.length < 3) return null;
  const digits = q.replace(/[\s-]/g, '');
  if (/^SYNC-?\d{8}-?\d{4}$/i.test(q)) return 'UHID';
  if (/^[6-9]\d{9}$/.test(digits)) return 'MOBILE';
  if (/^\d{14}$/.test(digits)) return 'ABHA_NUMBER';
  if (/^[A-Za-z0-9._-]+@[a-z]+$/.test(q)) return 'ABHA_ADDRESS';
  return 'NAME';
}

export const SEARCH_KIND_LABEL: Record<SearchKind, string> = {
  UHID: 'UHID', MOBILE: 'Mobile number', ABHA_NUMBER: 'ABHA number', ABHA_ADDRESS: 'ABHA address', NAME: 'Name (fuzzy)',
};

/** The priority the server gives a token when the desk leaves it automatic. */
export function autoPriority(visitType: VisitType, ageYears: number | undefined): Priority {
  if (visitType === 'EMERGENCY') return 'EMERGENCY';
  if (ageYears !== undefined && ageYears >= 60) return 'SENIOR_CITIZEN';
  if (ageYears !== undefined && ageYears < 5) return 'CHILD_UNDER_5';
  return 'NORMAL';
}

export const PRIORITY_LABEL: Record<Priority, string> = {
  EMERGENCY: 'Emergency', SENIOR_CITIZEN: 'Senior citizen (60+)', PREGNANT: 'Pregnant', DIFFERENTLY_ABLED: 'Differently abled',
  CHILD_UNDER_5: 'Child under 5', NORMAL: 'Normal',
};

/** Age in whole years for a draft (from the date of birth, or as typed), for duplicate comparison. */
export function draftAge(d: RegistrationDraft, today: string): number | undefined {
  if (d.ageBy === 'AGE') return d.ageYears.trim() ? Number(d.ageYears) : undefined;
  if (!d.dateOfBirth) return undefined;
  const [y, m, day] = d.dateOfBirth.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  return ty! - y! - (tm! < m! || (tm === m && td! < day!) ? 1 : 0);
}

const blank = (v: string) => (v.trim() ? v.trim() : undefined);

export function toPatientDetails(d: RegistrationDraft): PatientDetails {
  const address = { line: blank(d.line), cityVillage: blank(d.cityVillage), district: blank(d.district), state: blank(d.state), pincode: blank(d.pincode) };
  return {
    title: blank(d.title),
    firstName: d.firstName.trim(),
    middleName: blank(d.middleName),
    lastName: blank(d.lastName),
    gender: d.gender as Gender,
    dateOfBirth: d.ageBy === 'DOB' ? blank(d.dateOfBirth) : undefined,
    ageYears: d.ageBy === 'AGE' && d.ageYears.trim() ? Number(d.ageYears) : undefined,
    mobile: blank(d.mobile),
    relationType: blank(d.relationType),
    relationName: blank(d.relationName),
    address: Object.values(address).some(Boolean) ? address : undefined,
    abhaNumber: blank(d.abhaNumber),
    abhaAddress: blank(d.abhaAddress),
  };
}


/** What stops a registration, in the receptionist's words (today is yyyy-mm-dd). */
export function registrationProblems(d: RegistrationDraft, today = new Date().toISOString().slice(0, 10)): string[] {
  const problems: string[] = [];
  if (!d.firstName.trim()) problems.push('Enter the first name');
  if (!d.gender) problems.push('Choose the sex');
  if (d.ageBy === 'DOB') {
    if (!d.dateOfBirth) problems.push('Enter the date of birth, or switch to age in years');
    else if (d.dateOfBirth > today) problems.push('The date of birth is in the future');
  } else {
    const age = Number(d.ageYears);
    if (!d.ageYears.trim() || !Number.isInteger(age) || age < 0 || age > 125) problems.push('Enter the age in whole years (0 to 125)');
  }
  if (!d.mobile.trim()) problems.push('Enter a mobile number (the patient’s or a relative’s)');
  else if (!MOBILE.test(d.mobile.trim())) problems.push('The mobile number must be 10 digits starting with 6, 7, 8 or 9');
  if (d.pincode.trim() && !/^[1-9]\d{5}$/.test(d.pincode.trim())) problems.push('The PIN code must be 6 digits');
  if (d.abhaNumber.trim() && !/^\d{2}-?\d{4}-?\d{4}-?\d{4}$/.test(d.abhaNumber.trim())) problems.push('The ABHA number has 14 digits');
  if (d.relationType && !d.relationName.trim()) problems.push('Give the name for the relation chosen');
  return problems;
}

export const BED_TONE: Record<BedStatus, string> = {
  AVAILABLE: 'border-emerald-300 bg-emerald-50 text-emerald-900',
  OCCUPIED: 'border-indigo-300 bg-white text-slate-900',
  RESERVED: 'border-amber-300 bg-amber-50 text-amber-900',
  CLEANING: 'border-sky-300 bg-sky-50 text-sky-900',
  MAINTENANCE: 'border-slate-300 bg-slate-100 text-slate-500',
  BLOCKED: 'border-slate-300 bg-slate-100 text-slate-500',
};

/** Beds grouped by ward, in board order. */
export function byWard(board: BoardEntry[]): { wardCode: string; wardName: string; beds: BoardEntry[] }[] {
  const wards = new Map<string, { wardCode: string; wardName: string; beds: BoardEntry[] }>();
  for (const bed of board) {
    const ward = wards.get(bed.wardCode) ?? { wardCode: bed.wardCode, wardName: bed.wardName, beds: [] };
    ward.beds.push(bed);
    wards.set(bed.wardCode, ward);
  }
  return [...wards.values()];
}

/** Days in hospital by the midnight census (a same-day stay counts as one). */
export function daysAdmitted(admittedAt: string, now = new Date()): number {
  const ist = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const days = Math.round((Date.parse(ist(now)) - Date.parse(ist(new Date(admittedAt)))) / 86_400_000);
  return Math.max(1, days);
}
