// The billing counter (Billing Service): OPD slips, IPD bills, payments and admin actions,
// fixed-price packages, payers, patients' policies and claims.
import type { Bill, BillSummary, PaymentInput, Rate, TariffPlan } from './frontoffice';
import { api } from './http';

const enc = encodeURIComponent;
const base = '/api/v1/billing';

// ---------------------------------------------------------------- OPD

export interface OpdVisitRow {
  visitId: string;
  tokenNumber: number;
  visitDate: string;
  department: string;
  visitType: 'NEW' | 'FOLLOW_UP' | 'EMERGENCY' | 'REFERRAL';
  queueStatus: string;
  uhid: string;
  patientName: string;
  gender: string;
  ageYears?: number;
  billId?: string;
  billNumber?: string;
}

export type PreviewKind = 'REGISTRATION' | 'CONSULTATION' | 'ORDER' | 'EXTRA';

export interface PreviewLine {
  serviceCode: string;
  description: string;
  kind: PreviewKind;
  quantity: number;
  unitPrice: number;
  discount: number;
  gstRate: number;
  amount: number;
}

export interface SlipPreview {
  visitId: string;
  tokenNumber: number;
  visitDate: string;
  department: string;
  visitType: string;
  queueStatus: string;
  uhid: string;
  patientName: string;
  tariffPlanCode: string;
  tariffPlanName: string;
  registration: { due: boolean; lastPaidOn?: string; validUntil?: string; validityDays: number };
  lines: PreviewLine[];
  total: number;
  payable: number;
  alreadyBilled?: string;
}

export interface ExtraItem {
  serviceCode: string;
  quantity: number;
  discountAmount?: number;
}

// ---------------------------------------------------------------- packages

export interface PackageInclusion {
  serviceCode: string;
  serviceName: string;
  category: string;
  maxQuantity?: number;
}

export interface BillingPackage {
  id: string;
  code: string;
  name: string;
  department?: string;
  active: boolean;
  validityDays: number;
  inclusions: string;
  exclusions?: string;
  /** Price under the plan and ward class asked for; absent when the plan has none. */
  price?: number;
  gstRate?: number;
  services: PackageInclusion[];
}

export interface PackageDefinition {
  code?: string;
  name?: string;
  departmentCode?: string;
  validityDays: number;
  inclusions: string;
  exclusions?: string;
  services?: { serviceCode: string; maxQuantity?: number }[];
  prices?: { planCode: string; bedCategory?: string; amount: number }[];
  active?: boolean;
}

// ---------------------------------------------------------------- payers, policies, claims

export type PayerType = 'GOVT_SCHEME' | 'INSURANCE' | 'TPA' | 'CORPORATE';

export interface Payer {
  id: string;
  code: string;
  name: string;
  payerType: PayerType;
  scheme?: 'CGHS' | 'PMJAY' | 'ECHS' | 'ESIC' | 'STATE';
  tariffPlanCode: string;
  tariffPlanName: string;
  requiresPreauth: boolean;
  copayPercent: number;
  active: boolean;
  paymentMode: 'GOVT_SCHEME' | 'INSURANCE';
}

export interface PayerInput {
  code?: string;
  name?: string;
  payerType?: PayerType;
  scheme?: string;
  tariffPlanCode?: string;
  requiresPreauth?: boolean;
  copayPercent?: number;
  active?: boolean;
}

export type Relation = 'SELF' | 'SPOUSE' | 'CHILD' | 'PARENT' | 'OTHER';

export interface Policy {
  id: string;
  patientId: string;
  payer: Payer;
  policyNumber: string;
  memberId?: string;
  holderName?: string;
  relation: Relation;
  validFrom?: string;
  validTo?: string;
  sumInsured?: number;
  active: boolean;
  createdAt: string;
}

export interface PolicyInput {
  payerCode: string;
  policyNumber: string;
  memberId?: string;
  holderName?: string;
  relation: Relation;
  validFrom?: string;
  validTo?: string;
  sumInsured?: number;
}

export type ClaimStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'PARTIAL' | 'REJECTED' | 'SETTLED';

export interface Claim {
  id: string;
  claimNumber: string;
  status: ClaimStatus;
  policyId: string;
  patientId: string;
  uhid: string;
  patientName: string;
  admissionId: string;
  admissionNumber: string;
  billId?: string;
  billNumber?: string;
  billPayable?: number;
  payer: Payer;
  policyNumber: string;
  memberId?: string;
  preauthNumber?: string;
  preauthAmount?: number;
  claimedAmount?: number;
  approvedAmount?: number;
  settledAmount?: number;
  payerReference?: string;
  rejectionReason?: string;
  settlementReference?: string;
  receiptNumber?: string;
  remarks?: string;
  submittedAt?: string;
  decidedAt?: string;
  settledAt?: string;
  version: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  payerShare?: number;
}

export type Outcome = 'APPROVED' | 'PARTIAL' | 'REJECTED';

export const billing = {
  plans: () => api<TariffPlan[]>(`${base}/tariffs`),
  rates: (planCode: string, bedCategory = 'ALL') =>
    api<Rate[]>(`${base}/tariffs/${enc(planCode)}/rates?bedCategory=${enc(bedCategory)}`),

  opdVisits: (date?: string, q?: string) => {
    const query = new URLSearchParams();
    if (date) query.set('date', date);
    if (q?.trim()) query.set('q', q.trim());
    const qs = query.toString();
    return api<OpdVisitRow[]>(`${base}/opd-visits${qs ? `?${qs}` : ''}`);
  },
  previewSlip: (visitId: string, tariffPlanCode?: string, items: ExtraItem[] = []) =>
    api<SlipPreview>(`${base}/opd-slips/preview`, { method: 'POST', body: { visitId, tariffPlanCode, items } }),
  issueSlip: (visitId: string, tariffPlanCode: string | undefined, items: ExtraItem[], payment?: PaymentInput) =>
    api<Bill>(`${base}/opd-slips`, { method: 'POST', body: { visitId, tariffPlanCode, items, payment } }),

  admissionBill: (admissionId: string) => api<Bill>(`${base}/admissions/${enc(admissionId)}/bill`),
  refreshBill: (admissionId: string) => api<Bill>(`${base}/admissions/${enc(admissionId)}/bill/refresh`, { method: 'POST' }),
  finalizeBill: (admissionId: string) => api<Bill>(`${base}/admissions/${enc(admissionId)}/bill/finalize`, { method: 'POST' }),
  advance: (admissionId: string, payment: PaymentInput) =>
    api<unknown>(`${base}/admissions/${enc(admissionId)}/advances`, { method: 'POST', body: { payment } }),
  addLine: (billId: string, serviceCode: string, quantity: number, serviceDate?: string) =>
    api<Bill>(`${base}/bills/${enc(billId)}/lines`, { method: 'POST', body: { serviceCode, quantity, serviceDate } }),
  removeLine: (billId: string, lineId: string) =>
    api<Bill>(`${base}/bills/${enc(billId)}/lines/${enc(lineId)}`, { method: 'DELETE' }),
  discountLine: (billId: string, lineId: string, amount: number) =>
    api<Bill>(`${base}/bills/${enc(billId)}/lines/${enc(lineId)}/discount`, { method: 'POST', body: { amount } }),
  applyPackage: (billId: string, packageCode: string, startsOn?: string) =>
    api<Bill>(`${base}/bills/${enc(billId)}/packages`, { method: 'POST', body: { packageCode, startsOn } }),
  removePackage: (billId: string, billPackageId: string) =>
    api<Bill>(`${base}/bills/${enc(billId)}/packages/${enc(billPackageId)}`, { method: 'DELETE' }),

  bills: (uhid: string) => api<BillSummary[]>(`${base}/bills?uhid=${enc(uhid)}`),
  bill: (billId: string) => api<Bill>(`${base}/bills/${enc(billId)}`),
  pay: (billId: string, type: 'SETTLEMENT' | 'REFUND', payment: PaymentInput) =>
    api<Bill>(`${base}/bills/${enc(billId)}/payments`, { method: 'POST', body: { type, payment } }),
  cancelBill: (billId: string, reason: string) =>
    api<Bill>(`${base}/bills/${enc(billId)}/cancel`, { method: 'POST', body: { reason } }),
  voidReceipt: (paymentId: string, reason: string) =>
    api<unknown>(`${base}/payments/${enc(paymentId)}/void`, { method: 'POST', body: { reason } }),

  packages: (plan?: string, bedCategory?: string, all = false) => {
    const query = new URLSearchParams();
    if (plan) query.set('plan', plan);
    if (bedCategory) query.set('bedCategory', bedCategory);
    if (all) query.set('all', 'true');
    const qs = query.toString();
    return api<BillingPackage[]>(`${base}/packages${qs ? `?${qs}` : ''}`);
  },
  createPackage: (definition: PackageDefinition) =>
    api<BillingPackage>(`${base}/packages`, { method: 'POST', body: definition }),
  updatePackage: (code: string, definition: PackageDefinition) =>
    api<BillingPackage>(`${base}/packages/${enc(code)}`, { method: 'PUT', body: definition }),
  repricePackage: (code: string, price: { planCode: string; bedCategory?: string; amount: number }, validFrom?: string) =>
    api<BillingPackage>(`${base}/packages/${enc(code)}/prices`, { method: 'POST', body: { price, validFrom } }),

  payers: (all = false) => api<Payer[]>(`${base}/payers${all ? '?all=true' : ''}`),
  createPayer: (input: PayerInput) => api<Payer>(`${base}/payers`, { method: 'POST', body: input }),
  updatePayer: (code: string, input: PayerInput) => api<Payer>(`${base}/payers/${enc(code)}`, { method: 'PUT', body: input }),

  policies: (uhid: string) => api<Policy[]>(`${base}/patients/${enc(uhid)}/policies`),
  addPolicy: (uhid: string, input: PolicyInput) =>
    api<Policy>(`${base}/patients/${enc(uhid)}/policies`, { method: 'POST', body: input }),
  deactivatePolicy: (policyId: string) => api<Policy>(`${base}/policies/${enc(policyId)}/deactivate`, { method: 'POST' }),

  claims: (statuses?: ClaimStatus[], q?: string) => {
    const query = new URLSearchParams();
    if (statuses?.length) query.set('status', statuses.join(','));
    if (q?.trim()) query.set('q', q.trim());
    const qs = query.toString();
    return api<Claim[]>(`${base}/claims${qs ? `?${qs}` : ''}`);
  },
  claim: (id: string) => api<Claim>(`${base}/claims/${enc(id)}`),
  admissionClaims: (admissionId: string) => api<Claim[]>(`${base}/admissions/${enc(admissionId)}/claims`),
  openClaim: (input: { admissionId: string; policyId: string; preauthNumber?: string; preauthAmount?: number; remarks?: string }) =>
    api<Claim>(`${base}/claims`, { method: 'POST', body: input }),
  updateClaim: (claim: Claim, input: { preauthNumber?: string; preauthAmount?: number; remarks?: string }) =>
    api<Claim>(`${base}/claims/${enc(claim.id)}`, { method: 'PUT', body: input, headers: { 'If-Match': `"${claim.version}"` } }),
  submitClaim: (id: string, claimedAmount?: number) =>
    api<Claim>(`${base}/claims/${enc(id)}/submit`, { method: 'POST', body: { claimedAmount } }),
  decideClaim: (id: string, input: { outcome: Outcome; approvedAmount?: number; payerReference?: string; reason?: string }) =>
    api<Claim>(`${base}/claims/${enc(id)}/decision`, { method: 'POST', body: input }),
  settleClaim: (id: string, reference: string, amount?: number) =>
    api<Claim>(`${base}/claims/${enc(id)}/settlement`, { method: 'POST', body: { reference, amount } }),
};
