import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { billing } from '../../api/billing';
import { type Bill, type BillSummary, rupees } from '../../api/frontoffice';
import { Badge, label, when } from '../ui';
import { BillWorkspace, type CounterRoles } from './BillWorkspace';

interface Props {
  roles: CounterRoles;
  /** Show this patient's bills (from another desk or tab). */
  focusUhid?: string | null;
  onError(error: unknown): void;
  onDone(text: string): void;
}

/** Any patient's bills by UHID: settle, refund, print, and the administrator's corrections. */
export function BillsFinder({ roles, focusUhid, onError, onDone }: Props) {
  const [uhid, setUhid] = useState(focusUhid ?? '');
  const [bills, setBills] = useState<BillSummary[] | null>(null);
  const [bill, setBill] = useState<Bill | null>(null);

  const find = useCallback(async (forUhid: string) => {
    try {
      setBills(await billing.bills(forUhid.trim().toUpperCase()));
      setBill(null);
    } catch (error) {
      onError(error);
    }
  }, [onError]);
  useEffect(() => {
    if (focusUhid) {
      setUhid(focusUhid);
      void find(focusUhid);
    }
  }, [focusUhid, find]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (uhid.trim()) void find(uhid);
  };
  const open = async (billId: string) => {
    try {
      setBill(await billing.bill(billId));
    } catch (error) {
      onError(error);
    }
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      <section aria-label="Find bills" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white p-2">
        <form onSubmit={submit} className="flex gap-1">
          <input aria-label="Patient UHID" className="field font-mono" placeholder="SYNC-YYYYMMDD-NNNN" value={uhid} onChange={(e) => setUhid(e.target.value)} />
          <button type="submit" className="btn-secondary">Find</button>
        </form>
        {bills && (
          <table aria-label="Bills of the patient" className="mt-2 w-full text-[12px]">
            <thead><tr><th className="th">Bill</th><th className="th">Type</th><th className="th">Status</th><th className="th text-right">Payable</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {bills.length === 0 && <tr><td colSpan={4} className="td text-slate-500">No bills for this patient.</td></tr>}
              {bills.map((b) => (
                <tr key={b.billId} aria-selected={bill?.billId === b.billId} onClick={() => void open(b.billId)}
                  className={`cursor-pointer hover:bg-indigo-50 ${bill?.billId === b.billId ? 'bg-indigo-50' : ''}`}>
                  <td className="td"><span className="font-mono">{b.billNumber ?? 'Not numbered'}</span><div className="text-[11px] text-slate-500">{when(b.createdAt)}</div></td>
                  <td className="td"><Badge tone={b.billType === 'IPD' ? 'indigo' : 'slate'}>{b.billType}</Badge></td>
                  <td className="td">{label(b.status)}</td>
                  <td className="td text-right tabular-nums">{rupees(b.payable)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section aria-label="Bill" className="min-h-0 overflow-y-auto bg-slate-50 p-3">
        {bill ? (
          <BillWorkspace key={bill.billId} bill={bill} roles={roles} onError={onError}
            canFinalize={false}
            onChanged={async (text, next) => {
              onDone(text);
              setBill(next ?? await billing.bill(bill.billId));
              if (uhid.trim()) void billing.bills(uhid.trim().toUpperCase()).then(setBills, onError);
            }} />
        ) : <p className="m-6 text-center text-slate-400">Find a patient&apos;s bills by UHID.</p>}
      </section>
    </div>
  );
}
