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

export type AbdmCheckStatus = 'CONFIRMED' | 'TO_CONFIRM' | 'ACTION_NEEDED';

export interface AbdmCheck {
  item: 'PATHS' | 'ABHA_NUMBER_FORMAT' | 'CHECKSUM' | 'ERROR_FORMAT' | 'TOKEN_ISSUER';
  title: string;
  setting: string;
  change: string;
  status: AbdmCheckStatus;
  note?: string;
}

export interface AbdmChecklist {
  enabled: boolean;
  consentManager: string;
  production: boolean;
  items: AbdmCheck[];
  paths: { name: string; direction: 'INBOUND' | 'OUTBOUND'; path: string; overridden: boolean }[];
}

export const readiness = {
  get: () => api<Readiness>('/api/v1/emr/readiness'),
  /** ABDM message details to confirm in the sandbox (ABDM Service; administrators). */
  abdmChecklist: () => api<AbdmChecklist>('/api/v1/abdm/sandbox-checklist'),
  signOffLabRanges: (input: SignOffInput) =>
    api<Readiness>('/api/v1/emr/readiness/lab-ranges/sign-off', { method: 'POST', body: input }),
};
