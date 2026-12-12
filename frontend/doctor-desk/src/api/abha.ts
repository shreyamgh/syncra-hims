// ABDM Milestone 1 at the front desk (ABDM Service): ABHA verification by OTP, ABHA creation
// with Aadhaar, and the Scan & Share queue. The Aadhaar number is sent once, to start an
// enrolment, and is never kept by this app or the server (the server answers with it masked).
import { currentToken } from '../auth/session';
import { api } from './http';

export type AbhaLoginMethod = 'AADHAAR_OTP' | 'MOBILE_OTP';

export interface AbhaProfile {
  abhaNumber?: string;
  abhaAddress?: string;
  name?: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  gender?: string;
  yearOfBirth?: number;
  monthOfBirth?: number;
  dayOfBirth?: number;
  mobile?: string;
  address?: string;
  districtName?: string;
  stateName?: string;
  pincode?: string;
  status?: string;
  kycVerified?: boolean;
}

export interface LinkedAbha {
  patientId: string;
  uhid: string;
  abhaNumber?: string;
  abhaAddress?: string;
  verifiedAt: string;
}

export interface ExistingPatient {
  patientId: string;
  uhid: string;
  name: string;
}

export interface OtpRequested {
  txnId: string;
  message?: string;
  /** Masked by the server, e.g. XX-XXXX-XXXX-1234. */
  abhaNumber: string;
}

export interface Verified {
  verificationId: string;
  profile: AbhaProfile;
  existingPatient?: ExistingPatient;
  linked?: LinkedAbha;
}

export interface EnrolmentStarted {
  enrolmentId: string;
  /** XXXX-XXXX-1234: the only form in which the Aadhaar number ever comes back. */
  aadhaar: string;
  message?: string;
}

export interface EnrolmentCreated {
  enrolmentId: string;
  verificationId: string;
  isNew: boolean;
  profile: AbhaProfile;
  mobileVerificationRequired: boolean;
  existingPatient?: ExistingPatient;
  linked?: LinkedAbha;
}

export interface ScanShare {
  id: string;
  shareDate: string;
  context: string;
  tokenNumber: number;
  abhaNumber?: string;
  abhaAddress?: string;
  name: string;
  gender?: string;
  yearOfBirth?: number;
  monthOfBirth?: number;
  dayOfBirth?: number;
  mobile?: string;
  addressLine?: string;
  districtName?: string;
  stateName?: string;
  pincode?: string;
  matchedPatientId?: string;
  status: 'PENDING' | 'REGISTERED' | 'EXPIRED';
  expiresAt: string;
  registeredPatientId?: string;
  receivedAt: string;
}

const enc = encodeURIComponent;
const enrolment = (id: string) => `/api/v1/abdm/abha/enrolments/${enc(id)}`;

export const abha = {
  requestOtp: (method: AbhaLoginMethod, abhaNumber: string) =>
    api<OtpRequested>('/api/v1/abdm/abha/otp', { method: 'POST', body: { method, abhaNumber } }),
  verify: (method: AbhaLoginMethod, txnId: string, otp: string, abhaNumber: string, patientId?: string) =>
    api<Verified>('/api/v1/abdm/abha/verify', { method: 'POST', body: { method, txnId, otp, abhaNumber, patientId } }),
  link: (patientId: string, verificationId: string) =>
    api<LinkedAbha>(`/api/v1/abdm/patients/${enc(patientId)}/abha`, { method: 'POST', body: { verificationId } }),

  startEnrolment: (aadhaarNumber: string, patientConsent: boolean) =>
    api<EnrolmentStarted>('/api/v1/abdm/abha/enrolments', { method: 'POST', body: { aadhaarNumber, patientConsent } }),
  verifyEnrolment: (enrolmentId: string, otp: string, mobile: string, patientId?: string) =>
    api<EnrolmentCreated>(`${enrolment(enrolmentId)}/verify`, { method: 'POST', body: { otp, mobile, patientId } }),
  mobileOtp: (enrolmentId: string, mobile: string) =>
    api<{ message?: string }>(`${enrolment(enrolmentId)}/mobile/otp`, { method: 'POST', body: { mobile } }),
  verifyMobile: (enrolmentId: string, otp: string) =>
    api<{ mobileVerified: boolean }>(`${enrolment(enrolmentId)}/mobile/verify`, { method: 'POST', body: { otp } }),
  addressSuggestions: (enrolmentId: string) => api<string[]>(`${enrolment(enrolmentId)}/address-suggestions`),
  createAddress: (enrolmentId: string, abhaAddress: string) =>
    api<{ abhaAddress: string; patientUpdated: boolean }>(`${enrolment(enrolmentId)}/address`, { method: 'POST', body: { abhaAddress } }),

  scanShare: (context?: string) => api<ScanShare[]>(`/api/v1/abdm/scan-share${context ? `?context=${enc(context)}` : ''}`),
  registerShare: (shareId: string, patientId: string) =>
    api<LinkedAbha>(`/api/v1/abdm/scan-share/${enc(shareId)}/register`, { method: 'POST', body: { patientId } }),
};

/** Opens the ABHA card (an image or PDF from ABDM) in a new tab, fetched with this tab's sign-in. */
export async function openAbhaCard(enrolmentId: string): Promise<void> {
  const token = currentToken();
  const response = await fetch(`${enrolment(enrolmentId)}/card`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'omit',
  });
  if (!response.ok) throw new Error(`The ABHA card could not be fetched (${response.status})`);
  const url = URL.createObjectURL(await response.blob());
  window.open(url, '_blank', 'noopener');
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
