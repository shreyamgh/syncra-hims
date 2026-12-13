import { useCallback, useEffect, useState } from 'react';
import { endpoints } from '../../api/endpoints';
import type { Me } from '../../api/types';
import type { Session } from '../../auth/session';
import type { DeskId } from '../../emr/diagnostics';
import { DeskHeader, type Notice } from '../DeskHeader';
import { IndentsPanel } from './IndentsPanel';
import { WardBoard } from './WardBoard';

type Tab = 'board' | 'indents';
const TABS: { id: Tab; label: string }[] = [
  { id: 'board', label: 'Ward board' },
  { id: 'indents', label: 'Ward indents' },
];

export interface WardRoles {
  /** Doctors and nurses: the inpatient chart (vitals, notes, allergies, MAR, discharge summary). */
  clinical: boolean;
  doctor: boolean;
  /** Nurses and administrators: bed housekeeping and raising indents. */
  housekeeping: boolean;
  /** Admit, transfer, start and complete discharge. */
  adt: boolean;
}

/**
 * The nursing station: the 50-bed board across the seven wards with admit / transfer / discharge
 * and housekeeping, the inpatient chart for a chosen bed, and the ward's indents to the pharmacy.
 * Both tabs stay mounted (Alt+1, Alt+2) so a half-written chart entry survives a look at indents.
 */
export function WardDesk({ session, onDeskChange }: { session: Session; onDeskChange?(desk: DeskId): void }) {
  const has = (...roles: string[]) => roles.some((r) => session.roles.includes(r));
  const roles: WardRoles = {
    clinical: has('DOCTOR', 'NURSE'),
    doctor: has('DOCTOR'),
    housekeeping: has('NURSE', 'ADMINISTRATOR'),
    adt: has('NURSE', 'DOCTOR', 'ADMINISTRATOR'),
  };
  const [tab, setTab] = useState<Tab>('board');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [indentFor, setIndentFor] = useState<{ wardCode: string; bedCode?: string } | null>(null);
  const report = useCallback((error: unknown) => {
    setNotice({ kind: 'error', text: error instanceof Error ? error.message : 'Something went wrong' });
  }, []);
  const done = useCallback((text: string) => setNotice({ kind: 'ok', text }), []);

  useEffect(() => {
    if (roles.clinical) endpoints.me().then(setMe, () => setMe(null));
  }, [roles.clinical]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const i = e.altKey ? ['Digit1', 'Digit2'].indexOf(e.code) : -1;
      if (i >= 0) {
        e.preventDefault();
        setTab(TABS[i]!.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="flex h-full flex-col">
      <DeskHeader session={session} desk="ward" onDeskChange={onDeskChange} notice={notice} />
      <nav role="tablist" aria-label="Nursing station" className="flex shrink-0 gap-1 border-b border-slate-200 bg-white px-2">
        {TABS.map((t, i) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} title={`${t.label} (Alt+${i + 1})`} onClick={() => setTab(t.id)}
            className={`-mb-px h-8 whitespace-nowrap border-b-2 px-2 text-[12px] font-medium ${tab === t.id ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>
            {t.label}
          </button>
        ))}
      </nav>
      <div role="tabpanel" aria-label="board" className={tab === 'board' ? 'flex min-h-0 flex-1' : 'hidden'}>
        <WardBoard roles={roles} me={me} onError={report} onDone={done}
          onRaiseIndent={(wardCode, bedCode) => { setIndentFor({ wardCode, bedCode }); setTab('indents'); }} />
      </div>
      <div role="tabpanel" aria-label="indents" className={tab === 'indents' ? 'flex min-h-0 flex-1' : 'hidden'}>
        <IndentsPanel mode="ward" canRaise={roles.housekeeping} canCancel={roles.housekeeping} canIssue={false}
          prefill={indentFor} onPrefillUsed={() => setIndentFor(null)} onError={report} onDone={done} />
      </div>
    </div>
  );
}
