import { useCallback, useEffect, useMemo, useState } from 'react';
import type { BoardEntry } from '../../api/frontoffice';
import { ApiError } from '../../api/http';
import {
  type Indent, type IndentItem, type IndentPriority, type IndentStatus, type IssuedBatch, ward,
} from '../../api/ward';
import { type DraftLine, INDENT_LABEL, INDENT_TONE, indentProblems, issueProblems } from '../../emr/ward';
import { Badge, when } from '../ui';

interface Props {
  /** The ward raises and tracks indents; the pharmacy issues or declines sent ones. */
  mode: 'ward' | 'pharmacy';
  canRaise: boolean;
  canCancel: boolean;
  canIssue: boolean;
  /** Open a new indent for this ward (and bed), e.g. from the ward board. */
  prefill?: { wardCode: string; bedCode?: string } | null;
  onPrefillUsed?(): void;
  onError(error: unknown): void;
  onDone(text: string): void;
}

type View = 'OPEN' | 'ISSUED' | 'CANCELLED' | 'ALL';
const VIEWS: { id: View; label: string; statuses: IndentStatus[] }[] = [
  { id: 'OPEN', label: 'Open', statuses: ['DRAFT', 'SUBMITTED'] },
  { id: 'ISSUED', label: 'Issued', statuses: ['ISSUED'] },
  { id: 'CANCELLED', label: 'Cancelled', statuses: ['CANCELLED'] },
  { id: 'ALL', label: 'All', statuses: ['DRAFT', 'SUBMITTED', 'ISSUED', 'CANCELLED'] },
];
const PRIORITY_TONE: Record<IndentPriority, 'slate' | 'amber' | 'red'> = { ROUTINE: 'slate', URGENT: 'amber', STAT: 'red' };
const STORES = [{ code: 'DISPENSARY', name: 'Pharmacy' }, { code: 'MAIN', name: 'Main store' }];

/** Ward indents: requisitions of medicines and consumables from a ward (and bed) to the pharmacy. */
export function IndentsPanel({ mode, canRaise, canCancel, canIssue, prefill, onPrefillUsed, onError, onDone }: Props) {
  const [view, setView] = useState<View>('OPEN');
  const [wardFilter, setWardFilter] = useState('');
  const [indents, setIndents] = useState<Indent[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState<{ indent?: Indent; wardCode?: string; bedCode?: string } | null>(null);

  const load = useCallback(async () => {
    try {
      // The pharmacy's open work is what the wards have sent; a ward's unsent drafts are its own.
      const statuses: IndentStatus[] = view === 'OPEN' && mode === 'pharmacy' ? ['SUBMITTED'] : VIEWS.find((v) => v.id === view)!.statuses;
      setIndents(await ward.indents(undefined, statuses));
    } catch (error) {
      onError(error);
    }
  }, [view, mode, onError]);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);
  useEffect(() => {
    if (prefill && canRaise) {
      setForm({ wardCode: prefill.wardCode, bedCode: prefill.bedCode });
      setSelected(null);
      onPrefillUsed?.();
    }
  }, [prefill, canRaise, onPrefillUsed]);

  const wards = useMemo(() => [...new Map((indents ?? []).map((i) => [i.wardCode, i.wardName])).entries()], [indents]);
  const shown = (indents ?? []).filter((i) => !wardFilter || i.wardCode === wardFilter);
  const indent = indents?.find((i) => i.id === selected) ?? null;
  const changed = async (saved: Indent, text: string) => {
    onDone(text);
    setForm(null);
    await load();
    setSelected(saved.id);
  };

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,34rem)]">
      <section aria-label="Indents" className="min-h-0 overflow-y-auto border-r border-slate-200 bg-white p-2">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-semibold">{mode === 'pharmacy' ? 'Ward indents to issue' : 'Ward indents'}</h2>
          <div role="group" aria-label="Indent status" className="flex gap-1">
            {VIEWS.map((v) => (
              <button key={v.id} type="button" aria-pressed={view === v.id} onClick={() => setView(v.id)}
                className={`btn h-6 border ${view === v.id ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-300 bg-white text-slate-700'}`}>
                {v.id === 'OPEN' && mode === 'pharmacy' ? 'To issue' : v.label}
              </button>
            ))}
          </div>
          <select aria-label="Ward" className="field h-6 w-44" value={wardFilter} onChange={(e) => setWardFilter(e.target.value)}>
            <option value="">All wards</option>{wards.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
          <button type="button" className="btn-ghost h-6" onClick={() => void load()}>Refresh</button>
          {canRaise && <button type="button" className="btn-primary ml-auto h-6" onClick={() => { setForm({}); setSelected(null); }}>New indent</button>}
        </div>
        {indents === null ? <p className="text-slate-400">Loading…</p> : shown.length === 0 ? (
          <p className="mt-6 text-center text-slate-400">
            {view === 'OPEN' && mode === 'pharmacy' ? 'No indents to issue.' : `No ${view === 'ALL' ? '' : `${VIEWS.find((v) => v.id === view)!.label.toLowerCase()} `}indents.`}
          </p>
        ) : (
          <table className="w-full text-[12px]">
            <thead><tr><th className="th">Indent</th><th className="th">Ward / bed</th><th className="th">Patient</th><th className="th">Items</th><th className="th">Priority</th><th className="th">Status</th><th className="th">Raised</th></tr></thead>
            <tbody>
              {shown.map((i) => (
                <tr key={i.id} aria-selected={selected === i.id} onClick={() => { setSelected(i.id); setForm(null); }}
                  className={`cursor-pointer border-t border-slate-100 hover:bg-indigo-50 ${selected === i.id ? 'bg-indigo-50' : ''}`}>
                  <td className="td font-mono">{i.number}</td>
                  <td className="td">{i.wardCode}{i.bedCode ? <span className="font-mono"> · {i.bedCode}</span> : ''}</td>
                  <td className="td truncate">{i.patientName ?? <span className="text-slate-400">ward stock</span>}</td>
                  <td className="td tabular-nums">{i.lines.length}</td>
                  <td className="td"><Badge tone={PRIORITY_TONE[i.priority]}>{i.priority}</Badge></td>
                  <td className="td"><Badge tone={INDENT_TONE[i.status]}>{INDENT_LABEL[i.status]}</Badge></td>
                  <td className="td whitespace-nowrap text-slate-500">{when(i.submittedAt ?? i.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <aside aria-label="Indent detail" className="min-h-0 overflow-y-auto bg-slate-50">
        {form ? (
          <IndentForm key={form.indent?.id ?? `${form.wardCode ?? ''}-${form.bedCode ?? ''}`} indent={form.indent}
            wardCode={form.wardCode} bedCode={form.bedCode} onCancel={() => setForm(null)} onError={onError} onSaved={changed} />
        ) : indent ? (
          <IndentDetail key={`${indent.id}-${indent.version}`} indent={indent} mode={mode} canRaise={canRaise} canCancel={canCancel} canIssue={canIssue}
            onEdit={() => setForm({ indent })} onError={onError} onChanged={changed} />
        ) : (
          <p className="m-6 text-center text-slate-400">
            {mode === 'pharmacy' ? 'Choose a sent indent to issue it.' : `Choose an indent to follow it${canRaise ? ', or raise a new one' : ''}.`}
          </p>
        )}
      </aside>
    </div>
  );
}

function IndentDetail({ indent: i, mode, canRaise, canCancel, canIssue, onEdit, onChanged, onError }: {
  indent: Indent;
  mode: 'ward' | 'pharmacy';
  canRaise: boolean;
  canCancel: boolean;
  canIssue: boolean;
  onEdit(): void;
  onChanged(saved: Indent, text: string): Promise<void>;
  onError(error: unknown): void;
}) {
  const [quantities, setQuantities] = useState<string[]>(() => i.lines.map((l) => String(l.requested)));
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const issuing = mode === 'pharmacy' && canIssue && i.status === 'SUBMITTED';
  // The pharmacy declines only what was sent; the ward cancels its drafts and sent indents.
  const mayCancel = canCancel && (i.status === 'SUBMITTED' || (i.status === 'DRAFT' && mode === 'ward'));

  const run = async (action: () => Promise<Indent>, text: (x: Indent) => string) => {
    setBusy(true);
    setProblems([]);
    try {
      const saved = await action();
      await onChanged(saved, text(saved));
    } catch (error) {
      if (error instanceof ApiError && [409, 412, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  const issue = () => {
    const found = issueProblems(i.lines, quantities);
    setProblems(found);
    if (found.length > 0) return;
    void run(() => ward.issueIndent(i.id, i.lines.map((l, n) => ({ lineId: l.id, quantity: Number(quantities[n]) }))), (x) => `${x.number} issued to ${x.wardName}`);
  };

  return (
    <div className="space-y-2 p-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 className="font-mono text-[15px] font-semibold">{i.number}</h2>
        <Badge tone={INDENT_TONE[i.status]}>{INDENT_LABEL[i.status]}</Badge>
        <Badge tone={PRIORITY_TONE[i.priority]}>{i.priority}</Badge>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 text-[12px]">
        <dt className="text-slate-500">From</dt><dd>{i.wardName}{i.bedCode ? <> · bed <span className="font-mono">{i.bedCode}</span></> : ''}</dd>
        {i.patientName && <><dt className="text-slate-500">Patient</dt><dd>{i.patientName} <span className="font-mono text-slate-500">{i.uhid} · {i.admissionNumber}</span></dd></>}
        <dt className="text-slate-500">To</dt><dd>{i.storeName}</dd>
        <dt className="text-slate-500">Raised</dt><dd>{i.raisedBy} · {when(i.createdAt)}</dd>
        {i.submittedAt && <><dt className="text-slate-500">Sent</dt><dd>{when(i.submittedAt)}</dd></>}
        {i.issuedAt && <><dt className="text-slate-500">Issued</dt><dd>{i.issuedBy} · {when(i.issuedAt)}</dd></>}
        {i.cancelledAt && <><dt className="text-slate-500">Cancelled</dt><dd>{when(i.cancelledAt)}: {i.cancelReason}</dd></>}
        {i.remarks && <><dt className="text-slate-500">Remarks</dt><dd>{i.remarks}</dd></>}
      </dl>
      <table className="w-full rounded border border-slate-200 bg-white text-[12px]">
        <thead><tr><th className="th">#</th><th className="th">Item</th><th className="th text-right">Asked</th><th className="th text-right">{issuing ? 'Issue' : 'Issued'}</th></tr></thead>
        <tbody>
          {i.lines.map((l, n) => (
            <tr key={l.id} className="border-t border-slate-100">
              <td className="td text-slate-400">{l.lineNo}</td>
              <td className="td">{l.itemText}{l.itemType === 'CONSUMABLE' && <span className="ml-1 text-[10px] text-slate-400">consumable</span>}{l.remarks && <div className="text-slate-500">{l.remarks}</div>}</td>
              <td className="td text-right tabular-nums">{l.requested} {l.unit}</td>
              <td className="td text-right tabular-nums">
                {issuing ? (
                  <input aria-label={`Issue ${l.itemText}`} inputMode="decimal" className="field ml-auto h-6 w-16 text-right" value={quantities[n] ?? ''} disabled={busy}
                    onChange={(e) => setQuantities((cur) => cur.map((q, k) => (k === n ? e.target.value : q)))} />
                ) : l.issued ?? '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {cancelling ? (
        <div className="flex gap-1">
          <input aria-label="Reason for cancelling" className="field" maxLength={300} autoFocus placeholder={mode === 'pharmacy' ? 'Why it cannot be issued' : 'Why it is no longer needed'}
            value={reason} onChange={(e) => setReason(e.target.value)} />
          <button type="button" className="btn-secondary" disabled={busy || !reason.trim()}
            onClick={() => void run(() => ward.cancelIndent(i.id, reason.trim()), (x) => `${x.number} cancelled`)}>Cancel indent</button>
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => setCancelling(false)}>Back</button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {mode === 'ward' && canRaise && i.status === 'DRAFT' && (
            <>
              <button type="button" className="btn-secondary" disabled={busy} onClick={onEdit}>Edit</button>
              <button type="button" className="btn-primary" disabled={busy}
                onClick={() => void run(() => ward.submitIndent(i.id), (x) => `${x.number} sent to ${x.storeName}`)}>Send to pharmacy</button>
            </>
          )}
          {issuing && <button type="button" className="btn-primary" disabled={busy} onClick={issue}>Issue</button>}
          {mayCancel && <button type="button" className="btn-ghost text-red-700" disabled={busy} onClick={() => setCancelling(true)}>{mode === 'pharmacy' ? 'Decline' : 'Cancel'}</button>}
        </div>
      )}
      {issuing && <p className="text-[11px] text-slate-500">Medicines leave {i.storeName} stock earliest expiry first. Enter 0 for an item you cannot supply.</p>}
      {mode === 'pharmacy' && canIssue && i.status === 'ISSUED' && <WardReturns indent={i} onError={onError} />}
    </div>
  );
}

/** Unused medicines the ward sends back: at most what this indent issued of each batch. */
function WardReturns({ indent, onError }: { indent: Indent; onError(error: unknown): void }) {
  const [batches, setBatches] = useState<IssuedBatch[] | null>(null);
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    ward.issuedBatches(indent.id).then(setBatches, onError);
  }, [indent.id, onError]);
  if (!batches || batches.length === 0) return null;
  const lines = Object.entries(quantities).filter(([, q]) => Number(q) > 0).map(([batchId, q]) => ({ batchId, quantity: Number(q) }));
  const over = batches.find((b) => Number(quantities[b.batchId] ?? 0) > b.issued - b.returned);
  const receive = async () => {
    setBusy(true);
    try {
      setBatches(await ward.returnToStock(indent.id, lines, reason.trim() || undefined));
      setQuantities({});
      setReason('');
      setMessage({ ok: true, text: `Returned to ${indent.storeName}` });
    } catch (error) {
      if (error instanceof ApiError && [409, 422].includes(error.status)) setMessage({ ok: false, text: error.message });
      else onError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label="Returns from the ward" className="space-y-1 rounded border border-slate-200 bg-white p-2 text-[12px]">
      <h3 className="section-title">Returns from the ward</h3>
      <table className="w-full text-[12px]">
        <thead><tr><th className="th">Medicine</th><th className="th">Batch</th><th className="th text-right">Issued</th><th className="th text-right">Returned</th><th className="th text-right">Return now</th></tr></thead>
        <tbody>{batches.map((b) => (
          <tr key={b.batchId} className="border-t border-slate-100">
            <td className="td">{b.brandName}</td><td className="td font-mono">{b.batchNumber}</td>
            <td className="td text-right tabular-nums">{b.issued}</td><td className="td text-right tabular-nums">{b.returned}</td>
            <td className="td text-right">
              <input aria-label={`Return ${b.brandName} batch ${b.batchNumber}`} inputMode="decimal" className="field ml-auto h-6 w-16 text-right"
                disabled={busy || b.issued - b.returned <= 0} value={quantities[b.batchId] ?? ''}
                onChange={(e) => setQuantities({ ...quantities, [b.batchId]: e.target.value })} />
            </td>
          </tr>
        ))}</tbody>
      </table>
      <div className="flex gap-1">
        <input aria-label="Reason for the return" className="field" maxLength={200} placeholder="Reason (e.g. patient discharged)" value={reason} onChange={(e) => setReason(e.target.value)} />
        <button type="button" className="btn-secondary" disabled={busy || lines.length === 0 || Boolean(over)} onClick={() => void receive()}>Receive back</button>
      </div>
      {over && <p role="alert" className="text-red-600">{over.brandName} batch {over.batchNumber}: only {over.issued - over.returned} can come back on this indent</p>}
      {message && <p role={message.ok ? 'status' : 'alert'} className={message.ok ? 'text-emerald-700' : 'text-red-600'}>{message.text}</p>}
    </section>
  );
}

let lineKey = 0;
const nextKey = () => `l${++lineKey}`;

function IndentForm({ indent, wardCode, bedCode, onSaved, onCancel, onError }: {
  indent?: Indent;
  wardCode?: string;
  bedCode?: string;
  onSaved(saved: Indent, text: string): Promise<void>;
  onCancel(): void;
  onError(error: unknown): void;
}) {
  const [board, setBoard] = useState<BoardEntry[]>([]);
  const [header, setHeader] = useState({
    wardCode: indent?.wardCode ?? wardCode ?? '', bedCode: indent?.bedCode ?? bedCode ?? '', store: indent?.store ?? 'DISPENSARY',
    priority: indent?.priority ?? ('ROUTINE' as IndentPriority), remarks: indent?.remarks ?? '',
  });
  const [lines, setLines] = useState<DraftLine[]>(() => indent?.lines.map((l) => ({
    key: nextKey(), itemType: l.itemType, drugId: l.drugId, itemText: l.itemText, unit: l.unit, quantity: String(l.requested),
  })) ?? []);
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<IndentItem[]>([]);
  const [consumable, setConsumable] = useState({ text: '', unit: '' });
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    ward.board().then(setBoard, onError);
  }, [onError]);
  useEffect(() => {
    if (query.trim().length < 2) {
      setItems([]);
      return undefined;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => ward.indentItems(query.trim(), controller.signal).then(setItems, () => undefined), 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query]);

  const wards = useMemo(() => [...new Map(board.map((b) => [b.wardCode, b.wardName])).entries()], [board]);
  const beds = board.filter((b) => b.wardCode === header.wardCode);
  const setLine = (key: string, patch: Partial<DraftLine>) => setLines((cur) => cur.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const addDrug = (item: IndentItem) => {
    setLines((cur) => (cur.some((l) => l.drugId === item.drugId) ? cur
      : [...cur, { key: nextKey(), itemType: 'DRUG', drugId: item.drugId, itemText: item.name, unit: item.unit, quantity: '' }]));
    setQuery('');
    setItems([]);
  };
  const addConsumable = () => {
    if (!consumable.text.trim()) return;
    setLines((cur) => [...cur, { key: nextKey(), itemType: 'CONSUMABLE', itemText: consumable.text.trim(), unit: consumable.unit.trim() || undefined, quantity: '' }]);
    setConsumable({ text: '', unit: '' });
  };

  const save = async (submit: boolean) => {
    const found = indentProblems(lines);
    if (!header.wardCode) found.unshift('Choose the ward');
    setProblems(found);
    if (found.length > 0) return;
    const input = {
      wardCode: header.wardCode, bedCode: header.bedCode || undefined, store: header.store, priority: header.priority,
      remarks: header.remarks.trim() || undefined, submit,
      lines: lines.map((l) => ({
        itemType: l.itemType, drugId: l.itemType === 'DRUG' ? l.drugId : undefined, itemText: l.itemType === 'CONSUMABLE' ? l.itemText : undefined,
        unit: l.unit, quantity: Number(l.quantity),
      })),
    };
    setBusy(true);
    try {
      const saved = indent ? await ward.replaceIndent(indent, input) : await ward.raiseIndent(input);
      await onSaved(saved, submit ? `${saved.number} sent to ${saved.storeName}` : `${saved.number} saved as a draft`);
    } catch (error) {
      if (error instanceof ApiError && [400, 404, 409, 412, 422].includes(error.status)) setProblems([error.message]);
      else onError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form aria-label={indent ? `Edit ${indent.number}` : 'New indent'} onSubmit={(e) => { e.preventDefault(); void save(true); }} className="space-y-2 p-3">
      <h2 className="text-[15px] font-semibold">{indent ? `Edit ${indent.number}` : 'New ward indent'}</h2>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-[11px] text-slate-500">Ward
          <select className="field" value={header.wardCode} disabled={busy} onChange={(e) => setHeader((h) => ({ ...h, wardCode: e.target.value, bedCode: '' }))}>
            <option value="">Choose…</option>{wards.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">For bed (optional)
          <select className="field" value={header.bedCode} disabled={busy || !header.wardCode} onChange={(e) => setHeader((h) => ({ ...h, bedCode: e.target.value }))}>
            <option value="">Ward stock</option>
            {beds.map((b) => <option key={b.bedCode} value={b.bedCode}>{b.bedCode}{b.occupant ? ` · ${b.occupant.patientName}` : ''}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">To
          <select className="field" value={header.store} disabled={busy} onChange={(e) => setHeader((h) => ({ ...h, store: e.target.value }))}>
            {STORES.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-500">Priority
          <select className="field" value={header.priority} disabled={busy} onChange={(e) => setHeader((h) => ({ ...h, priority: e.target.value as IndentPriority }))}>
            <option value="ROUTINE">Routine</option><option value="URGENT">Urgent</option><option value="STAT">STAT</option>
          </select>
        </label>
      </div>

      <div className="rounded border border-slate-200 bg-white p-2">
        <label className="block text-[11px] text-slate-500">Add a medicine (formulary)
          <input className="field" value={query} disabled={busy} placeholder="Type 2+ letters: brand, generic or code" onChange={(e) => setQuery(e.target.value)} />
        </label>
        {items.length > 0 && (
          <ul aria-label="Formulary matches" className="mt-1 max-h-40 overflow-y-auto rounded border border-slate-200">
            {items.map((it) => (
              <li key={it.drugId}>
                <button type="button" className="flex w-full gap-2 px-2 py-0.5 text-left text-[12px] hover:bg-indigo-50" onClick={() => addDrug(it)}>
                  <span className="font-medium">{it.name}</span><span className="text-slate-500">{it.dosageForm.toLowerCase()}</span>
                  <span className="ml-auto tabular-nums text-slate-500">pharmacy {it.inPharmacy} · store {it.inMainStore}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-1 grid grid-cols-[1fr_5rem_auto] items-end gap-1">
          <label className="text-[11px] text-slate-500">Or a consumable
            <input className="field" maxLength={200} value={consumable.text} disabled={busy} placeholder="e.g. IV cannula 22G" onChange={(e) => setConsumable((c) => ({ ...c, text: e.target.value }))}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addConsumable(); } }} />
          </label>
          <label className="text-[11px] text-slate-500">Unit
            <input className="field" maxLength={20} value={consumable.unit} disabled={busy} placeholder="piece" onChange={(e) => setConsumable((c) => ({ ...c, unit: e.target.value }))} />
          </label>
          <button type="button" className="btn-secondary" disabled={busy || !consumable.text.trim()} onClick={addConsumable}>Add</button>
        </div>
      </div>

      {lines.length > 0 && (
        <table className="w-full rounded border border-slate-200 bg-white text-[12px]">
          <thead><tr><th className="th">Item</th><th className="th w-20">Quantity</th><th className="th w-16">Unit</th><th /></tr></thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.key} className="border-t border-slate-100">
                <td className="td">{l.itemText}{l.itemType === 'CONSUMABLE' && <span className="ml-1 text-[10px] text-slate-400">consumable</span>}</td>
                <td className="td"><input aria-label={`Quantity of ${l.itemText}`} inputMode="decimal" className="field h-6 text-right" value={l.quantity} disabled={busy} onChange={(e) => setLine(l.key, { quantity: e.target.value })} /></td>
                <td className="td text-slate-500">{l.unit}</td>
                <td className="td"><button type="button" className="btn-ghost h-6" aria-label={`Remove ${l.itemText}`} disabled={busy} onClick={() => setLines((cur) => cur.filter((x) => x.key !== l.key))}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <label className="block text-[11px] text-slate-500">Remarks
        <input className="field" maxLength={300} value={header.remarks} disabled={busy} onChange={(e) => setHeader((h) => ({ ...h, remarks: e.target.value }))} />
      </label>
      {problems.length > 0 && <ul role="alert" className="text-[12px] text-red-600">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => void save(false)}>Save draft</button>
        <button type="submit" className="btn-primary" disabled={busy}>Send to pharmacy</button>
      </div>
    </form>
  );
}
