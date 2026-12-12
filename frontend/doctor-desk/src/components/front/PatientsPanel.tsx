import { useCallback, useEffect, useRef, useState } from 'react';
import { type AbhaProfile, type ScanShare, abha } from '../../api/abha';
import { type Patient, type PatientSummary, frontOffice } from '../../api/frontoffice';
import { formatAbhaNumber } from '../../emr/abha';
import { SEARCH_KIND_LABEL, fromAbhaProfile, fromShare, searchKind } from '../../emr/frontoffice';
import { hospitalToday } from '../VaccinationsPanel';
import { Badge } from '../ui';
import { AbhaPanel } from './AbhaPanel';
import { PatientCard, type PendingLink } from './PatientCard';
import { type RegistrationMode, RegistrationForm } from './RegistrationForm';
import { ScanShareQueue } from './ScanShareQueue';

export { PAYMENT_MODES } from '../../api/frontoffice';

interface Props {
  canRegister: boolean;
  canCollect: boolean;
  onError(error: unknown): void;
  onDone(text: string): void;
  onAdmit(patient: Patient): void;
  onBills(uhid: string): void;
}

/** What follows a registration that started from ABDM: attach the verified ABHA or the shared profile. */
type AfterRegistration = { kind: 'abha'; verificationId: string } | { kind: 'share'; shareId: string } | null;

type Right =
  | { kind: 'empty' }
  | { kind: 'form'; mode: RegistrationMode; after: AfterRegistration }
  | { kind: 'abha' }
  | { kind: 'patient' };

/**
 * Registration and the OPD counter. Find the patient (UHID, mobile, ABHA or name) or take them
 * from the Scan & Share queue; register, edit or verify their ABHA; issue the token; collect the fee.
 * Keyboard: type to search, ↑/↓ to choose, Enter to open; Alt+R registers a new patient, Alt+E edits the open one.
 */
export function PatientsPanel({ canRegister, canCollect, onError, onDone, onAdmit, onBills }: Props) {
  const [left, setLeft] = useState<'search' | 'share'>('search');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PatientSummary[] | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [patient, setPatient] = useState<Patient | null>(null);
  const [right, setRight] = useState<Right>({ kind: 'empty' });
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null);
  const [activeShare, setActiveShare] = useState<string | undefined>();
  const [waiting, setWaiting] = useState(0);
  const searchBox = useRef<HTMLInputElement>(null);
  const kind = searchKind(query);

  useEffect(() => {
    if (query.trim().length < 3) {
      setResults(null);
      return undefined;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      frontOffice.searchPatients(query.trim(), controller.signal).then((r) => { setResults(r); setHighlight(0); }, () => setResults([]));
    }, 300);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query]);

  const open = useCallback(async (uhid: string) => {
    try {
      setPatient(await frontOffice.patient(uhid));
      setRight({ kind: 'patient' });
    } catch (error) {
      onError(error);
    }
  }, [onError]);

  const newRegistration = useCallback((mode: RegistrationMode = { kind: 'new' }, after: AfterRegistration = null) => {
    setPatient(null);
    setRight({ kind: 'form', mode, after });
  }, []);

  /** A registration (or chosen existing record) saved: attach what came from ABDM, then show the card. */
  const saved = async (p: Patient, how: 'registered' | 'existing' | 'updated', after: AfterRegistration) => {
    let current = p;
    try {
      if (after?.kind === 'abha') {
        await abha.link(p.id, after.verificationId);
        current = await frontOffice.patient(p.uhid);
      } else if (after?.kind === 'share') {
        await abha.registerShare(after.shareId, p.id);
        setActiveShare(undefined);
        current = await frontOffice.patient(p.uhid);
      }
    } catch (error) {
      onError(error);
    }
    setPatient(current);
    setRight({ kind: 'patient' });
    onDone(how === 'updated' ? `Saved changes to ${current.fullName} (${current.uhid}).`
      : how === 'existing' ? `Using the existing record ${current.uhid}.`
        : `Registered ${current.fullName}: UHID ${current.uhid}.`);
  };

  const registerFromProfile = (profile: AbhaProfile, verificationId: string) => newRegistration({
    kind: 'new', initial: fromAbhaProfile(profile, hospitalToday()), origin: 'From verified ABHA',
    abhaNote: `ABHA ${formatAbhaNumber(profile.abhaNumber)}${profile.abhaAddress ? ` (${profile.abhaAddress})` : ''} is attached as verified once registered.`,
  }, { kind: 'abha', verificationId });

  const registerFromShare = (share: ScanShare) => {
    setActiveShare(share.id);
    newRegistration({
      kind: 'new', initial: fromShare(share, hospitalToday()), origin: `Scan & Share token ${share.tokenNumber}`,
      abhaNote: `ABHA ${share.abhaAddress ?? formatAbhaNumber(share.abhaNumber)} is attached as verified once registered.`,
    }, { kind: 'share', shareId: share.id });
  };

  /** A shared profile already on file: find that patient by their ABHA and offer the link on their card. */
  const openMatched = async (share: ScanShare) => {
    setActiveShare(share.id);
    setPendingLink({ kind: 'share', shareId: share.id, label: `Scan & Share token ${share.tokenNumber} (${share.name})` });
    const key = share.abhaAddress ?? share.abhaNumber;
    try {
      const found = key ? await frontOffice.searchPatients(key) : [];
      if (found.length === 1) await open(found[0]!.uhid);
      else findAndLink(share);
    } catch (error) {
      onError(error);
    }
  };

  /** The patient is on file under other details: search for them; their card then offers the link. */
  const findAndLink = (share: ScanShare) => {
    setActiveShare(share.id);
    setPendingLink({ kind: 'share', shareId: share.id, label: `Scan & Share token ${share.tokenNumber} (${share.name})` });
    setLeft('search');
    setQuery(share.mobile ?? share.name);
    window.setTimeout(() => searchBox.current?.focus(), 0);
  };

  const searchKeys = (e: React.KeyboardEvent) => {
    if (!results?.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight((h) => Math.min(results.length - 1, h + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => Math.max(0, h - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      void open(results[highlight]!.uhid);
    }
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,36rem)]"
      onKeyDown={(e) => {
        if (!e.altKey || !canRegister) return;
        if (e.code === 'KeyR') {
          e.preventDefault();
          newRegistration();
        } else if (e.code === 'KeyE' && patient && right.kind === 'patient') {
          e.preventDefault();
          setRight({ kind: 'form', mode: { kind: 'edit', patient }, after: null });
        }
      }}>
      <section aria-label="Find a patient" className="flex min-h-0 flex-col border-r border-slate-200 bg-white">
        <div className="flex items-center gap-1 border-b border-slate-200 px-2 pt-1">
          <div role="tablist" aria-label="Patient source" className="flex gap-1">
            <button type="button" role="tab" aria-selected={left === 'search'} onClick={() => setLeft('search')}
              className={`-mb-px h-7 border-b-2 px-2 text-[12px] font-medium ${left === 'search' ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600'}`}>Search</button>
            <button type="button" role="tab" aria-selected={left === 'share'} onClick={() => setLeft('share')}
              className={`-mb-px flex h-7 items-center gap-1 border-b-2 px-2 text-[12px] font-medium ${left === 'share' ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600'}`}>
              Scan &amp; Share{waiting > 0 && <Badge tone="amber">{waiting}</Badge>}
            </button>
          </div>
          {canRegister && (
            <span className="ml-auto flex gap-1 pb-1">
              <button type="button" className="btn-ghost h-6" onClick={() => { setPatient(null); setRight({ kind: 'abha' }); }}>Start from ABHA</button>
              <button type="button" className="btn-primary h-6" title="Register new patient (Alt+R)" onClick={() => newRegistration()}>Register new patient</button>
            </span>
          )}
        </div>
        <div className={left === 'search' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <div className="flex items-center gap-2 border-b border-slate-200 p-2">
            <input ref={searchBox} aria-label="Search patients" autoFocus className="field"
              placeholder="UHID, mobile, ABHA number or address, or name (3 characters or more)"
              value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={searchKeys} />
            {kind && <span aria-label="Searching by" className="whitespace-nowrap text-[11px] text-slate-500">by {SEARCH_KIND_LABEL[kind]}</span>}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <table className="w-full border-collapse" aria-label="Patients found">
              <thead className="sticky top-0 bg-white">
                <tr className="border-b border-slate-200">
                  <th className="th">Patient</th><th className="th w-40">UHID</th><th className="th w-20">Age / sex</th>
                  <th className="th w-28">Mobile</th><th className="th w-16">ABHA</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {results === null && <tr><td colSpan={5} className="td py-2 text-slate-400">Search by UHID, mobile number, ABHA or name.</td></tr>}
                {results?.length === 0 && <tr><td colSpan={5} className="td py-2 text-slate-500">No patient found. Register them as new.</td></tr>}
                {results?.map((r, i) => (
                  <tr key={r.uhid} aria-selected={i === highlight}
                    className={`cursor-pointer ${patient?.uhid === r.uhid ? 'bg-indigo-50' : i === highlight ? 'bg-slate-100' : 'hover:bg-slate-50'}`}
                    onClick={() => void open(r.uhid)}>
                    <td className="td font-medium">{r.fullName}{r.deceased && <Badge tone="slate">Deceased</Badge>}</td>
                    <td className="td font-mono text-[12px]">{r.uhid}</td>
                    <td className="td text-[12px]">{r.ageYears ?? '?'} / {r.gender}</td>
                    <td className="td font-mono text-[12px] text-slate-500">{r.maskedMobile}</td>
                    <td className="td">{r.abhaLinked && <Badge tone="emerald">Linked</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className={left === 'share' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <ScanShareQueue activeId={activeShare} onRegister={registerFromShare} onOpenMatched={(s) => void openMatched(s)}
            onFindAndLink={findAndLink} onCount={setWaiting} onError={onError} />
        </div>
      </section>

      <aside aria-label="Patient" className="min-h-0 overflow-y-auto bg-slate-50">
        {right.kind === 'form' ? (
          <RegistrationForm key={right.mode.kind === 'edit' ? `edit-${right.mode.patient.uhid}` : `new-${right.mode.origin ?? ''}`}
            mode={right.mode} onError={onError} onCancel={() => setRight(patient ? { kind: 'patient' } : { kind: 'empty' })}
            onSaved={(p, how) => void saved(p, how, right.after)} />
        ) : right.kind === 'abha' ? (
          <div className="p-3">
            <AbhaPanel onLinked={() => undefined} onRegisterFrom={registerFromProfile} onOpenExisting={(uhid) => void open(uhid)}
              onClose={() => setRight({ kind: 'empty' })} onError={onError} onDone={onDone} />
          </div>
        ) : right.kind === 'patient' && patient ? (
          <PatientCard key={patient.uhid} patient={patient} canEdit={canRegister} canCollect={canCollect} pendingLink={pendingLink}
            onEdit={() => setRight({ kind: 'form', mode: { kind: 'edit', patient }, after: null })}
            onChanged={setPatient} onLinkUsed={() => { setPendingLink(null); setActiveShare(undefined); }}
            onOpenPatient={(uhid) => void open(uhid)}
            onAdmit={() => onAdmit(patient)} onBills={() => onBills(patient.uhid)} onError={onError} onDone={onDone} />
        ) : (
          <p className="m-6 text-center text-slate-400">Find a patient, take one from Scan &amp; Share, or register a new one.</p>
        )}
      </aside>
    </div>
  );
}
