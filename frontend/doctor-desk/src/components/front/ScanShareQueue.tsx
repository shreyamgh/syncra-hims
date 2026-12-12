import { useCallback, useEffect, useMemo, useState } from 'react';
import { type ScanShare, abha } from '../../api/abha';
import { formatAbhaNumber } from '../../emr/abha';
import { hospitalToday } from '../VaccinationsPanel';
import { Badge } from '../ui';

const REFRESH_MS = 20_000;
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });

interface Props {
  activeId?: string;
  onRegister(share: ScanShare): void;
  onOpenMatched(share: ScanShare): void;
  onFindAndLink(share: ScanShare): void;
  onCount?(waiting: number): void;
  onError(error: unknown): void;
}

/**
 * Today's Scan & Share queue: patients who scanned the counter's QR code with their ABHA app and
 * shared their profile. Each is registered from the profile, or linked to the patient already on file.
 */
export function ScanShareQueue({ activeId, onRegister, onOpenMatched, onFindAndLink, onCount, onError }: Props) {
  const [shares, setShares] = useState<ScanShare[] | null>(null);
  const [counter, setCounter] = useState('');
  const load = useCallback(() => abha.scanShare().then((list) => {
    setShares(list);
    onCount?.(list.filter((s) => s.status === 'PENDING').length);
  }, (error) => {
    setShares((current) => current ?? []);
    onError(error);
  }), [onCount, onError]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const counters = useMemo(() => [...new Set((shares ?? []).map((s) => s.context))].sort(), [shares]);
  const shown = (shares ?? []).filter((s) => s.status === 'PENDING' && (!counter || s.context === counter));
  const year = Number(hospitalToday().slice(0, 4));

  return (
    <section aria-label="Scan and Share queue" className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-slate-200 p-2 text-[12px]">
        <span className="text-slate-500">Profiles shared from ABHA apps today</span>
        {counters.length > 1 && (
          <select aria-label="Counter" className="field h-6 w-32" value={counter} onChange={(e) => setCounter(e.target.value)}>
            <option value="">All counters</option>
            {counters.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        )}
        <button type="button" className="btn-ghost ml-auto h-6" onClick={() => void load()}>Refresh</button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <table className="w-full border-collapse" aria-label="Shared profiles">
          <thead className="sticky top-0 bg-white">
            <tr className="border-b border-slate-200">
              <th className="th w-14">Token</th><th className="th">Name</th><th className="th w-20">Age / sex</th>
              <th className="th">ABHA</th><th className="th w-14">At</th><th className="th w-56" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {shares === null && <tr><td colSpan={6} className="td py-2 text-slate-400">Loading…</td></tr>}
            {shares !== null && shown.length === 0 && <tr><td colSpan={6} className="td py-2 text-slate-400">Nobody is waiting from Scan &amp; Share.</td></tr>}
            {shown.map((s) => (
              <tr key={s.id} aria-label={`Scan and Share token ${s.tokenNumber}`} className={activeId === s.id ? 'bg-indigo-50' : ''}>
                <td className="td font-mono text-[15px] font-bold">{s.tokenNumber}</td>
                <td className="td font-medium">{s.name}{counters.length > 1 && <span className="ml-1 text-[11px] text-slate-500">{s.context}</span>}</td>
                <td className="td text-[12px]">{s.yearOfBirth ? year - s.yearOfBirth : '?'} / {s.gender ?? '?'}</td>
                <td className="td font-mono text-[11px]">{s.abhaAddress ?? formatAbhaNumber(s.abhaNumber)}</td>
                <td className="td text-[11px] text-slate-500">{time(s.receivedAt)}</td>
                <td className="td">
                  <div className="flex flex-wrap justify-end gap-1">
                    {s.matchedPatientId ? (
                      <>
                        <Badge tone="emerald">On file</Badge>
                        <button type="button" className="btn-primary h-6" onClick={() => onOpenMatched(s)}>Open and link</button>
                      </>
                    ) : (
                      <>
                        <button type="button" className="btn-primary h-6" onClick={() => onRegister(s)}>Register</button>
                        <button type="button" className="btn-ghost h-6" onClick={() => onFindAndLink(s)}>Find and link</button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
