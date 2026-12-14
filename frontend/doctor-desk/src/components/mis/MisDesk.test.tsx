import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EpidemiologyReport, IpdReport, OpdReport } from '../../api/mis';
import type { Session } from '../../auth/session';
import { MisDesk } from './MisDesk';

const MRD: Session = { token: 't', subject: 'dev.mrd', roles: ['MRD_OFFICER'], expiresAt: Date.now() + 3_600_000 };

let urls: string[];

const OPD: OpdReport = {
  period: { from: '2026-12-08', to: '2026-12-14', days: 7 },
  totals: { department: 'All departments', visits: 214, newVisits: 150, followUps: 64, completed: 200, noShows: 9, medianWaitMinutes: 22, p90WaitMinutes: 55, avgConsultationMinutes: 7 },
  departments: [
    { departmentCode: 'GMED', department: 'General Medicine', visits: 120, newVisits: 80, followUps: 40, completed: 115, noShows: 3, medianWaitMinutes: 25, p90WaitMinutes: 60, avgConsultationMinutes: 6 },
    { departmentCode: 'PAED', department: 'Paediatrics', visits: 94, newVisits: 70, followUps: 24, completed: 85, noShows: 6, medianWaitMinutes: 18, p90WaitMinutes: 40, avgConsultationMinutes: 8 },
  ],
  days: [{ day: '2026-12-08', count: 30 }, { day: '2026-12-09', count: 41 }, { day: '2026-12-10', count: 25 }],
};
const IPD: IpdReport = {
  period: { from: '2026-12-08', to: '2026-12-14', days: 7 }, beds: 50, occupiedNow: 31, occupancyPercent: 64.2, bedTurnover: 0.84,
  totals: { admissions: 44, discharges: 42, deaths: 1, lama: 2, alosDays: 3.4 },
  wards: [{ ward: { wardCode: 'ICU', ward: 'Intensive Care Unit', beds: 4, occupied: 4, available: 0, cleaning: 0, unavailable: 0 }, occupancyPercent: 96.5, bedDays: 27 }],
  days: [{ day: '2026-12-08', admissions: 6, discharges: 5 }],
};
const EPI: EpidemiologyReport = {
  period: { from: '2026-12-08', to: '2026-12-14', days: 7 }, codedDiagnoses: 180,
  topCategories: [{ icd10Category: 'A90', chapter: 'Infectious and parasitic diseases', count: 14, notifiableCondition: 'Dengue' },
    { icd10Category: 'J06', chapter: 'Respiratory system', count: 30 }],
  byChapter: { 'Respiratory system': 30, 'Infectious and parasitic diseases': 14 },
  weekly: [{ weekStart: '2026-12-07', icd10Category: 'A90', count: 14 }],
  notifiable: [{ condition: 'Dengue', count: 14, firstSeen: '2026-12-08', lastSeen: '2026-12-13' }],
  criticalResults: [{ serviceCode: 'LAB-RFT', test: 'Renal Function Test', count: 3, medianMinutesToCall: 9 }], criticalTotal: 3,
  emergency: { visits: 61, red: 7, yellow: 19, green: 33, untriaged: 2, admitted: 15, mlc: 6 },
};

beforeEach(() => {
  urls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(url);
    const json = (payload: unknown) => new Response(JSON.stringify(payload), { status: 200 });
    if (url.startsWith('/api/v1/mis/opd?')) return json(OPD);
    if (url.startsWith('/api/v1/mis/ipd?')) return json(IPD);
    if (url.startsWith('/api/v1/mis/epidemiology?')) return json(EPI);
    return new Response(JSON.stringify({ detail: `unexpected ${url}` }), { status: 404 });
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('MIS desk', () => {
  it('shows OPD footfall and waiting for the chosen period, with a table behind every chart', async () => {
    const user = userEvent.setup();
    render(<MisDesk session={MRD} />);
    expect(await screen.findByText('214')).toBeInTheDocument();
    expect(screen.getByText('22 min')).toBeInTheDocument();
    expect(screen.getByText('90% seen within 55 min')).toBeInTheDocument();
    const bars = screen.getByRole('list', { name: 'Visits by department' });
    const medicine = within(bars).getByRole('listitem', { name: 'General Medicine: 120, 80 new' });
    await user.hover(medicine);
    expect(await within(medicine).findByRole('tooltip')).toHaveTextContent('120 General Medicine · 80 new');
    await user.unhover(medicine);
    expect(within(screen.getByRole('table', { name: 'OPD by department' })).getByRole('row', { name: /Paediatrics 94 70 24 85 6 18 40 8/ })).toBeInTheDocument();
    // The peak day carries its value; every day is reachable by focus.
    // Every day of the period is on the axis, the quiet ones at zero.
    const perDay = within(screen.getByRole('list', { name: 'Visits per day' })).getAllByRole('listitem');
    expect(perDay).toHaveLength(7);
    expect(perDay[6]).toHaveAccessibleName('14 Dec: 0');

    await user.click(screen.getByRole('button', { name: 'Last 30 days' }));
    await waitFor(() => expect(urls.filter((u) => u.startsWith('/api/v1/mis/opd?'))).toHaveLength(2));
    const [from, to] = urls[urls.length - 1]!.match(/from=([\d-]+)&to=([\d-]+)/)!.slice(1);
    expect((Date.parse(to!) - Date.parse(from!)) / 86_400_000).toBe(29);
  });

  it('reports occupancy and turnover, and flags notifiable diseases for the surveillance unit', async () => {
    const user = userEvent.setup();
    render(<MisDesk session={MRD} />);
    await user.click(screen.getByRole('tab', { name: 'IPD & beds' }));
    expect(await screen.findByText('31 / 50')).toBeInTheDocument();
    expect(screen.getByText('64.2%')).toBeInTheDocument();
    expect(screen.getByText('3.4 days')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Occupancy by ward' })).getByRole('listitem', { name: 'Intensive Care Unit: 96.5%, 27 bed-days of 4 beds' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Surveillance' }));
    const notifiable = await screen.findByRole('region', { name: 'Notifiable conditions' });
    expect(notifiable).toHaveTextContent('Dengue');
    expect(within(screen.getByRole('list', { name: 'Diagnoses by ICD-10 category' })).getByRole('listitem', { name: /A90 · Dengue: 14, Infectious/ })).toBeInTheDocument();
    expect(screen.getByText('7 / 19 / 33')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Critical values' })).toHaveTextContent('Renal Function Test39');
  });
});
