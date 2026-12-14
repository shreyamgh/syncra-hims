import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { rupees } from '../../api/frontoffice';
import { type EpidemiologyReport, type IpdReport, type OpdReport, type RevenueReport, mis } from '../../api/mis';
import type { Session } from '../../auth/session';
import type { DeskId } from '../../emr/diagnostics';
import { DeskHeader, type Notice } from '../DeskHeader';
import { todayIst } from '../ot/OtDesk';
import { Badge, label } from '../ui';

type Tab = 'opd' | 'ipd' | 'revenue' | 'epidemiology';
const TABS: { id: Tab; label: string }[] = [
  { id: 'opd', label: 'OPD' },
  { id: 'ipd', label: 'IPD & beds' },
  { id: 'revenue', label: 'Revenue' },
  { id: 'epidemiology', label: 'Surveillance' },
];

/** The single series hue (indigo-600; validated: lightness band, chroma, 3:1 on white). */
const BAR = '#4f46e5';
const num = (n: number | undefined | null, digits = 0) =>
  n === undefined || n === null ? '—' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: digits });
const compactRupees = (n: number) => (Math.abs(n) >= 100_000 ? `₹${(n / 100_000).toLocaleString('en-IN', { maximumFractionDigits: 1 })} L` : rupees(n));
const shiftDay = (day: string, by: number) => {
  const d = new Date(`${day}T12:00:00+05:30`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
};
/** Every day of the period, with the reported value or 0: the time axis never skips a day. */
export function everyDay(from: string, to: string, values: Map<string, number>): { day: string; value: number }[] {
  const days: { day: string; value: number }[] = [];
  for (let day = from; day <= to && days.length < 400; day = shiftDay(day, 1)) days.push({ day, value: values.get(day) ?? 0 });
  return days;
}
const shortDay = (day: string) => new Date(`${day}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'Asia/Kolkata' });

const PRESETS: { id: string; label: string; range(): { from: string; to: string } }[] = [
  { id: 'today', label: 'Today', range: () => ({ from: todayIst(), to: todayIst() }) },
  { id: '7d', label: 'Last 7 days', range: () => ({ from: shiftDay(todayIst(), -6), to: todayIst() }) },
  { id: '30d', label: 'Last 30 days', range: () => ({ from: shiftDay(todayIst(), -29), to: todayIst() }) },
  { id: 'month', label: 'This month', range: () => ({ from: `${todayIst().slice(0, 8)}01`, to: todayIst() }) },
];

/**
 * MIS / BI (administrators and the MRD): OPD footfall and waiting, bed occupancy and turnover,
 * collections and dues, and disease surveillance. Aggregates only: no patient is named here.
 */
export function MisDesk({ session, onDeskChange }: { session: Session; onDeskChange?(desk: DeskId): void }) {
  const [tab, setTab] = useState<Tab>('opd');
  const [preset, setPreset] = useState('7d');
  const [period, setPeriod] = useState(PRESETS[1]!.range());
  const [notice, setNotice] = useState<Notice | null>(null);
  const report = useCallback((e: unknown) => setNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Something went wrong' }), []);
  return (
    <div className="flex h-full flex-col">
      <DeskHeader session={session} desk="mis" onDeskChange={onDeskChange} notice={notice} />
      <nav role="tablist" aria-label="MIS" className="flex shrink-0 gap-1 border-b border-slate-200 bg-white px-2">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
            className={`-mb-px h-8 whitespace-nowrap border-b-2 px-2 text-[12px] font-medium ${tab === t.id ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}>
            {t.label}
          </button>
        ))}
      </nav>
      <div role="group" aria-label="Period" className="flex shrink-0 flex-wrap items-center gap-1 border-b border-slate-200 bg-white px-2 py-1 text-[12px]">
        {PRESETS.map((p) => (
          <button key={p.id} type="button" aria-pressed={preset === p.id} onClick={() => { setPreset(p.id); setPeriod(p.range()); }}
            className={`btn h-6 border ${preset === p.id ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-600'}`}>{p.label}</button>
        ))}
        <input type="date" aria-label="From" className="field ml-2 h-6 w-36" value={period.from} max={period.to}
          onChange={(e) => { if (e.target.value) { setPreset('custom'); setPeriod({ ...period, from: e.target.value }); } }} />
        <span className="text-slate-500">to</span>
        <input type="date" aria-label="To" className="field h-6 w-36" value={period.to} min={period.from}
          onChange={(e) => { if (e.target.value) { setPreset('custom'); setPeriod({ ...period, to: e.target.value }); } }} />
        <span className="ml-auto text-[11px] text-slate-500">Counts and amounts only; every report you open is recorded in the audit trail.</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50 p-3">
        {tab === 'opd' && <Report load={mis.opd} period={period} onError={report} render={(r: OpdReport) => <Opd report={r} />} />}
        {tab === 'ipd' && <Report load={mis.ipd} period={period} onError={report} render={(r: IpdReport) => <Ipd report={r} />} />}
        {tab === 'revenue' && <Report load={mis.revenue} period={period} onError={report} render={(r: RevenueReport) => <Revenue report={r} />} />}
        {tab === 'epidemiology' && <Report load={mis.epidemiology} period={period} onError={report} render={(r: EpidemiologyReport) => <Epidemiology report={r} />} />}
      </div>
    </div>
  );
}

function Report<T>({ load, period, onError, render }: {
  load(from: string, to: string): Promise<T>; period: { from: string; to: string }; onError(e: unknown): void; render(r: T): ReactNode;
}) {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let live = true;
    setData(null);
    load(period.from, period.to).then((r) => { if (live) setData(r); }, onError);
    return () => { live = false; };
  }, [load, period, onError]);
  return data ? render(data) : <p className="text-slate-400">Loading…</p>;
}

// ---------------------------------------------------------------- building blocks

function Tile({ label: name, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded border border-slate-200 bg-white px-3 py-2">
      <div className="text-[11px] text-slate-500">{name}</div>
      <div className="text-[22px] font-semibold text-slate-900">{value}</div>
      {note && <div className="text-[11px] text-slate-500">{note}</div>}
    </div>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="rounded border border-slate-200 bg-white p-3">
      <h3 className="mb-2 text-[13px] font-semibold text-slate-800">{title}</h3>
      {children}
    </section>
  );
}

/** One series of horizontal bars: value at the tip; the hovered or focused bar shows its tooltip. */
export function BarList({ rows, format = (v) => num(v), name }: {
  rows: { key: string; label: string; value: number; detail?: string }[]; format?(v: number): string; name: string;
}) {
  const [active, setActive] = useState<string | null>(null);
  const max = Math.max(...rows.map((r) => r.value), 0);
  if (rows.length === 0) return <p className="text-[12px] text-slate-400">Nothing in this period.</p>;
  return (
    <ul aria-label={name} className="space-y-1.5">
      {rows.map((r) => (
        <li key={r.key} tabIndex={0} aria-label={`${r.label}: ${format(r.value)}${r.detail ? `, ${r.detail}` : ''}`}
          onPointerEnter={() => setActive(r.key)} onPointerLeave={() => setActive(null)} onFocus={() => setActive(r.key)} onBlur={() => setActive(null)}
          className="relative grid grid-cols-[minmax(0,11rem)_minmax(0,1fr)] items-center gap-2 rounded px-1 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-indigo-300">
          <span className="truncate text-[12px] text-slate-700" title={r.label}>{r.label}</span>
          <span className="flex items-center gap-1.5">
            <span className="h-3 rounded-r-[4px] transition-opacity" aria-hidden
              style={{ width: max > 0 ? `${Math.max((r.value / max) * 85, r.value > 0 ? 0.8 : 0)}%` : 0, background: BAR, opacity: active && active !== r.key ? 0.55 : 1 }} />
            <span className="whitespace-nowrap text-[12px] tabular-nums text-slate-700">{format(r.value)}</span>
          </span>
          {active === r.key && (
            <span role="tooltip" className="pointer-events-none absolute right-1 top-full z-10 mt-0.5 whitespace-nowrap rounded bg-slate-900 px-2 py-1 text-[11px] text-white shadow">
              <b>{format(r.value)}</b> <span className="text-slate-300">{r.label}{r.detail ? ` · ${r.detail}` : ''}</span>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Days as thin columns from one baseline; the peak is labelled, every day has its tooltip. */
export function DayColumns({ days, name, format = (v) => num(v) }: { days: { day: string; value: number }[]; name: string; format?(v: number): string }) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(...days.map((d) => d.value), 0);
  const peak = days.findIndex((d) => d.value === max && max > 0);
  if (days.length === 0) return <p className="text-[12px] text-slate-400">Nothing in this period.</p>;
  return (
    <div>
      <div role="list" aria-label={name} className="relative mt-4 flex h-28 items-end gap-[2px] border-b border-slate-200">
        {days.map((d, i) => (
          <div key={d.day} role="listitem" tabIndex={0} aria-label={`${shortDay(d.day)}: ${format(d.value)}`}
            onPointerEnter={() => setActive(i)} onPointerLeave={() => setActive(null)} onFocus={() => setActive(i)} onBlur={() => setActive(null)}
            className="relative flex h-full min-w-0 flex-1 items-end justify-center outline-none focus-visible:ring-2 focus-visible:ring-indigo-300">
            <span aria-hidden className="w-full max-w-[24px] rounded-t-[4px]"
              style={{ height: max > 0 ? `${(d.value / max) * 100}%` : 0, background: BAR, opacity: active !== null && active !== i ? 0.55 : 1 }} />
            {i === peak && active === null && (
              <span className="absolute whitespace-nowrap text-[11px] leading-none tabular-nums text-slate-700" style={{ bottom: 'calc(100% + 3px)' }}>{format(d.value)}</span>
            )}
            {active === i && (
              <span role="tooltip" className="pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded bg-slate-900 px-2 py-1 text-[11px] text-white shadow">
                <b>{format(d.value)}</b> <span className="text-slate-300">{shortDay(d.day)}</span>
              </span>
            )}
          </div>
        ))}
      </div>
      <div className="mt-0.5 flex justify-between text-[11px] text-slate-500"><span>{shortDay(days[0]!.day)}</span><span>{shortDay(days[days.length - 1]!.day)}</span></div>
    </div>
  );
}

// ---------------------------------------------------------------- reports

function Opd({ report }: { report: OpdReport }) {
  const t = report.totals;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-5 gap-2">
        <Tile label="OPD visits" value={num(t.visits)} note={`${report.period.days} day(s)`} />
        <Tile label="New visits" value={num(t.newVisits)} note={`${num(t.followUps)} follow-ups`} />
        <Tile label="Median wait to consultation" value={t.medianWaitMinutes === undefined || t.medianWaitMinutes === null ? '—' : `${num(t.medianWaitMinutes)} min`}
          note={t.p90WaitMinutes !== undefined && t.p90WaitMinutes !== null ? `90% seen within ${num(t.p90WaitMinutes)} min` : undefined} />
        <Tile label="Average consultation" value={t.avgConsultationMinutes === undefined || t.avgConsultationMinutes === null ? '—' : `${num(t.avgConsultationMinutes)} min`} />
        <Tile label="No-shows" value={num(t.noShows)} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Panel title="Footfall by department">
          <BarList name="Visits by department" rows={report.departments.map((d) => ({ key: d.departmentCode ?? d.department, label: d.department, value: d.visits,
            detail: `${num(d.newVisits)} new` }))} />
        </Panel>
        <Panel title="Visits per day">
          <DayColumns name="Visits per day" days={everyDay(report.period.from, report.period.to, new Map(report.days.map((d) => [d.day, d.count])))} />
        </Panel>
      </div>
      <Panel title="Waiting and consultation by department">
        <table className="w-full border-collapse text-[12px]" aria-label="OPD by department">
          <thead><tr className="border-b border-slate-200"><th className="th">Department</th><th className="th text-right">Visits</th><th className="th text-right">New</th>
            <th className="th text-right">Follow-up</th><th className="th text-right">Completed</th><th className="th text-right">No-show</th>
            <th className="th text-right">Median wait</th><th className="th text-right">90th pct wait</th><th className="th text-right">Avg consult</th></tr></thead>
          <tbody className="divide-y divide-slate-100">{report.departments.map((d) => (
            <tr key={d.departmentCode ?? d.department}><td className="td">{d.department}</td><td className="td text-right tabular-nums">{num(d.visits)}</td>
              <td className="td text-right tabular-nums">{num(d.newVisits)}</td><td className="td text-right tabular-nums">{num(d.followUps)}</td>
              <td className="td text-right tabular-nums">{num(d.completed)}</td><td className="td text-right tabular-nums">{num(d.noShows)}</td>
              <td className="td text-right tabular-nums">{d.medianWaitMinutes ?? '—'}</td><td className="td text-right tabular-nums">{d.p90WaitMinutes ?? '—'}</td>
              <td className="td text-right tabular-nums">{d.avgConsultationMinutes ?? '—'}</td></tr>
          ))}</tbody>
        </table>
      </Panel>
    </div>
  );
}

function Ipd({ report }: { report: IpdReport }) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-6 gap-2">
        <Tile label="Occupied now" value={`${num(report.occupiedNow)} / ${num(report.beds)}`} note="beds" />
        <Tile label="Bed occupancy" value={report.occupancyPercent === undefined || report.occupancyPercent === null ? '—' : `${num(report.occupancyPercent, 1)}%`} note="over the period" />
        <Tile label="Admissions" value={num(report.totals.admissions)} />
        <Tile label="Discharges" value={num(report.totals.discharges)} note={`${num(report.totals.deaths)} death(s), ${num(report.totals.lama)} LAMA`} />
        <Tile label="Average length of stay" value={report.totals.alosDays === undefined || report.totals.alosDays === null ? '—' : `${num(report.totals.alosDays, 1)} days`} />
        <Tile label="Bed turnover" value={report.bedTurnover === undefined || report.bedTurnover === null ? '—' : num(report.bedTurnover, 2)} note="discharges per bed" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Panel title="Occupancy by ward over the period">
          <BarList name="Occupancy by ward" format={(v) => `${num(v, 1)}%`} rows={report.wards.map((w) => ({ key: w.ward.wardCode, label: w.ward.ward,
            value: w.occupancyPercent ?? 0, detail: `${num(w.bedDays, 1)} bed-days of ${w.ward.beds} beds` }))} />
        </Panel>
        <Panel title="Admissions per day">
          <DayColumns name="Admissions per day" days={report.days.map((d) => ({ day: d.day, value: d.admissions }))} />
        </Panel>
      </div>
      <Panel title="Wards now">
        <table className="w-full border-collapse text-[12px]" aria-label="Wards">
          <thead><tr className="border-b border-slate-200"><th className="th">Ward</th><th className="th text-right">Beds</th><th className="th text-right">Occupied</th>
            <th className="th text-right">Available</th><th className="th text-right">Cleaning</th><th className="th text-right">Unavailable</th>
            <th className="th text-right">Occupancy (period)</th><th className="th text-right">Bed-days</th></tr></thead>
          <tbody className="divide-y divide-slate-100">{report.wards.map((w) => (
            <tr key={w.ward.wardCode}><td className="td">{w.ward.ward}</td><td className="td text-right tabular-nums">{w.ward.beds}</td>
              <td className="td text-right tabular-nums">{w.ward.occupied}</td><td className="td text-right tabular-nums">{w.ward.available}</td>
              <td className="td text-right tabular-nums">{w.ward.cleaning}</td><td className="td text-right tabular-nums">{w.ward.unavailable}</td>
              <td className="td text-right tabular-nums">{w.occupancyPercent === undefined || w.occupancyPercent === null ? '—' : `${num(w.occupancyPercent, 1)}%`}</td>
              <td className="td text-right tabular-nums">{num(w.bedDays, 1)}</td></tr>
          ))}</tbody>
        </table>
      </Panel>
    </div>
  );
}

const BILL_TYPE: Record<string, string> = { OPD: 'OPD', IPD: 'IPD', PHARMACY: 'Pharmacy', EMERGENCY: 'Emergency', OTHER: 'Other' };

function Revenue({ report }: { report: RevenueReport }) {
  const byDay = new Map<string, number>();
  report.days.forEach((d) => byDay.set(d.day, (byDay.get(d.day) ?? 0) + Number(d.amount)));
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-5 gap-2">
        <Tile label="Collected" value={compactRupees(report.collected)} note={`refunds ${rupees(report.refunded)}`} />
        <Tile label="Net collections" value={compactRupees(report.net)} />
        <Tile label="Self-pay" value={compactRupees(report.selfPay)} note="cash, card, UPI, bank" />
        <Tile label="Schemes and insurers" value={compactRupees(report.payerSettled)} note="settled to the hospital" />
        <Tile label="Pending dues" value={compactRupees(report.duesTotal)} note={`${num(report.dues.reduce((s, d) => s + d.bills, 0))} final bill(s), as of now`} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Panel title="Collections: OPD, IPD, pharmacy">
          <BarList name="Collections by bill type" format={(v) => rupees(v)} rows={report.byBillType.map((a) => ({ key: a.key, label: BILL_TYPE[a.key] ?? label(a.key),
            value: Number(a.collected), detail: Number(a.refunded) > 0 ? `refunds ${rupees(a.refunded)}` : undefined }))} />
        </Panel>
        <Panel title="Net collections per day">
          <DayColumns name="Net collections per day" format={(v) => rupees(v)}
            days={everyDay(report.period.from, report.period.to, new Map([...byDay.entries()].map(([day, value]) => [day, Math.max(0, value)])))} />
        </Panel>
        <Panel title="By payment mode">
          <BarList name="Collections by mode" format={(v) => rupees(v)} rows={report.byMode.map((a) => ({ key: a.key, label: label(a.key), value: Number(a.collected) }))} />
        </Panel>
        <Panel title="Pending dues by bill type">
          <BarList name="Dues by bill type" format={(v) => rupees(v)} rows={report.dues.map((d) => ({ key: d.billType, label: BILL_TYPE[d.billType] ?? label(d.billType),
            value: Number(d.amount), detail: `${d.bills} bill(s)` }))} />
        </Panel>
      </div>
      <Panel title="Scheme and insurance claims opened in the period">
        {report.claims.length === 0 ? <p className="text-[12px] text-slate-400">No claims opened in this period.</p> : (
          <table className="w-full border-collapse text-[12px]" aria-label="Claims">
            <thead><tr className="border-b border-slate-200"><th className="th">Payer</th><th className="th">Status</th><th className="th text-right">Claims</th>
              <th className="th text-right">Claimed</th><th className="th text-right">Approved</th><th className="th text-right">Settled</th></tr></thead>
            <tbody className="divide-y divide-slate-100">{report.claims.map((c) => (
              <tr key={`${c.payer}-${c.status}`}><td className="td">{c.payer} <span className="text-[11px] text-slate-500">{label(c.payerType)}</span></td>
                <td className="td">{label(c.status)}</td><td className="td text-right tabular-nums">{c.claims}</td><td className="td text-right tabular-nums">{rupees(c.claimed)}</td>
                <td className="td text-right tabular-nums">{rupees(c.approved)}</td><td className="td text-right tabular-nums">{rupees(c.settled)}</td></tr>
            ))}</tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}

function Epidemiology({ report }: { report: EpidemiologyReport }) {
  const e = report.emergency;
  const top5 = [...new Set(report.weekly.map((w) => w.icd10Category))];
  const weeks = [...new Set(report.weekly.map((w) => w.weekStart))].sort();
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-6 gap-2">
        <Tile label="Coded diagnoses" value={num(report.codedDiagnoses)} />
        <Tile label="Notifiable cases" value={num(report.notifiable.reduce((s, n) => s + n.count, 0))} note="IDSP / IHIP" />
        <Tile label="Critical lab values" value={num(report.criticalTotal)} />
        <Tile label="Casualty attendances" value={num(e.visits)} note={`${num(e.admitted)} admitted or to theatre`} />
        <Tile label="Triage RED / YELLOW / GREEN" value={`${num(e.red)} / ${num(e.yellow)} / ${num(e.green)}`} note={e.untriaged ? `${num(e.untriaged)} not triaged` : undefined} />
        <Tile label="Medico-legal cases" value={num(e.mlc)} />
      </div>
      {report.notifiable.length > 0 && (
        <section aria-label="Notifiable conditions" className="rounded border border-red-200 bg-red-50 p-3">
          <h3 className="mb-1 text-[13px] font-semibold text-red-900">Notifiable conditions: report to the district surveillance unit (IDSP / IHIP)</h3>
          <table className="w-full border-collapse text-[12px]" aria-label="Notifiable conditions table">
            <thead><tr className="border-b border-red-200"><th className="th">Condition</th><th className="th text-right">Cases</th><th className="th">First seen</th><th className="th">Last seen</th></tr></thead>
            <tbody className="divide-y divide-red-100">{report.notifiable.map((n) => (
              <tr key={n.condition}><td className="td"><Badge tone="red">Notifiable</Badge> {n.condition}</td><td className="td text-right tabular-nums">{n.count}</td>
                <td className="td">{shortDay(n.firstSeen)}</td><td className="td">{shortDay(n.lastSeen)}</td></tr>
            ))}</tbody>
          </table>
        </section>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Panel title="Top diagnoses (ICD-10 category)">
          <BarList name="Diagnoses by ICD-10 category" rows={report.topCategories.map((c) => ({ key: c.icd10Category,
            label: `${c.icd10Category}${c.notifiableCondition ? ` · ${c.notifiableCondition}` : ''}`, value: c.count, detail: c.chapter }))} />
        </Panel>
        <Panel title="By ICD-10 chapter">
          <BarList name="Diagnoses by ICD-10 chapter" rows={Object.entries(report.byChapter).map(([chapter, count]) => ({ key: chapter, label: chapter, value: count }))} />
        </Panel>
      </div>
      <Panel title="Weekly trend of the five commonest categories">
        {weeks.length === 0 ? <p className="text-[12px] text-slate-400">No coded diagnoses in this period.</p> : (
          <table className="w-full border-collapse text-[12px]" aria-label="Weekly trend">
            <thead><tr className="border-b border-slate-200"><th className="th">Category</th>{weeks.map((w) => <th key={w} className="th text-right">Week of {shortDay(w)}</th>)}</tr></thead>
            <tbody className="divide-y divide-slate-100">{top5.map((c) => (
              <tr key={c}><td className="td font-mono">{c}</td>{weeks.map((w) => (
                <td key={w} className="td text-right tabular-nums">{report.weekly.find((x) => x.icd10Category === c && x.weekStart === w)?.count ?? 0}</td>
              ))}</tr>
            ))}</tbody>
          </table>
        )}
      </Panel>
      <Panel title="Critical laboratory values">
        {report.criticalResults.length === 0 ? <p className="text-[12px] text-slate-400">No critical values in this period.</p> : (
          <table className="w-full border-collapse text-[12px]" aria-label="Critical values">
            <thead><tr className="border-b border-slate-200"><th className="th">Test</th><th className="th text-right">Critical results</th><th className="th text-right">Median minutes to the call</th></tr></thead>
            <tbody className="divide-y divide-slate-100">{report.criticalResults.map((c) => (
              <tr key={c.serviceCode}><td className="td">{c.test}</td><td className="td text-right tabular-nums">{c.count}</td><td className="td text-right tabular-nums">{c.medianMinutesToCall ?? 'not yet called'}</td></tr>
            ))}</tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}
