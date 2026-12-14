// MIS dashboards (Patient Service, /api/v1/mis): aggregates only, for administrators and the MRD.
import { api } from './http';

export interface Period { from: string; to: string; days: number }

export interface DepartmentLoad {
  departmentCode?: string;
  department: string;
  visits: number;
  newVisits: number;
  followUps: number;
  completed: number;
  noShows: number;
  medianWaitMinutes?: number;
  p90WaitMinutes?: number;
  avgConsultationMinutes?: number;
}

export interface OpdReport { period: Period; totals: DepartmentLoad; departments: DepartmentLoad[]; days: { day: string; count: number }[] }

export interface WardBeds { wardCode: string; ward: string; beds: number; occupied: number; available: number; cleaning: number; unavailable: number }

export interface IpdReport {
  period: Period;
  beds: number;
  occupiedNow: number;
  occupancyPercent?: number;
  totals: { admissions: number; discharges: number; deaths: number; lama: number; alosDays?: number };
  bedTurnover?: number;
  wards: { ward: WardBeds; occupancyPercent?: number; bedDays: number }[];
  days: { day: string; admissions: number; discharges: number }[];
}

export interface Amount { key: string; collected: number; refunded: number }

export interface RevenueReport {
  period: Period;
  collected: number;
  refunded: number;
  net: number;
  selfPay: number;
  payerSettled: number;
  byBillType: Amount[];
  byMode: Amount[];
  days: { day: string; billType: string; amount: number }[];
  dues: { billType: string; bills: number; amount: number }[];
  duesTotal: number;
  claims: { payer: string; payerType: string; status: string; claims: number; claimed: number; approved: number; settled: number }[];
}

export interface EpidemiologyReport {
  period: Period;
  codedDiagnoses: number;
  topCategories: { icd10Category: string; chapter: string; count: number; notifiableCondition?: string }[];
  byChapter: Record<string, number>;
  weekly: { weekStart: string; icd10Category: string; count: number }[];
  notifiable: { condition: string; count: number; firstSeen: string; lastSeen: string }[];
  criticalResults: { serviceCode: string; test: string; count: number; medianMinutesToCall?: number }[];
  criticalTotal: number;
  emergency: { visits: number; red: number; yellow: number; green: number; untriaged: number; admitted: number; mlc: number };
}

const q = (from: string, to: string) => `from=${from}&to=${to}`;

export const mis = {
  opd: (from: string, to: string) => api<OpdReport>(`/api/v1/mis/opd?${q(from, to)}`),
  ipd: (from: string, to: string) => api<IpdReport>(`/api/v1/mis/ipd?${q(from, to)}`),
  revenue: (from: string, to: string) => api<RevenueReport>(`/api/v1/mis/revenue?${q(from, to)}`),
  epidemiology: (from: string, to: string) => api<EpidemiologyReport>(`/api/v1/mis/epidemiology?${q(from, to)}`),
};
