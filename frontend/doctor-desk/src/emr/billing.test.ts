import { describe, expect, it } from 'vitest';
import type { Bill, BillLine } from '../api/frontoffice';
import {
  aadhaarLike, canDiscount, canRemove, claimNext, collectible, decisionProblems, deskServices, lineKind, packageProblems,
  paymentProblems, policyProblems, refundable, registrationText,
} from './billing';
import { openInBilling, takeBillingFocus } from './billingFocus';

const line = (patch: Partial<BillLine>): BillLine => ({
  lineId: 'l', serviceCode: 'LAB-CBC', category: 'LABORATORY', description: 'Complete Blood Count', quantity: 1, unitPrice: 300,
  grossAmount: 300, discountAmount: 0, gstRate: 0, taxAmount: 0, lineTotal: 300, automatic: false, ...patch,
});
const bill = (patch: Partial<Bill>): Bill => ({
  billId: 'b', title: 'Interim Bill', billType: 'IPD', status: 'INTERIM', patient: { uhid: 'SYNC-20261201-0001', name: 'Ravi', gender: 'M' },
  tariffPlan: 'General', lines: [], receipts: [], createdAt: '2026-12-01T00:00:00Z',
  totals: { gross: 1000, discount: 0, tax: 0, net: 1000, roundOff: 0, payable: 1000, received: 0, refunded: 0, balanceDue: 1000 }, ...patch,
});

describe('bill lines', () => {
  it('knows what each line is', () => {
    expect(lineKind(line({ source: 'PACKAGE', category: 'PACKAGE' }))).toBe('package');
    expect(lineKind(line({ coveredBy: 'Normal Delivery Package', automatic: true }))).toBe('covered');
    expect(lineKind(line({ automatic: true, category: 'BED' }))).toBe('system');
    expect(lineKind(line({ source: 'OPD_VISIT' }))).toBe('visit');
    expect(lineKind(line({ source: 'SERVICE_ORDER' }))).toBe('order');
    expect(lineKind(line({}))).toBe('desk');
  });

  it('never offers to edit the engine’s lines, and discounts only to administrators', () => {
    const open = bill({});
    expect(canRemove(open, line({ automatic: true }))).toBe(false);
    expect(canRemove(open, line({}))).toBe(true);
    expect(canRemove(bill({ status: 'FINAL' }), line({}))).toBe(false);
    expect(canDiscount(open, line({}), false)).toBe(false);
    expect(canDiscount(open, line({}), true)).toBe(true);
    expect(canDiscount(open, line({ coveredBy: 'X', grossAmount: 0 }), true)).toBe(false);
    expect(canDiscount(open, line({ automatic: true }), true)).toBe(false);
  });

  it('offers desk services only (no bed, nursing, registration, consultation or package lines)', () => {
    const rates = ['BED', 'NURSING', 'ADMISSION', 'REGISTRATION', 'CONSULTATION', 'PACKAGE', 'LABORATORY', 'DOCTOR_VISIT']
      .map((category) => ({ serviceCode: category, serviceName: category, category, amount: 1 }));
    expect(deskServices(rates).map((r) => r.category)).toEqual(['LABORATORY', 'DOCTOR_VISIT']);
  });
});

describe('money', () => {
  it('collects only the patient’s share while a payer owes the rest', () => {
    const final = bill({ status: 'FINAL', totals: { ...bill({}).totals, balanceDue: 2400 } });
    expect(collectible(final)).toBe(2400);
    expect(collectible({ ...final, insurance: { claimId: 'c', claimNumber: 'CLM/26-27/000001', status: 'PARTIAL', payerCode: 'PMJAY',
      payerName: 'PM-JAY', payerShare: 2000, payerOutstanding: 2000, settled: 0, patientShare: 400, patientDue: 400 } })).toBe(400);
    expect(refundable(bill({ totals: { ...bill({}).totals, balanceDue: -150 } }))).toBe(150);
    expect(refundable(final)).toBe(0);
  });

  it('checks a payment before it is sent', () => {
    expect(paymentProblems('SETTLEMENT', 'CASH', '400', '', 400)).toEqual([]);
    expect(paymentProblems('SETTLEMENT', 'CASH', '500', '', 400)).toEqual(['Only ₹400.00 is due from the patient']);
    expect(paymentProblems('REFUND', 'CASH', '200', '', 150)).toEqual(['At most ₹150.00 can be refunded']);
    expect(paymentProblems('ADVANCE', 'UPI', '5000', ' ', null)).toEqual([
      'Enter the transaction reference (UPI RRN, card approval code, cheque number)']);
    expect(paymentProblems('ADVANCE', 'CASH', '12.345', '', null)).toEqual(['Amount in rupees and paise (two decimals at most)']);
    expect(paymentProblems('ADVANCE', 'CASH', '', '', null)).toEqual(['Enter the amount']);
  });
});

describe('claims, cards and packages', () => {
  it('moves a claim one step at a time', () => {
    expect(claimNext('DRAFT')).toBe('submit');
    expect(claimNext('SUBMITTED')).toBe('decide');
    expect(claimNext('PARTIAL')).toBe('settle');
    expect(claimNext('SETTLED')).toBeNull();
    expect(claimNext('REJECTED')).toBeNull();
    expect(decisionProblems('PARTIAL', '2660', 2660, '')).toEqual(['A partial approval is more than ₹0 and less than the ₹2660.00 claimed']);
    expect(decisionProblems('PARTIAL', '2400', 2660, '')).toEqual([]);
    expect(decisionProblems('REJECTED', '', 2660, ' ')).toEqual(["Record the payer's reason for rejecting"]);
  });

  it('never takes an Aadhaar number as a card number', () => {
    expect(aadhaarLike('1234 5678 9012')).toBe(true);
    expect(aadhaarLike('PMJ7XK2Q9')).toBe(false);
    expect(policyProblems({ payerCode: 'PMJAY', policyNumber: '1234-5678-9012', relation: 'SELF' })[0]).toMatch(/Aadhaar/);
    expect(policyProblems({ payerCode: 'PMJAY', policyNumber: 'PMJ7XK2Q9', relation: 'SPOUSE' })).toEqual(["Enter the card holder's name"]);
    expect(policyProblems({ payerCode: 'CGHS', policyNumber: 'CG-1100', relation: 'SELF', validFrom: '2026-05-01', validTo: '2026-04-01' }))
      .toEqual(['Valid to is before valid from']);
  });

  it('checks a new package', () => {
    expect(packageProblems({ code: 'x', name: '', validityDays: 0, inclusions: ' ', services: [] }, true)).toEqual([
      'Code: 2 to 16 letters, digits or -', 'Name the package', 'Validity: 1 to 60 days', 'List what the package includes',
      'Map at least one service the package covers']);
    expect(packageProblems({ code: 'PKG-TKR', name: 'Knee', validityDays: 5, inclusions: 'Surgery', services: [{ serviceCode: 'BED-DAY' }] }, true)).toEqual([]);
  });

  it('says whether the registration fee is due', () => {
    expect(registrationText({ due: true })).toBe('Registration due (first visit)');
    expect(registrationText({ due: false, lastPaidOn: '2026-12-13', validUntil: '2027-12-13' }))
      .toBe('Registration valid until 13 Dec 2027 (paid 13 Dec 2026)');
  });

  it('hands a bill to the billing counter once', () => {
    openInBilling({ admissionId: 'adm-1' });
    expect(takeBillingFocus()).toEqual({ admissionId: 'adm-1' });
    expect(takeBillingFocus()).toBeNull();
  });
});
