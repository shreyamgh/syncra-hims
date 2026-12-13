import { useCallback, useEffect, useState } from 'react';
import type { Session } from '../../auth/session';
import { takeBillingFocus } from '../../emr/billingFocus';
import type { DeskId } from '../../emr/diagnostics';
import { DeskHeader, type Notice } from '../DeskHeader';
import { BillsFinder } from './BillsFinder';
import type { CounterRoles } from './BillWorkspace';
import { ClaimsBoard } from './ClaimsBoard';
import { InpatientBilling } from './InpatientBilling';
import { Masters } from './Masters';
import { OpdCounter } from './OpdCounter';

type Tab = 'opd' | 'ipd' | 'bills' | 'claims' | 'masters';

/**
 * The billing and cash counter: OPD slips by token, in-patient bills (packages, advances, the
 * final bill), any patient's bills and receipts, scheme / insurance claims, and the package and
 * payer masters. Tabs stay mounted (Alt+1..5) so a half-built slip survives a look elsewhere.
 */
export function BillingDesk({ session, onDeskChange }: { session: Session; onDeskChange?(desk: DeskId): void }) {
  const has = (...roles: string[]) => roles.some((r) => session.roles.includes(r));
  const roles: CounterRoles = {
    opd: has('RECEPTIONIST', 'BILLING_CLERK', 'ADMINISTRATOR'),
    ipd: has('BILLING_CLERK', 'ADMINISTRATOR'),
    cashier: has('RECEPTIONIST', 'BILLING_CLERK', 'ADMINISTRATOR'),
    admin: has('ADMINISTRATOR'),
  };
  const tabs: { id: Tab; label: string }[] = [
    ...(roles.opd ? [{ id: 'opd' as const, label: 'OPD billing' }] : []),
    ...(roles.ipd ? [{ id: 'ipd' as const, label: 'IPD billing' }] : []),
    { id: 'bills', label: 'Bills & receipts' },
    ...(roles.ipd ? [{ id: 'claims' as const, label: 'Claims' }] : []),
    { id: 'masters', label: 'Packages & payers' },
  ];
  const [focus] = useState(takeBillingFocus);
  const [tab, setTab] = useState<Tab>(() => (focus?.admissionId && roles.ipd ? 'ipd' : focus?.uhid ? 'bills' : tabs[0]!.id));
  const [notice, setNotice] = useState<Notice | null>(null);
  const report = useCallback((error: unknown) => {
    setNotice({ kind: 'error', text: error instanceof Error ? error.message : 'Something went wrong' });
  }, []);
  const done = useCallback((text: string) => setNotice({ kind: 'ok', text }), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const i = e.altKey ? ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5'].indexOf(e.code) : -1;
      if (i >= 0 && tabs[i]) {
        e.preventDefault();
        setTab(tabs[i]!.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const panel = (id: Tab) => (tab === id ? 'flex min-h-0 flex-1' : 'hidden');
  return (
    <div className="flex h-full flex-col">
      <DeskHeader session={session} desk="billing" onDeskChange={onDeskChange} notice={notice} />
      <nav role="tablist" aria-label="Billing counter" className="flex shrink-0 gap-1 border-b border-slate-200 bg-white px-2">
        {tabs.map((t, i) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} title={`${t.label} (Alt+${i + 1})`} onClick={() => setTab(t.id)}
            className={`-mb-px h-8 whitespace-nowrap border-b-2 px-2 text-[12px] font-medium ${tab === t.id ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>
            {t.label}
          </button>
        ))}
      </nav>
      {roles.opd && <div role="tabpanel" aria-label="opd" className={panel('opd')}><OpdCounter roles={roles} onError={report} onDone={done} /></div>}
      {roles.ipd && (
        <div role="tabpanel" aria-label="ipd" className={panel('ipd')}>
          <InpatientBilling roles={roles} focusAdmissionId={focus?.admissionId} onError={report} onDone={done} />
        </div>
      )}
      <div role="tabpanel" aria-label="bills" className={panel('bills')}>
        <BillsFinder roles={roles} focusUhid={focus?.uhid} onError={report} onDone={done} />
      </div>
      {roles.ipd && (
        <div role="tabpanel" aria-label="claims" className={panel('claims')}>
          {tab === 'claims' && <ClaimsBoard canAct={roles.ipd} onError={report} onDone={done} />}
        </div>
      )}
      <div role="tabpanel" aria-label="masters" className={panel('masters')}>
        {tab === 'masters' && <Masters admin={roles.admin} onError={report} onDone={done} />}
      </div>
    </div>
  );
}
