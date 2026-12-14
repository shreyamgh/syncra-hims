// Go-live readiness (Patient Service): is the clinical knowledge the system relies on signed off?
import { api } from './http';

export type KnowledgeStatus = 'REVIEWED' | 'NOT_REVIEWED' | 'UNAVAILABLE';
export type RangesStatus = 'SIGNED_OFF' | 'CHANGED_SINCE_SIGN_OFF' | 'NOT_SIGNED_OFF';

export interface LabRangeSignOff {
  id: string;
  signatoryName: string;
  signatoryDesignation: string;
  authorityReference: string;
  note?: string;
  recordedBy: string;
  recordedAt: string;
  parameters: number;
  /** Whether it still covers the intervals as they are now. */
  current: boolean;
}

export interface Readiness {
  ready: boolean;
  cdss: {
    status: KnowledgeStatus;
    version?: string;
    reviewNote?: string;
    interactions?: number;
    generics?: number;
    howTo: string;
  };
  labRanges: {
    status: RangesStatus;
    parameters: number;
    withoutInterval: number;
    withoutLoinc: number;
    latest?: LabRangeSignOff;
    history: LabRangeSignOff[];
    howTo: string;
  };
}

export interface SignOffInput {
  signatoryName: string;
  signatoryDesignation: string;
  authorityReference: string;
  note?: string;
  attested: boolean;
}

export const readiness = {
  get: () => api<Readiness>('/api/v1/emr/readiness'),
  signOffLabRanges: (input: SignOffInput) =>
    api<Readiness>('/api/v1/emr/readiness/lab-ranges/sign-off', { method: 'POST', body: input }),
};
