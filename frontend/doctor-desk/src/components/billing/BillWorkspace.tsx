import { useEffect, useState } from 'react';
import { type BillingPackage, billing } from '../../api/billing';
import { type Bill, type BillLine, PAYMENT_MODES, type PaymentMode, type Rate, printBill, rupees } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import {
  LINE_KIND_LABEL, type PaymentKind, canDiscount, canRemove, collectible, deskServices, lineKind, paymentProblems, refundable,
} from '../../emr/billing';
import { Badge, label, when } from '../ui';

/** What the signed-in user may do at the counter. */
export interface CounterRoles {
  /** OPD slips (receptionists, billing clerks, administrators). */
  opd: boolean;
  /** IPD bills, packages and claims (billing clerks, administrators). */
  ipd: boolean;
  /** Take and refund money. */
  cashier: boolean;
  /** Discounts, cancellations, voids, the package and payer masters. */
  admin: boolean;
}

interface Props {
  bill: Bill;
  roles: CounterRoles;
  /** IPD: discharge has been initiated (or the stay has ended), so the bill may be finalised. */
  canFinalize?: boolean;
  onChanged(text: string, next?: Bill): Promise<void>;
  onError(error: unknown): void;
}

const KIND_TONE = { package: 'indigo', covered: 'emerald', system: 'slate', visit: 'slate', order: 'sky', desk: 'amber' } as const;

/**
 * One bill at the counter: its lines (system lines locked, package inclusions at nil), packages,
 * totals with the payer's and the patient's share, money in and out, and the administrator's
 * actions. Print preview shows the document the patient gets.
 */
export function BillWorkspace({ bill, roles, canFinalize = false, onChanged, onError }: Props) {
  const open = bill.status === 'DRAFT' || bill.status === 'INTERIM';
  const ipdEditable = bill.billType === 'IPD' && open && roles.ipd;
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [preview, setPreview] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');

  const run = async (action: () => Promise<unknown>, text: string) => {
    setBusy(true);
    setProblems([]);
    try {
      const result = await action();
      await onChanged(text, result && typeof result === 'object' && 'billId' in result ? (result as Bill) : undefined);
      return true;
    } catch (error) {
      if (error instanceof ApiError && [400, 409, 412, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const t = bill.totals;
  const cover = bill.insurance;
  return (
    <div className="space-y-3">
      <header className="flex flex-wrap items-baseline gap-2">
        <h2 className="text-[15px] font-semibold">{bill.title}</h2>
        <span className="font-mono text-[12px]">{bill.billNumber ?? 'Not yet numbered'}</span>
        <Badge tone={bill.status === 'FINAL' ? 'emerald' : bill.status === 'CANCELLED' ? 'red' : 'amber'}>{label(bill.status)}</Badge>
        <span className="text-[12px] text-slate-600">
          {bill.patient.name} · <span className="font-mono">{bill.patient.uhid}</span>
          {bill.admissionNumber ? <> · <span className="font-mono">{bill.admissionNumber}</span></> : ''} · {bill.tariffPlan}
        </span>
        <div className="ml-auto flex flex-wrap gap-1">
          {ipdEditable && (
            <button type="button" className="btn-secondary h-6" disabled={busy}
              onClick={() => void run(() => billing.refreshBill(bill.admissionId!), 'Bill recalculated: bed-days, nursing and admission charges are up to date')}>
              Recalculate
            </button>
          )}
          {ipdEditable && (
            <button type="button" className="btn-secondary h-6" disabled={busy || !canFinalize}
              title={canFinalize ? 'Issue the numbered final bill' : 'Available once discharge has been initiated'}
              onClick={() => {
                if (window.confirm('Finalise this bill? It is numbered and cannot be edited afterwards.')) {
                  void run(() => billing.finalizeBill(bill.admissionId!), 'Final bill issued');
                }
              }}>Finalise</button>
          )}
          <button type="button" className="btn-secondary h-6" aria-pressed={preview} onClick={() => setPreview((p) => !p)}>
            {preview ? 'Hide preview' : 'Print preview'}
          </button>
          {bill.billNumber && <button type="button" className="btn-secondary h-6" onClick={() => printBill(bill.billId)}>Print</button>}
          {roles.admin && bill.status !== 'CANCELLED' && (
            <button type="button" className="btn-ghost h-6 text-red-700" disabled={busy} onClick={() => setCancelling((c) => !c)}>Cancel bill</button>
          )}
        </div>
      </header>

      {cancelling && (
        <div role="group" aria-label="Cancel the bill" className="flex gap-1 rounded border border-red-200 bg-red-50 p-2">
          <input aria-label="Reason for cancelling the bill" className="field" maxLength={300} value={reason} placeholder="Why the bill is cancelled"
            onChange={(e) => setReason(e.target.value)} />
          <button type="button" className="btn bg-red-600 text-white hover:bg-red-700" disabled={busy || !reason.trim()}
            onClick={() => void run(() => billing.cancelBill(bill.billId, reason.trim()), `Bill ${bill.billNumber ?? ''} cancelled`)
              .then((ok) => ok && setCancelling(false))}>Cancel bill</button>
        </div>
      )}
      {bill.status === 'CANCELLED' && bill.cancellationReason && (
        <p className="text-[12px] text-red-700">Cancelled {when(bill.cancelledAt)}: {bill.cancellationReason}</p>
      )}
      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}

      {preview && (
        <iframe title="Print preview" src={`/print.html#preview:${bill.billId}`} className="h-[28rem] w-full rounded border border-slate-300 bg-white" />
      )}

      {ipdEditable && <Packages bill={bill} busy={busy} run={run} />}

      <div className="overflow-x-auto rounded border border-slate-200 bg-white">
        <table className="w-full border-collapse text-[12px]" aria-label="Bill lines">
          <thead>
            <tr className="border-b border-slate-200">
              <th className="th">Service</th><th className="th w-16">Date</th><th className="th w-12 text-right">Qty</th>
              <th className="th w-20 text-right">Rate</th><th className="th w-20 text-right">Discount</th><th className="th w-12 text-right">GST</th>
              <th className="th w-24 text-right">Amount</th><th className="th w-14" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {bill.lines.map((l) => (
              <LineRow key={l.lineId} bill={bill} line={l} roles={roles} busy={busy} run={run} />
            ))}
          </tbody>
        </table>
      </div>

      {ipdEditable && <AddService bill={bill} busy={busy} run={run} />}

      <div className="flex flex-wrap items-start gap-4">
        {cover && (
          <section aria-label="Payer share" className="flex-1 rounded border border-indigo-200 bg-indigo-50/50 p-2 text-[12px]">
            <h3 className="section-title mb-1">Cover</h3>
            <p><span className="font-medium">{cover.payerName}</span> · claim <span className="font-mono">{cover.claimNumber}</span> · {label(cover.status)}</p>
            <dl className="mt-1 grid grid-cols-[1fr_auto] gap-x-4 tabular-nums">
              <dt>Payer&apos;s share</dt><dd className="text-right">{rupees(cover.payerShare)}</dd>
              {cover.settled > 0 && <><dt>Received from payer</dt><dd className="text-right">{rupees(cover.settled)}</dd></>}
              <dt className="font-semibold">Patient&apos;s share</dt><dd className="text-right font-semibold">{rupees(cover.patientShare)}</dd>
              <dt>Due from the patient now</dt><dd className="text-right">{rupees(Math.max(0, cover.patientDue))}</dd>
            </dl>
          </section>
        )}
        <dl aria-label="Totals" className="ml-auto grid w-72 grid-cols-[1fr_auto] gap-x-4 text-[12px] tabular-nums">
          <dt>Gross</dt><dd className="text-right">{rupees(t.gross)}</dd>
          {t.discount > 0 && <><dt>Discount</dt><dd className="text-right">−{rupees(t.discount)}</dd></>}
          {t.tax > 0 && <><dt>GST</dt><dd className="text-right">{rupees(t.tax)}</dd></>}
          {t.roundOff !== 0 && <><dt>Round-off</dt><dd className="text-right">{rupees(t.roundOff)}</dd></>}
          <dt className="font-semibold">Payable</dt><dd className="text-right font-semibold">{rupees(t.payable)}</dd>
          <dt>Received</dt><dd className="text-right">{rupees(t.received)}</dd>
          {t.refunded > 0 && <><dt>Refunded</dt><dd className="text-right">{rupees(t.refunded)}</dd></>}
          {bill.unallocatedAdvance ? <><dt>Advance held</dt><dd className="text-right">{rupees(bill.unallocatedAdvance)}</dd></> : null}
          <dt className={t.balanceDue > 0 ? 'font-semibold text-red-700' : t.balanceDue < 0 ? 'font-semibold text-emerald-700' : ''}>
            {t.balanceDue < 0 ? 'Refund due' : 'Balance due'}
          </dt>
          <dd className="text-right font-semibold">{rupees(Math.abs(t.balanceDue))}</dd>
        </dl>
      </div>

      {roles.cashier && bill.status !== 'CANCELLED' && <PaymentForm bill={bill} busy={busy} run={run} />}
      {bill.receipts.length > 0 && <Receipts bill={bill} admin={roles.admin} busy={busy} run={run} />}
    </div>
  );
}

type Run = (action: () => Promise<unknown>, text: string) => Promise<boolean>;

/** "21 Nov" (the full date is the cell's title). */
const shortDay = (iso?: string) =>
  iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '';

function LineRow({ bill, line: l, roles, busy, run }: { bill: Bill; line: BillLine; roles: CounterRoles; busy: boolean; run: Run }) {
  const [discounting, setDiscounting] = useState(false);
  const [amount, setAmount] = useState(l.discountAmount ? String(l.discountAmount) : '');
  const kind = lineKind(l);
  const removable = roles.ipd && canRemove(bill, l);
  const discountable = canDiscount(bill, l, roles.admin);
  return (
    <>
      <tr className={kind === 'covered' ? 'text-slate-500' : ''}>
        <td className="td">
          <span>{l.description}</span>{' '}
          <Badge tone={KIND_TONE[kind]} title={kind === 'system' ? 'Calculated from the stay: refreshed, never edited by hand' : undefined}>
            {kind === 'covered' ? `In ${l.coveredBy}` : LINE_KIND_LABEL[kind]}
          </Badge>
        </td>
        <td className="td whitespace-nowrap tabular-nums" title={l.serviceDate}>{shortDay(l.serviceDate)}</td>
        <td className="td text-right tabular-nums">{l.quantity}</td>
        <td className="td text-right tabular-nums">{rupees(l.unitPrice)}</td>
        <td className="td text-right tabular-nums" title={l.discountApprovedBy ? `Approved by ${l.discountApprovedBy}` : undefined}>
          {l.discountAmount ? rupees(l.discountAmount) : ''}
        </td>
        <td className="td text-right tabular-nums">{l.gstRate ? `${l.gstRate}%` : ''}</td>
        <td className="td text-right tabular-nums">{rupees(l.lineTotal)}</td>
        <td className="td whitespace-nowrap text-right">
          {discountable && (
            <button type="button" aria-label={`Discount ${l.description}`} title="Discount (administrator)" className="px-1 text-slate-400 hover:text-indigo-700"
              disabled={busy} onClick={() => setDiscounting((d) => !d)}>%</button>
          )}
          {removable && (
            <button type="button" aria-label={`Remove ${l.description}`} className="px-1 text-slate-400 hover:text-red-600" disabled={busy}
              onClick={() => void run(() => billing.removeLine(bill.billId, l.lineId),
                kind === 'package' ? 'Package removed: what it covered is charged again' : `Removed ${l.description}`)}>×</button>
          )}
        </td>
      </tr>
      {discounting && (
        <tr>
          <td colSpan={8} className="bg-slate-50 px-2 py-1">
            <div role="group" aria-label={`Discount on ${l.description}`} className="flex items-center gap-1 text-[12px]">
              <label className="text-slate-500">Discount (₹, up to {rupees(l.grossAmount)})
                <input className="field ml-1 inline-block h-6 w-24 text-right" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </label>
              <button type="button" className="btn-primary h-6" disabled={busy || !(Number(amount) >= 0) || Number(amount) > l.grossAmount}
                onClick={() => void run(() => billing.discountLine(bill.billId, l.lineId, Number(amount || 0)),
                  Number(amount) > 0 ? `Discount of ${rupees(Number(amount))} approved on ${l.description}` : `Discount removed from ${l.description}`)
                  .then((ok) => ok && setDiscounting(false))}>Approve discount</button>
              <span className="text-slate-500">Recorded with your name as the approver.</span>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function Packages({ bill, busy, run }: { bill: Bill; busy: boolean; run: Run }) {
  const [catalogue, setCatalogue] = useState<BillingPackage[]>([]);
  const [code, setCode] = useState('');
  const [startsOn, setStartsOn] = useState('');
  useEffect(() => {
    billing.packages(bill.tariffPlanCode).then(setCatalogue, () => setCatalogue([]));
  }, [bill.tariffPlanCode]);
  const applied = bill.packages ?? [];
  const chosen = catalogue.find((p) => p.code === code);
  return (
    <section aria-label="Packages" className="rounded border border-slate-200 bg-white p-2 text-[12px]">
      <div className="flex flex-wrap items-end gap-2">
        <h3 className="section-title">Packages</h3>
        {applied.length === 0 && <span className="text-slate-400">None applied</span>}
        {applied.map((p) => (
          <Badge key={p.billPackageId} tone="indigo">{p.name} · {p.startsOn} → {p.endsOn}</Badge>
        ))}
        <label className="ml-auto text-[11px] text-slate-500">Apply a package
          <select className="field w-72" value={code} disabled={busy} onChange={(e) => setCode(e.target.value)}>
            <option value="">Choose…</option>
            {catalogue.filter((p) => !applied.some((a) => a.code === p.code)).map((p) => (
              <option key={p.code} value={p.code} disabled={p.price === undefined}>
                {p.name} · {p.validityDays} d · {p.price === undefined ? 'no price in this tariff' : rupees(p.price)}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">From
          <input type="date" className="field w-36" value={startsOn} disabled={busy} onChange={(e) => setStartsOn(e.target.value)} />
        </label>
        <button type="button" className="btn-secondary h-7" disabled={busy || !code}
          onClick={() => void run(() => billing.applyPackage(bill.billId, code, startsOn || undefined),
            `${chosen?.name ?? code} applied: the services it covers are now included`).then((ok) => ok && setCode(''))}>
          Apply
        </button>
      </div>
      {chosen && (
        <p className="mt-1 text-slate-600"><b>Includes:</b> {chosen.inclusions}{chosen.exclusions ? <> <b>Excludes:</b> {chosen.exclusions}</> : null}</p>
      )}
    </section>
  );
}

function AddService({ bill, busy, run }: { bill: Bill; busy: boolean; run: Run }) {
  const [rates, setRates] = useState<Rate[]>([]);
  const [line, setLine] = useState({ serviceCode: '', quantity: '1', serviceDate: '' });
  useEffect(() => {
    billing.rates(bill.tariffPlanCode || 'GENERAL').then((r) => setRates(deskServices(r)), () => setRates([]));
  }, [bill.tariffPlanCode]);
  const quantity = Number(line.quantity);
  return (
    <div aria-label="Add a service" role="group" className="flex flex-wrap items-end gap-2">
      <label className="text-[11px] text-slate-500">Add a service
        <select className="field w-72" value={line.serviceCode} disabled={busy} onChange={(e) => setLine({ ...line, serviceCode: e.target.value })}>
          <option value="">Choose…</option>
          {rates.map((r) => <option key={r.serviceCode} value={r.serviceCode}>{r.serviceName} · {rupees(r.amount)}</option>)}
        </select>
      </label>
      <label className="text-[11px] text-slate-500">Qty
        <input className="field w-16 text-right" inputMode="decimal" value={line.quantity} disabled={busy} onChange={(e) => setLine({ ...line, quantity: e.target.value })} />
      </label>
      <label className="text-[11px] text-slate-500">Date
        <input type="date" className="field w-36" value={line.serviceDate} disabled={busy} onChange={(e) => setLine({ ...line, serviceDate: e.target.value })} />
      </label>
      <button type="button" className="btn-secondary h-7" disabled={busy || !line.serviceCode || !(quantity > 0)}
        onClick={() => void run(() => billing.addLine(bill.billId, line.serviceCode, quantity, line.serviceDate || undefined), 'Service added to the bill')
          .then((ok) => ok && setLine({ serviceCode: '', quantity: '1', serviceDate: '' }))}>
        Add
      </button>
    </div>
  );
}

function PaymentForm({ bill, busy, run }: { bill: Bill; busy: boolean; run: Run }) {
  const open = bill.status === 'DRAFT' || bill.status === 'INTERIM';
  const kinds: { id: PaymentKind; label: string }[] = [
    ...(bill.billType === 'IPD' && open ? [{ id: 'ADVANCE' as const, label: 'Advance' }] : []),
    ...(!open ? [{ id: 'SETTLEMENT' as const, label: 'Payment' }, { id: 'REFUND' as const, label: 'Refund' }] : []),
  ];
  const [pay, setPay] = useState({ kind: kinds[0]?.id ?? 'SETTLEMENT', mode: 'CASH' as PaymentMode, amount: '', reference: '' });
  const [problems, setProblems] = useState<string[]>([]);
  if (kinds.length === 0) return null;
  const kind = kinds.some((k) => k.id === pay.kind) ? pay.kind : kinds[0]!.id;
  const limit = kind === 'SETTLEMENT' ? collectible(bill) : kind === 'REFUND' ? refundable(bill) : null;
  const submit = () => {
    const amountText = pay.amount.trim() || (limit ? String(limit) : '');
    const found = paymentProblems(kind, pay.mode, amountText, pay.reference, limit);
    setProblems(found);
    if (found.length > 0) return;
    const payment = { mode: pay.mode, amount: Number(amountText), reference: pay.reference.trim() || undefined };
    void run(() => (kind === 'ADVANCE' ? billing.advance(bill.admissionId!, payment) : billing.pay(bill.billId, kind, payment)),
      `${kind === 'REFUND' ? 'Refunded' : 'Received'} ${rupees(payment.amount)}${kind === 'ADVANCE' ? ' as advance' : ''}`)
      .then((ok) => ok && setPay((p) => ({ ...p, amount: '', reference: '' })));
  };
  return (
    <section aria-label="Payment" className="rounded border border-slate-200 bg-white p-2">
      <h3 className="section-title mb-1">Payment</h3>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[11px] text-slate-500">Type
          <select className="field w-32" value={kind} disabled={busy} onChange={(e) => setPay({ ...pay, kind: e.target.value as PaymentKind })}>
            {kinds.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Mode
          <select className="field w-32" value={pay.mode} disabled={busy} onChange={(e) => setPay({ ...pay, mode: e.target.value as PaymentMode })}>
            {PAYMENT_MODES.map((m) => <option key={m} value={m}>{label(m)}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Amount (₹)
          <input className="field w-28 text-right" inputMode="decimal" value={pay.amount} disabled={busy}
            placeholder={limit ? String(limit) : ''} onChange={(e) => setPay({ ...pay, amount: e.target.value })} />
        </label>
        {pay.mode !== 'CASH' && (
          <label className="text-[11px] text-slate-500">Reference
            <input className="field w-40" maxLength={64} value={pay.reference} disabled={busy} onChange={(e) => setPay({ ...pay, reference: e.target.value })} />
          </label>
        )}
        <button type="button" className="btn-primary h-7" disabled={busy} onClick={submit}>{kind === 'REFUND' ? 'Refund' : 'Receive'}</button>
        {kind === 'SETTLEMENT' && bill.insurance && bill.insurance.payerOutstanding > 0 && (
          <span className="text-[11px] text-slate-500">{rupees(bill.insurance.payerOutstanding)} is with {bill.insurance.payerName}; collect only the patient&apos;s share.</span>
        )}
      </div>
      {problems.length > 0 && <ul role="alert" className="mt-1 text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
    </section>
  );
}

function Receipts({ bill, admin, busy, run }: { bill: Bill; admin: boolean; busy: boolean; run: Run }) {
  const [voiding, setVoiding] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  return (
    <table className="w-full border-collapse text-[12px]" aria-label="Receipts">
      <thead>
        <tr className="border-b border-slate-200">
          <th className="th">Receipt</th><th className="th">Type</th><th className="th">Mode</th><th className="th">Reference</th>
          <th className="th text-right">Amount</th><th className="th">When</th><th className="th">By</th><th className="th" />
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {bill.receipts.map((r) => (
          <tr key={r.paymentId} className={r.status === 'VOIDED' ? 'text-slate-400 line-through' : ''}>
            <td className="td font-mono">{r.receiptNumber}</td><td className="td">{label(r.type)}</td><td className="td">{label(r.mode)}</td>
            <td className="td font-mono">{r.reference ?? ''}</td>
            <td className="td text-right tabular-nums">{rupees(r.amount)}</td><td className="td">{when(r.receivedAt)}</td><td className="td">{r.receivedBy}</td>
            <td className="td text-right">
              {admin && r.status === 'COMPLETED' && (voiding === r.paymentId ? (
                <span className="inline-flex gap-1">
                  <input aria-label={`Reason for voiding ${r.receiptNumber}`} className="field h-6 w-40" maxLength={300} value={reason}
                    onChange={(e) => setReason(e.target.value)} />
                  <button type="button" className="btn-secondary h-6" disabled={busy || !reason.trim()}
                    onClick={() => void run(() => billing.voidReceipt(r.paymentId, reason.trim()), `Receipt ${r.receiptNumber} voided`)
                      .then((ok) => { if (ok) { setVoiding(null); setReason(''); } })}>Void</button>
                </span>
              ) : (
                <button type="button" className="btn-ghost h-6 text-red-700" disabled={busy} onClick={() => setVoiding(r.paymentId)}>Void…</button>
              ))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
