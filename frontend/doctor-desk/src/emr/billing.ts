// Rules behind the billing counter. The Billing Service and the database are the authority
// (totals are computed there; claims follow a strict lifecycle); these mirror them so the counter
// can say what is wrong before a round trip and offer only the actions that will work.

import type { ClaimStatus, Outcome, PackageDefinition, PolicyInput } from '../api/billing';
import type { Bill, BillLine, PaymentMode, Rate } from '../api/frontoffice';

/** Charges the counter never adds by hand: the engine's, the OPD slip's own, packages, pharmacy sales. */
const NOT_DESK = new Set(['ADMISSION', 'BED', 'NURSING', 'REGISTRATION', 'CONSULTATION', 'PACKAGE', 'PHARMACY']);

export const deskServices = (rates: Rate[]) => rates.filter((r) => !NOT_DESK.has(r.category));

export type LineKind = 'package' | 'covered' | 'system' | 'visit' | 'order' | 'desk';

/** What a bill line is, for the counter: it decides the badge and the actions offered. */
export function lineKind(line: BillLine): LineKind {
  if (line.source === 'PACKAGE') return 'package';
  if (line.coveredBy) return 'covered';
  if (line.automatic) return 'system';
  if (line.source === 'OPD_VISIT') return 'visit';
  if (line.source === 'SERVICE_ORDER') return 'order';
  return 'desk';
}

export const LINE_KIND_LABEL: Record<LineKind, string> = {
  package: 'Package',
  covered: 'In package',
  system: 'System',
  visit: 'Visit',
  order: 'Ordered',
  desk: 'Desk',
};

const isOpen = (bill: Bill) => bill.status === 'DRAFT' || bill.status === 'INTERIM';

/** Removing a package's own line takes the package off; system lines follow the stay. */
export const canRemove = (bill: Bill, line: BillLine) => isOpen(bill) && bill.billType === 'IPD' && !line.automatic;

/** Discounts: an administrator's, on a charged line of an open bill (not the engine's, not in a package). */
export const canDiscount = (bill: Bill, line: BillLine, admin: boolean) =>
  admin && isOpen(bill) && !line.automatic && !line.coveredBy && line.grossAmount > 0;

/** What to collect from the patient now: the balance, less what a payer still owes on a claim. */
export function collectible(bill: Bill): number {
  const due = bill.insurance ? bill.insurance.patientDue : bill.totals.balanceDue;
  return Math.max(0, round2(due));
}

export const refundable = (bill: Bill) => Math.max(0, round2(-bill.totals.balanceDue));

export type PaymentKind = 'SETTLEMENT' | 'REFUND' | 'ADVANCE';

export function paymentProblems(kind: PaymentKind, mode: PaymentMode, amountText: string, reference: string,
  limit: number | null): string[] {
  const problems: string[] = [];
  const amount = Number(amountText);
  if (!amountText.trim() || !Number.isFinite(amount) || amount <= 0) problems.push('Enter the amount');
  else if (!/^\d+(\.\d{1,2})?$/.test(amountText.trim())) problems.push('Amount in rupees and paise (two decimals at most)');
  else if (limit !== null && amount > limit + 0.001) {
    problems.push(kind === 'REFUND' ? `At most ₹${limit.toFixed(2)} can be refunded` : `Only ₹${limit.toFixed(2)} is due from the patient`);
  }
  if (mode !== 'CASH' && !reference.trim()) problems.push('Enter the transaction reference (UPI RRN, card approval code, cheque number)');
  return problems;
}

// ---------------------------------------------------------------- claims

export const CLAIM_LABEL: Record<ClaimStatus, string> = {
  DRAFT: 'Pre-auth',
  SUBMITTED: 'Submitted',
  APPROVED: 'Approved',
  PARTIAL: 'Part approved',
  REJECTED: 'Rejected',
  SETTLED: 'Settled',
};

export const CLAIM_TONE: Record<ClaimStatus, 'slate' | 'amber' | 'emerald' | 'red' | 'indigo' | 'sky'> = {
  DRAFT: 'slate',
  SUBMITTED: 'amber',
  APPROVED: 'sky',
  PARTIAL: 'indigo',
  REJECTED: 'red',
  SETTLED: 'emerald',
};

/** The one step a claim can take next. */
export function claimNext(status: ClaimStatus): 'submit' | 'decide' | 'settle' | null {
  switch (status) {
    case 'DRAFT': return 'submit';
    case 'SUBMITTED': return 'decide';
    case 'APPROVED': case 'PARTIAL': return 'settle';
    default: return null;
  }
}

export function decisionProblems(outcome: Outcome, approvedText: string, claimed: number, reason: string): string[] {
  const problems: string[] = [];
  if (outcome === 'PARTIAL') {
    const approved = Number(approvedText);
    if (!approvedText.trim() || !Number.isFinite(approved) || approved <= 0 || approved >= claimed) {
      problems.push(`A partial approval is more than ₹0 and less than the ₹${claimed.toFixed(2)} claimed`);
    }
  }
  if (outcome === 'REJECTED' && !reason.trim()) problems.push("Record the payer's reason for rejecting");
  return problems;
}

// ---------------------------------------------------------------- policies and packages

/** A bare 12-digit number would be an Aadhaar number, which is never stored. */
export const aadhaarLike = (value: string | undefined) => !!value && /^\d{12}$/.test(value.replace(/[\s-]/g, ''));

const CARD = /^[A-Za-z0-9][A-Za-z0-9/ -]{2,49}$/;

export function policyProblems(p: PolicyInput): string[] {
  const problems: string[] = [];
  if (!p.payerCode) problems.push('Choose the scheme or insurer');
  if (aadhaarLike(p.policyNumber) || aadhaarLike(p.memberId)) {
    problems.push('That looks like an Aadhaar number, which is never stored: enter the ID on the scheme card or policy');
  } else if (!CARD.test(p.policyNumber.trim())) {
    problems.push('Card / policy number: 3 to 50 letters, digits, spaces, / or -');
  }
  if (p.relation !== 'SELF' && !p.holderName?.trim()) problems.push("Enter the card holder's name");
  if (p.validFrom && p.validTo && p.validTo < p.validFrom) problems.push('Valid to is before valid from');
  if (p.sumInsured !== undefined && (!Number.isFinite(p.sumInsured) || p.sumInsured < 0)) problems.push('Sum insured is an amount');
  return problems;
}

export function packageProblems(d: PackageDefinition, creating: boolean): string[] {
  const problems: string[] = [];
  if (creating && !/^[A-Za-z0-9-]{2,16}$/.test(d.code ?? '')) problems.push('Code: 2 to 16 letters, digits or -');
  if (creating && !(d.name ?? '').trim()) problems.push('Name the package');
  if (!Number.isInteger(d.validityDays) || d.validityDays < 1 || d.validityDays > 60) problems.push('Validity: 1 to 60 days');
  if (!d.inclusions.trim()) problems.push('List what the package includes');
  if ((d.services ?? []).length === 0) problems.push('Map at least one service the package covers');
  (d.prices ?? []).forEach((p) => {
    if (!Number.isFinite(p.amount) || p.amount < 0) problems.push(`Price for ${p.planCode}: an amount`);
  });
  return problems;
}

/** "Valid until 13 Dec 2027 (paid 13 Dec 2026)" or "Registration due". */
export function registrationText(r: { due: boolean; lastPaidOn?: string; validUntil?: string }): string {
  if (r.due) return r.lastPaidOn ? `Registration due (last paid ${day(r.lastPaidOn)}, expired)` : 'Registration due (first visit)';
  return `Registration valid until ${day(r.validUntil!)} (paid ${day(r.lastPaidOn!)})`;
}

const day = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

function round2(n: number) {
  return Math.round(n * 100) / 100;
}
