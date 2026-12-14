import { useEffect, useRef } from 'react';
import { ExternalRecordsPanel } from './ExternalRecordsPanel';

/**
 * The External Records drawer on the Doctor Desk: records from other hospitals through ABDM (HIU),
 * over the consultation, so the doctor reads them without leaving the patient. Esc closes it.
 */
export function ExternalRecordsDrawer({ uhid, patientName, isDoctor, onClose, onError, onDone }: {
  uhid: string;
  patientName: string;
  isDoctor: boolean;
  onClose(): void;
  onError(error: unknown): void;
  onDone(text: string): void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div aria-hidden="true" className="absolute inset-0 bg-slate-900/30" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-label="External records"
        className="relative flex h-full w-[min(46rem,95vw)] flex-col border-l border-slate-200 bg-slate-50 shadow-2xl">
        <header className="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
          <h2 className="text-[14px] font-semibold">External records</h2>
          <span className="truncate text-[12px] text-slate-500">{patientName} · {uhid}</span>
          <button ref={close} type="button" className="btn-ghost ml-auto h-6" onClick={onClose} title="Close (Esc)">Close</button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ExternalRecordsPanel uhid={uhid} isDoctor={isDoctor} onError={onError} onDone={onDone} />
        </div>
      </div>
    </div>
  );
}
