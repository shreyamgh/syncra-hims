import { useEffect, useState } from 'react';
import { type Readiness, readiness as api } from '../api/readiness';

/**
 * A desk's reminder that the clinical knowledge it relies on is not yet signed off for go-live:
 * the drug-safety knowledge base on the pharmacy desk, the reference intervals in the laboratory.
 * Shows nothing once signed off (or if the status cannot be read).
 */
export function ReadinessBanner({ item }: { item: 'cdss' | 'labRanges' }) {
  const [state, setState] = useState<Readiness | null>(null);
  useEffect(() => {
    api.get().then(setState, () => setState(null));
  }, []);
  if (!state) return null;
  if (item === 'cdss') {
    if (state.cdss.status === 'REVIEWED') return null;
    return (
      <p role="note" aria-label="Go-live sign-off" className="border-b border-amber-300 bg-amber-50 px-3 py-1 text-[12px] text-amber-900">
        {state.cdss.status === 'NOT_REVIEWED'
          ? `Drug-safety knowledge base ${state.cdss.version ?? ''} is the starter rule set, not yet reviewed by the pharmacist and the drug & therapeutics committee. Review it and set "reviewed": true before go-live.`
          : 'The drug-safety knowledge base could not be checked.'}
      </p>
    );
  }
  if (state.labRanges.status === 'SIGNED_OFF') return null;
  return (
    <p role="note" aria-label="Go-live sign-off" className="border-b border-amber-300 bg-amber-50 px-3 py-1 text-[12px] text-amber-900">
      {state.labRanges.status === 'NOT_SIGNED_OFF'
        ? 'Reference intervals are the starter values, not yet signed off by the laboratory director (NABL / ISO 15189). Flags computed from them need checking until they are.'
        : 'A reference interval has changed since the laboratory director signed them off: they must be signed off again.'}
    </p>
  );
}
