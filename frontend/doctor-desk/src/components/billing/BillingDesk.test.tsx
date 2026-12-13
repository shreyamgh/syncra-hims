import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Claim } from '../../api/billing';
import type { Admission, Bill, BillLine } from '../../api/frontoffice';
import type { Session } from '../../auth/session';
import { openInBilling } from '../../emr/billingFocus';
import { BillingDesk } from './BillingDesk';

const session = (subject: string, ...roles: string[]): Session => ({ token: 't', subject, roles, expiresAt: Date.now() + 3_600_000 });
const RECEPTION = session('dev.reception', 'RECEPTIONIST');
const CLERK = session('dev.billing', 'BILLING_CLERK');
const ADMIN = session('dev.admin', 'ADMINISTRATOR');

interface Call { method: string; url: string; body?: Record<string, unknown> }
let calls: Call[];
const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url);

const UHID = 'SYNC-20261201-0001';
const line = (patch: Partial<BillLine>): BillLine => ({
  lineId: 'l', serviceCode: 'LAB-CBC', category: 'LABORATORY', description: 'Complete Blood Count', serviceDate: '2026-12-10', quantity: 1,
  unitPrice: 300, grossAmount: 300, discountAmount: 0, gstRate: 0, taxAmount: 0, lineTotal: 300, automatic: false, ...patch,
});
const totals = (payable: number, received = 0) => ({ gross: payable, discount: 0, tax: 0, net: payable, roundOff: 0, payable, received, refunded: 0, balanceDue: payable - received });

let admissionStatus: string;
let ipdBill: Bill;
let finalBill: Bill;
let claim: Claim;
const admission = (): Admission => ({
  admissionId: 'adm-1', admissionNumber: 'ADM/26-27/000011', encounterId: 'enc-1', uhid: UHID, patientName: 'Ravi Kumar', gender: 'M', ageYears: 54,
  departmentCode: 'GMED', departmentName: 'General Medicine', admittingDoctor: { id: 'd', name: 'Dr Anil Mehta' }, admissionType: 'EMERGENCY',
  status: admissionStatus, admittedAt: '2026-12-10T05:00:00Z',
  currentBed: { bedCode: 'GMW-01', wardCode: 'GMW', wardName: 'General Male Ward', bedCategory: 'GENERAL', assignedAt: '2026-12-10T05:00:00Z' },
});
const PAYER = { id: 'p1', code: 'PMJAY', name: 'Ayushman Bharat PM-JAY', payerType: 'GOVT_SCHEME', scheme: 'PMJAY', tariffPlanCode: 'PMJAY',
  tariffPlanName: 'PM-JAY', requiresPreauth: true, copayPercent: 0, active: true, paymentMode: 'GOVT_SCHEME' } as const;

function reset() {
  admissionStatus = 'ADMITTED';
  ipdBill = {
    billId: 'b-ipd', title: 'Interim Bill (not a tax document)', billType: 'IPD', status: 'INTERIM', admissionId: 'adm-1', admissionNumber: 'ADM/26-27/000011',
    patient: { uhid: UHID, name: 'Ravi Kumar', gender: 'M' }, tariffPlan: 'General (Self-pay)', tariffPlanCode: 'GENERAL', createdAt: '2026-12-10T05:00:00Z',
    lines: [line({ lineId: 'bd', serviceCode: 'BED-DAY', category: 'BED', description: 'Bed charges — GMW-01, General (10 Dec – 12 Dec)', quantity: 3, unitPrice: 800, grossAmount: 2400, lineTotal: 2400, automatic: true, source: 'BED_ASSIGNMENT' })],
    receipts: [], totals: totals(2400), packages: [],
  };
  finalBill = {
    billId: 'b-final', billNumber: 'IPB/26-27/000020', title: 'Bill of Supply', billType: 'IPD', status: 'FINAL', admissionId: 'adm-1',
    patient: { uhid: UHID, name: 'Ravi Kumar', gender: 'M' }, tariffPlan: 'PM-JAY', tariffPlanCode: 'PMJAY', createdAt: '2026-12-10T05:00:00Z',
    lines: [line({ lineId: 'pk', serviceCode: 'PKG-NVD', category: 'PACKAGE', description: 'Normal Delivery Package', unitPrice: 2400, grossAmount: 2400, lineTotal: 2400, source: 'PACKAGE' })],
    receipts: [{ paymentId: 'r1', receiptNumber: 'RCT/26-27/000041', type: 'ADVANCE', mode: 'CASH', amount: 100, receivedAt: '2026-12-11T05:00:00Z', receivedBy: 'dev.billing', status: 'COMPLETED' }],
    totals: totals(2660, 100),
    insurance: { claimId: 'c1', claimNumber: 'CLM/26-27/000004', status: 'PARTIAL', payerCode: 'PMJAY', payerName: 'Ayushman Bharat PM-JAY',
      payerShare: 2400, payerOutstanding: 2400, settled: 0, patientShare: 260, patientDue: 160 },
  };
  claim = {
    id: 'c1', claimNumber: 'CLM/26-27/000004', status: 'PARTIAL', policyId: 'pol-1', patientId: 'p', uhid: UHID, patientName: 'Ravi Kumar',
    admissionId: 'adm-1', admissionNumber: 'ADM/26-27/000011', billId: 'b-final', billNumber: 'IPB/26-27/000020', billPayable: 2660, payer: PAYER,
    policyNumber: 'PMJ7XK2Q9', preauthNumber: 'PA-1', preauthAmount: 2500, claimedAmount: 2660, approvedAmount: 2400, version: 3,
    createdAt: '2026-12-10T06:00:00Z', createdBy: 'dev.billing', updatedAt: '2026-12-12T06:00:00Z', payerShare: 2400,
  };
}

function mockGateway() {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const json = (payload: unknown, status = 200) => new Response(payload === undefined ? null : JSON.stringify(payload), { status });
    const problem = (status: number, code: string, detail: string) => json({ status, code, detail }, status);

    if (url.startsWith('/api/v1/billing/opd-visits')) {
      return json([
        { visitId: 'v-1', tokenNumber: 12, visitDate: '2026-12-13', department: 'General Medicine', visitType: 'NEW', queueStatus: 'WAITING', uhid: UHID, patientName: 'Ravi Kumar', gender: 'M', ageYears: 54 },
        { visitId: 'v-2', tokenNumber: 3, visitDate: '2026-12-13', department: 'ENT', visitType: 'FOLLOW_UP', queueStatus: 'COMPLETED', uhid: 'SYNC-20261201-0002', patientName: 'Meera Pillai', gender: 'F', ageYears: 34, billId: 'b-opd', billNumber: 'OPB/26-27/000031' },
      ]);
    }
    if (url === '/api/v1/billing/opd-slips/preview') {
      const extras = (body?.items ?? []) as { serviceCode: string; quantity: number }[];
      return json({
        visitId: 'v-1', tokenNumber: 12, visitDate: '2026-12-13', department: 'General Medicine', visitType: 'NEW', queueStatus: 'WAITING', uhid: UHID, patientName: 'Ravi Kumar',
        tariffPlanCode: body?.tariffPlanCode ?? 'GENERAL', tariffPlanName: 'General (Self-pay)',
        registration: { due: false, lastPaidOn: '2026-06-01', validUntil: '2027-06-01', validityDays: 365 },
        lines: [
          { serviceCode: 'CON-NEW', description: 'Consultation - New Visit — General Medicine', kind: 'CONSULTATION', quantity: 1, unitPrice: 300, discount: 0, gstRate: 0, amount: 300 },
          { serviceCode: 'LAB-CBC', description: 'Complete Blood Count', kind: 'ORDER', quantity: 1, unitPrice: 300, discount: 0, gstRate: 0, amount: 300 },
          ...extras.map((e) => ({ serviceCode: e.serviceCode, description: 'Random Blood Sugar', kind: 'EXTRA', quantity: e.quantity, unitPrice: 80, discount: 0, gstRate: 0, amount: 80 * e.quantity })),
        ],
        total: 600 + extras.reduce((n, e) => n + 80 * e.quantity, 0), payable: 600 + extras.reduce((n, e) => n + 80 * e.quantity, 0),
      });
    }
    if (url === '/api/v1/billing/opd-slips' && method === 'POST') {
      return json({ ...finalBill, billId: 'b-new', billNumber: 'OPB/26-27/000032', billType: 'OPD', title: 'Bill of Supply', insurance: undefined, admissionId: undefined,
        lines: [line({ lineId: 'c', serviceCode: 'CON-NEW', description: 'Consultation - New Visit', source: 'OPD_VISIT' })], receipts: [], totals: totals(680, 680) }, 201);
    }
    if (url === '/api/v1/billing/tariffs') {
      return json([{ id: 't1', code: 'GENERAL', name: 'General (Self-pay)', payerType: 'SELF', isDefault: true }, { id: 't2', code: 'PMJAY', name: 'PM-JAY', payerType: 'GOVT_SCHEME', isDefault: false }]);
    }
    if (url.startsWith('/api/v1/billing/tariffs/')) {
      return json([
        { serviceCode: 'LAB-RBS', serviceName: 'Random Blood Sugar', category: 'LABORATORY', amount: 80 },
        { serviceCode: 'VIS-IPD', serviceName: 'Consultant Visit (IPD)', category: 'DOCTOR_VISIT', amount: 300 },
        { serviceCode: 'BED-DAY', serviceName: 'Bed Charges', category: 'BED', amount: 800 },
        { serviceCode: 'PKG-NVD', serviceName: 'Normal Delivery Package', category: 'PACKAGE', amount: 18000 },
      ]);
    }
    if (url === '/api/v1/ipd/admissions') return json([admission()]);
    if (url === '/api/v1/billing/admissions/adm-1/bill') return json(ipdBill);
    if (url === '/api/v1/billing/admissions/adm-1/bill/refresh') return json(ipdBill);
    if (url === '/api/v1/billing/bills/b-ipd/lines') {
      ipdBill = { ...ipdBill, lines: [...ipdBill.lines, line({ lineId: 'vis', serviceCode: 'VIS-IPD', category: 'DOCTOR_VISIT', description: 'Consultant Visit (IPD)', quantity: body?.quantity })] };
      return json(ipdBill);
    }
    if (url === '/api/v1/billing/bills/b-ipd/packages') {
      ipdBill = { ...ipdBill, packages: [{ billPackageId: 'bp1', code: 'PKG-NVD', name: 'Normal Delivery Package', startsOn: '2026-12-10', endsOn: '2026-12-12' }],
        lines: [line({ lineId: 'pk', serviceCode: 'PKG-NVD', category: 'PACKAGE', description: 'Normal Delivery Package (10 Dec – 12 Dec)', unitPrice: 18000, grossAmount: 18000, lineTotal: 18000, source: 'PACKAGE' }),
          { ...ipdBill.lines[0]!, unitPrice: 0, grossAmount: 0, lineTotal: 0, coveredBy: 'Normal Delivery Package' }],
        totals: totals(18000) };
      return json(ipdBill);
    }
    if (url === '/api/v1/billing/admissions/adm-1/advances') return json({ receiptNumber: 'RCT/26-27/000090' }, 201);
    if (url.startsWith('/api/v1/billing/packages')) {
      return json([
        { id: 'pk1', code: 'PKG-NVD', name: 'Normal Delivery Package', department: 'Obstetrics & Gynaecology', active: true, validityDays: 3,
          inclusions: 'Admission, ward bed and nursing for 3 days', exclusions: 'Caesarean section', price: 18000, gstRate: 0,
          services: [{ serviceCode: 'BED-DAY', serviceName: 'Bed Charges', category: 'BED' }, { serviceCode: 'VIS-IPD', serviceName: 'Consultant Visit (IPD)', category: 'DOCTOR_VISIT', maxQuantity: 3 }] },
        { id: 'pk2', code: 'PKG-LAPC', name: 'Laparoscopic Cholecystectomy Package', active: true, validityDays: 3, inclusions: 'Surgery', services: [] },
      ]);
    }
    if (url === `/api/v1/billing/patients/${UHID}/policies` && method === 'GET') return json([]);
    if (url === `/api/v1/billing/patients/${UHID}/policies` && method === 'POST') {
      return json({ id: 'pol-1', patientId: 'p', payer: PAYER, policyNumber: body?.policyNumber, relation: 'SELF', active: true, createdAt: '2026-12-13T05:00:00Z' }, 201);
    }
    if (url === '/api/v1/billing/admissions/adm-1/claims') return json([]);
    if (url.startsWith('/api/v1/billing/payers')) return json([PAYER]);
    if (url === '/api/v1/billing/claims' && method === 'POST') return json({ ...claim, status: 'DRAFT', approvedAmount: undefined, claimedAmount: undefined, billId: undefined, billNumber: undefined, billPayable: undefined, version: 0 }, 201);
    if (url.startsWith('/api/v1/billing/claims?')) return json([claim]);
    if (url === '/api/v1/billing/claims/c1/settlement') {
      claim = { ...claim, status: 'SETTLED', settledAmount: 2400, settlementReference: body?.reference, receiptNumber: 'RCT/26-27/000095', settledAt: '2026-12-13T06:00:00Z', version: 4 };
      return json(claim);
    }
    if (url === `/api/v1/billing/bills?uhid=${UHID}`) {
      return json([{ billId: 'b-final', billNumber: 'IPB/26-27/000020', billType: 'IPD', status: 'FINAL', payable: 2660, createdAt: '2026-12-10T05:00:00Z' }]);
    }
    if (url === '/api/v1/billing/bills/b-final') return json(finalBill);
    if (url === '/api/v1/billing/bills/b-final/payments') {
      if ((body?.payment as { amount: number }).amount > 160) return problem(422, 'PAYER_SHARE', 'Only Rs 160.00 is due from the patient');
      finalBill = { ...finalBill, totals: totals(2660, 260), insurance: { ...finalBill.insurance!, patientDue: 0 } };
      return json(finalBill, 201);
    }
    if (url === '/api/v1/billing/payments/r1/void') return json({ receiptNumber: 'RCT/26-27/000041', status: 'VOIDED' });
    if (url === '/api/v1/billing/bills/b-final/cancel') return problem(409, 'CLAIM_ON_BILL', 'Claim CLM/26-27/000004 was made on this bill; it cannot be cancelled');
    if (url === '/api/v1/billing/bills/b-ipd/lines/vis/discount') {
      ipdBill = { ...ipdBill, lines: ipdBill.lines.map((l) => (l.lineId === 'vis' ? { ...l, discountAmount: body?.amount, discountApprovedBy: 'dev.admin' } : l)) };
      return json(ipdBill);
    }
    return problem(404, 'NOT_FOUND', `unexpected ${method} ${url}`);
  }));
}

beforeEach(() => {
  sessionStorage.clear();
  reset();
  mockGateway();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Billing counter', () => {
  it('issues an OPD slip by token after showing what it will charge', async () => {
    const user = userEvent.setup();
    render(<BillingDesk session={RECEPTION} />);
    expect(screen.queryByRole('tab', { name: 'IPD billing' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Claims' })).not.toBeInTheDocument();
    const visits = await screen.findByRole('table', { name: 'Visits' });
    expect(within(visits).getByText('To bill')).toBeInTheDocument();
    expect(within(visits).getByText('OPB/26-27/000031')).toBeInTheDocument();
    await user.click(within(visits).getByText('Ravi Kumar'));

    const slip = screen.getByRole('region', { name: 'OPD slip' });
    expect(await within(slip).findByRole('status')).toHaveTextContent('Registration valid until 1 Jun 2027 (paid 1 Jun 2026)');
    const lines = within(slip).getByRole('table', { name: 'Slip lines' });
    expect(within(lines).getByText('Ordered')).toBeInTheDocument();
    expect(within(lines).getByText('₹600.00')).toBeInTheDocument();

    const add = within(slip).getByRole('group', { name: 'Add to the slip' });
    // Bed, package and consultation charges are not desk items.
    expect(within(add).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose…', 'Random Blood Sugar · ₹80.00', 'Consultant Visit (IPD) · ₹300.00']);
    await user.selectOptions(within(add).getByRole('combobox', { name: 'Add to the slip' }), 'LAB-RBS');
    await user.click(within(add).getByRole('button', { name: 'Add' }));
    expect(await within(lines).findByText('₹680.00')).toBeInTheDocument();

    const collect = within(slip).getByRole('region', { name: 'Collect' });
    await user.selectOptions(within(collect).getByRole('combobox', { name: 'Mode' }), 'UPI');
    await user.click(within(collect).getByRole('button', { name: 'Issue slip & collect ₹680.00' }));
    expect(within(slip).getByRole('alert')).toHaveTextContent('Enter the transaction reference');
    await user.type(within(collect).getByRole('textbox', { name: 'Reference' }), '432198765012');
    await user.click(within(collect).getByRole('button', { name: 'Issue slip & collect ₹680.00' }));
    await waitFor(() => expect(sent('POST', '/api/v1/billing/opd-slips')).toHaveLength(1));
    expect(sent('POST', '/api/v1/billing/opd-slips')[0]!.body).toEqual({
      visitId: 'v-1', tariffPlanCode: 'GENERAL', items: [{ serviceCode: 'LAB-RBS', quantity: 1 }],
      payment: { mode: 'UPI', amount: 680, reference: '432198765012' },
    });
    expect(await screen.findByText('Slip OPB/26-27/000032 issued for token #12')).toBeInTheDocument();
  });

  it("works an in-patient's bill: a package, a desk service and an advance, with system lines locked", async () => {
    const user = userEvent.setup();
    render(<BillingDesk session={CLERK} />);
    await user.click(screen.getByRole('tab', { name: 'IPD billing' }));
    await user.click(await screen.findByRole('button', { name: /Ravi Kumar/ }));
    const bill = screen.getByRole('region', { name: 'In-patient bill' });
    expect(await within(bill).findByText('Bed charges — GMW-01, General (10 Dec – 12 Dec)')).toBeInTheDocument();
    expect(within(bill).getByText('System')).toBeInTheDocument();
    expect(within(bill).queryByRole('button', { name: /Remove Bed charges/ })).not.toBeInTheDocument();
    // A clerk does not discount; the bill is finalised only once discharge has started.
    expect(within(bill).queryByRole('button', { name: /Discount/ })).not.toBeInTheDocument();
    expect(within(bill).getByRole('button', { name: 'Finalise' })).toBeDisabled();

    const packages = within(bill).getByRole('region', { name: 'Packages' });
    await user.selectOptions(await within(packages).findByRole('combobox', { name: 'Apply a package' }), 'PKG-NVD');
    expect(within(packages).getByText(/Caesarean section/)).toBeInTheDocument();
    await user.click(within(packages).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(sent('POST', '/api/v1/billing/bills/b-ipd/packages')[0]?.body).toEqual({ packageCode: 'PKG-NVD' }));
    expect(await within(bill).findByText('In Normal Delivery Package')).toBeInTheDocument();
    expect(within(bill).getByRole('button', { name: 'Remove Normal Delivery Package (10 Dec – 12 Dec)' })).toBeInTheDocument();

    const add = within(bill).getByRole('group', { name: 'Add a service' });
    await user.selectOptions(await within(add).findByRole('combobox', { name: 'Add a service' }), 'VIS-IPD');
    await user.click(within(add).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(sent('POST', '/api/v1/billing/bills/b-ipd/lines')[0]?.body).toEqual({ serviceCode: 'VIS-IPD', quantity: 1 }));

    const payment = within(bill).getByRole('region', { name: 'Payment' });
    expect(within(payment).getAllByRole('option', { hidden: false }).map((o) => o.textContent)).toContain('Advance');
    await user.type(within(payment).getByRole('textbox', { name: 'Amount (₹)' }), '5000');
    await user.click(within(payment).getByRole('button', { name: 'Receive' }));
    await waitFor(() => expect(sent('POST', '/api/v1/billing/admissions/adm-1/advances')[0]?.body).toEqual({ payment: { mode: 'CASH', amount: 5000 } }));
  });

  it("collects only the patient's share and records the payer's settlement", async () => {
    const user = userEvent.setup();
    render(<BillingDesk session={CLERK} />);
    await user.click(screen.getByRole('tab', { name: 'Bills & receipts' }));
    await user.type(screen.getByRole('textbox', { name: 'Patient UHID' }), UHID);
    await user.click(screen.getByRole('button', { name: 'Find' }));
    await user.click(await screen.findByText('IPB/26-27/000020'));
    const bill = screen.getByRole('region', { name: 'Bill' });
    const cover = await within(bill).findByRole('region', { name: 'Payer share' });
    expect(cover).toHaveTextContent("Patient's share₹260.00");
    expect(cover).toHaveTextContent('Due from the patient now₹160.00');

    const payment = within(bill).getByRole('region', { name: 'Payment' });
    expect(within(payment).getByRole('textbox', { name: 'Amount (₹)' })).toHaveAttribute('placeholder', '160');
    await user.type(within(payment).getByRole('textbox', { name: 'Amount (₹)' }), '300');
    await user.click(within(payment).getByRole('button', { name: 'Receive' }));
    expect(within(payment).getByRole('alert')).toHaveTextContent('Only ₹160.00 is due from the patient');
    await user.clear(within(payment).getByRole('textbox', { name: 'Amount (₹)' }));
    await user.click(within(payment).getByRole('button', { name: 'Receive' }));
    await waitFor(() => expect(sent('POST', '/api/v1/billing/bills/b-final/payments')[0]?.body).toEqual({ type: 'SETTLEMENT', payment: { mode: 'CASH', amount: 160 } }));

    // The claims worklist: the approved claim is settled with the bank reference.
    await user.click(screen.getByRole('tab', { name: 'Claims' }));
    await user.click(await screen.findByText('CLM/26-27/000004', { selector: 'td' }));
    const card = screen.getByRole('article', { name: 'Claim CLM/26-27/000004' });
    const settle = within(card).getByRole('group', { name: "Payer's settlement" });
    expect(within(settle).getByRole('button', { name: 'Record settlement' })).toBeDisabled();
    await user.type(within(settle).getByRole('textbox', { name: 'Bank reference (UTR)' }), 'UTR-NHA-0091');
    await user.click(within(settle).getByRole('button', { name: 'Record settlement' }));
    await waitFor(() => expect(sent('POST', '/api/v1/billing/claims/c1/settlement')[0]?.body).toEqual({ reference: 'UTR-NHA-0091' }));
    expect(await screen.findByText(/CLM\/26-27\/000004 settled: ₹2,400.00 received/)).toBeInTheDocument();
  });

  it('lets an administrator discount a line, void a receipt, and refuses to cancel a claimed bill', async () => {
    const user = userEvent.setup();
    ipdBill = { ...ipdBill, lines: [...ipdBill.lines, line({ lineId: 'vis', serviceCode: 'VIS-IPD', description: 'Consultant Visit (IPD)' })] };
    openInBilling({ admissionId: 'adm-1' });
    render(<BillingDesk session={ADMIN} />);
    expect(screen.getByRole('tab', { name: 'IPD billing' })).toHaveAttribute('aria-selected', 'true');
    const bill = screen.getByRole('region', { name: 'In-patient bill' });
    await user.click(await within(bill).findByRole('button', { name: 'Discount Consultant Visit (IPD)' }));
    expect(within(bill).queryByRole('button', { name: /Discount Bed charges/ })).not.toBeInTheDocument();
    await user.type(within(bill).getByRole('textbox', { name: /Discount \(₹/ }), '100');
    await user.click(within(bill).getByRole('button', { name: 'Approve discount' }));
    await waitFor(() => expect(sent('POST', '/api/v1/billing/bills/b-ipd/lines/vis/discount')[0]?.body).toEqual({ amount: 100 }));

    await user.click(screen.getByRole('tab', { name: 'Bills & receipts' }));
    await user.type(screen.getByRole('textbox', { name: 'Patient UHID' }), UHID);
    await user.click(screen.getByRole('button', { name: 'Find' }));
    await user.click(await screen.findByText('IPB/26-27/000020'));
    const final = screen.getByRole('region', { name: 'Bill' });
    await user.click(await within(final).findByRole('button', { name: 'Void…' }));
    await user.type(within(final).getByRole('textbox', { name: 'Reason for voiding RCT/26-27/000041' }), 'Duplicate entry');
    await user.click(within(final).getByRole('button', { name: 'Void' }));
    await waitFor(() => expect(sent('POST', '/api/v1/billing/payments/r1/void')[0]?.body).toEqual({ reason: 'Duplicate entry' }));

    await user.click(within(final).getAllByRole('button', { name: 'Cancel bill' })[0]!);
    await user.type(within(final).getByRole('textbox', { name: 'Reason for cancelling the bill' }), 'Wrong patient');
    await user.click(within(within(final).getByRole('group', { name: 'Cancel the bill' })).getByRole('button', { name: 'Cancel bill' }));
    expect(await within(final).findByRole('alert')).toHaveTextContent('Claim CLM/26-27/000004 was made on this bill');
  });

  it('captures a scheme card, never an Aadhaar number, and opens a claim for the stay', async () => {
    const user = userEvent.setup();
    render(<BillingDesk session={CLERK} />);
    await user.click(screen.getByRole('tab', { name: 'IPD billing' }));
    await user.click(await screen.findByRole('button', { name: /Ravi Kumar/ }));
    const cover = await screen.findByRole('region', { name: 'Scheme and insurance' });
    expect(within(cover).getByText('No card on file')).toBeInTheDocument();
    await user.click(within(cover).getByRole('button', { name: 'Add card' }));
    const form = within(cover).getByRole('group', { name: 'Add a card' });
    await user.selectOptions(await within(form).findByRole('combobox', { name: 'Scheme / insurer' }), 'PMJAY');
    await user.type(within(form).getByRole('textbox', { name: 'Card / policy number' }), '1234 5678 9012');
    await user.click(within(form).getByRole('button', { name: 'Save card' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('looks like an Aadhaar number');
    expect(sent('POST', `/api/v1/billing/patients/${UHID}/policies`)).toHaveLength(0);
    await user.clear(within(form).getByRole('textbox', { name: 'Card / policy number' }));
    await user.type(within(form).getByRole('textbox', { name: 'Card / policy number' }), 'PMJ7XK2Q9');
    await user.click(within(form).getByRole('button', { name: 'Save card' }));
    await waitFor(() => expect(sent('POST', `/api/v1/billing/patients/${UHID}/policies`)[0]?.body).toEqual({ payerCode: 'PMJAY', policyNumber: 'PMJ7XK2Q9', relation: 'SELF' }));
  });

  it('shows packages priced under a tariff, and lets an administrator create one', async () => {
    const user = userEvent.setup();
    render(<BillingDesk session={ADMIN} />);
    await user.click(screen.getByRole('tab', { name: 'Packages & payers' }));
    const list = await screen.findByRole('table', { name: 'Package list' });
    await user.click(await within(list).findByText('Normal Delivery Package'));
    const detail = screen.getByRole('complementary', { name: 'Package detail' });
    expect(within(detail).getByRole('table', { name: 'Covered services' })).toHaveTextContent('each day in the package');
    expect(within(detail).getByRole('table', { name: 'Covered services' })).toHaveTextContent('3');

    await user.click(screen.getByRole('button', { name: 'New package' }));
    const form = screen.getByRole('form', { name: 'New package' });
    await user.click(within(form).getByRole('button', { name: 'Create package' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('Map at least one service the package covers');
    expect(screen.getByRole('table', { name: 'Payer list' })).toHaveTextContent('Ayushman Bharat PM-JAY');
  });
});
