import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Admission, BoardEntry } from '../../api/frontoffice';
import type { Me } from '../../api/types';
import { ward } from '../../api/ward';
import { BED_TONE, daysAdmitted } from '../../emr/frontoffice';
import { BED_STATUSES, matchesBed, totals, wardGroups } from '../../emr/ward';
import { label } from '../ui';
import { BedPanel } from './BedPanel';
import { InpatientPanel } from './InpatientPanel';
import type { WardRoles } from './WardDesk';

interface Props {
  roles: WardRoles;
  me: Me | null;
  onError(error: unknown): void;
  onDone(text: string): void;
  onRaiseIndent(wardCode: string, bedCode?: string): void;
}

const CATEGORY_SHORT: Record<string, string> = { GENERAL: 'GEN', SEMI_PRIVATE: 'SEMI', PRIVATE: 'PVT', ICU: 'ICU' };

/**
 * Every bed of every ward on one screen: occupancy at a glance, the patient in each bed, and the
 * bed's state. Choosing a bed opens it on the right — the inpatient chart for an occupied bed,
 * housekeeping and admission for a free one. "/" focuses the search.
 */
export function WardBoard({ roles, me, onError, onDone, onRaiseIndent }: Props) {
  const [board, setBoard] = useState<BoardEntry[] | null>(null);
  const [admissions, setAdmissions] = useState<Admission[]>([]);
  const [wardFilter, setWardFilter] = useState<string>('ALL');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const [b, a] = await Promise.all([ward.board(), ward.admissions()]);
      setBoard(b);
      setAdmissions(a);
    } catch (error) {
      onError(error);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.key === '/' && !(target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) {
        e.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const groups = useMemo(() => wardGroups(board ?? []), [board]);
  const counts = useMemo(() => totals(board ?? []), [board]);
  const bed = board?.find((b) => b.bedCode === selected) ?? null;
  const admission = bed?.occupant ? admissions.find((a) => a.admissionId === bed.occupant!.admissionId) ?? null : null;
  const changed = useCallback(async (text: string, focusBed?: string) => {
    onDone(text);
    await load();
    if (focusBed) setSelected(focusBed);
  }, [load, onDone]);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,36rem)]">
      <section aria-label="Ward board" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white p-2">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-semibold">Ward board</h2>
          <span className="text-[12px] tabular-nums text-slate-600">
            {counts.OCCUPIED} of {board?.length ?? 0} occupied · {counts.AVAILABLE} free
          </span>
          <div className="flex flex-wrap gap-1 text-[11px]" aria-label="Bed states">
            {BED_STATUSES.filter((s) => s !== 'OCCUPIED').map((s) => (
              <span key={s} className={`rounded border px-1.5 tabular-nums ${BED_TONE[s]}`}>{label(s)} {counts[s]}</span>
            ))}
          </div>
          <input ref={search} type="search" aria-label="Find a bed or patient" placeholder="Bed, UHID, name, ADM no  ( / )"
            className="field ml-auto h-6 w-56" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button type="button" className="btn-ghost h-6" onClick={() => void load()}>Refresh</button>
        </div>
        <div role="group" aria-label="Wards" className="mb-2 flex flex-wrap gap-1">
          <WardChip active={wardFilter === 'ALL'} onClick={() => setWardFilter('ALL')} text="All wards" />
          {groups.map((g) => (
            <WardChip key={g.wardCode} active={wardFilter === g.wardCode} onClick={() => setWardFilter(g.wardCode)}
              text={`${g.wardCode} ${g.counts.OCCUPIED}/${g.beds.length}`} title={g.wardName} />
          ))}
        </div>
        {board === null && <p className="text-slate-400">Loading…</p>}
        {groups.filter((g) => wardFilter === 'ALL' || g.wardCode === wardFilter).map((g) => {
          const beds = g.beds.filter((b) => matchesBed(b, query));
          if (beds.length === 0) return null;
          return (
            <section key={g.wardCode} aria-label={g.wardName} className="mb-3">
              <h3 className="mb-1 flex items-baseline gap-2">
                <span className="section-title">{g.wardName}</span>
                <span className="text-[11px] tabular-nums text-slate-500">
                  {g.counts.OCCUPIED}/{g.beds.length} occupied{g.counts.CLEANING ? ` · ${g.counts.CLEANING} cleaning` : ''}
                  {g.counts.AVAILABLE ? ` · ${g.counts.AVAILABLE} free` : ''}
                </span>
                {roles.housekeeping && (
                  <button type="button" className="ml-auto text-[11px] text-indigo-700 hover:underline" onClick={() => onRaiseIndent(g.wardCode)}>
                    Ward indent
                  </button>
                )}
              </h3>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-1">
                {beds.map((b) => <BedTile key={b.bedCode} bed={b} selected={selected === b.bedCode} onSelect={() => setSelected(b.bedCode)} />)}
              </div>
            </section>
          );
        })}
      </section>
      <aside aria-label="Bed detail" className="min-h-0 overflow-y-auto bg-slate-50">
        {bed?.occupant ? (
          admission ? (
            <InpatientPanel key={admission.admissionId} admission={admission} roles={roles} me={me}
              onChanged={changed} onError={onError} onDone={onDone}
              onRaiseIndent={() => onRaiseIndent(bed.wardCode, bed.bedCode)} />
          ) : <p className="m-6 text-center text-slate-400">Loading the admission…</p>
        ) : bed ? (
          <BedPanel key={bed.bedCode} bed={bed} roles={roles} onChanged={changed} onError={onError} />
        ) : (
          <p className="m-6 text-center text-slate-400">Choose a bed: an occupied bed opens the inpatient chart, a free bed its housekeeping{roles.adt ? ' and admission' : ''}.</p>
        )}
      </aside>
    </div>
  );
}

function WardChip({ active, onClick, text, title }: { active: boolean; onClick(): void; text: string; title?: string }) {
  return (
    <button type="button" aria-pressed={active} title={title} onClick={onClick}
      className={`btn h-6 border tabular-nums ${active ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}`}>
      {text}
    </button>
  );
}

function BedTile({ bed, selected, onSelect }: { bed: BoardEntry; selected: boolean; onSelect(): void }) {
  const o = bed.occupant;
  return (
    <button type="button" onClick={onSelect} aria-pressed={selected}
      aria-label={`Bed ${bed.bedCode}${o ? `: ${o.patientName}` : `: ${label(bed.bedStatus)}`}`}
      className={`rounded border px-1.5 py-1 text-left text-[11px] leading-tight ${BED_TONE[bed.bedStatus]} ${selected ? 'ring-2 ring-indigo-500' : ''}`}>
      <div className="flex justify-between">
        <span className="font-mono font-semibold">{bed.bedCode}</span>
        <span className="text-[10px] text-slate-500">{CATEGORY_SHORT[bed.bedCategory] ?? bed.bedCategory}</span>
      </div>
      {o ? (
        <>
          <div className="truncate font-medium" title={o.patientName}>{o.patientName}</div>
          <div className="text-slate-600">{o.ageYears ?? '?'}/{o.gender} · day {daysAdmitted(o.admittedAt)}</div>
          <div className="truncate font-mono text-[10px] text-slate-600" title={o.uhid}>{o.uhid}</div>
          <div className="truncate font-mono text-[10px] text-slate-500" title={o.admissionNumber}>{o.admissionNumber}</div>
          <div className="truncate text-slate-500" title={o.admittingDoctor}>{o.admittingDoctor}</div>
        </>
      ) : <div className="mt-0.5 text-slate-500">{label(bed.bedStatus)}</div>}
    </button>
  );
}
