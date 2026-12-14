import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LabRangeSignOff, Readiness } from '../api/readiness';
import { AdminDesk } from './AdminDesk';
import { ReadinessBanner } from './ReadinessBanner';
import { ReadinessPanel } from './ReadinessPanel';

const ADMIN = { token: 't', subject: 'dev.admin', roles: ['ADMINISTRATOR'], expiresAt: Date.now() + 3_600_000 };

const KB_HOW_TO = 'The pharmacist and the drug & therapeutics committee review knowledge.json and set "reviewed": true.';
const RANGES_HOW_TO = 'The laboratory director compares every interval with the laboratory\'s own verified intervals.';

function signOff(patch: Partial<LabRangeSignOff> = {}): LabRangeSignOff {
  return {
    id: 'so-1', signatoryName: 'Dr Meena Kulkarni', signatoryDesignation: 'Laboratory Director', authorityReference: 'LAB/SOP/017 rev 3',
    recordedBy: 'dev.admin', recordedAt: '2026-12-10T05:30:00Z', parameters: 15, current: true, ...patch,
  };
}

function readiness(patch: { cdss?: Partial<Readiness['cdss']>; labRanges?: Partial<Readiness['labRanges']> } = {}): Readiness {
  const r: Readiness = {
    ready: false,
    cdss: { status: 'NOT_REVIEWED', version: '2026.11-starter', reviewNote: 'Starter set: not reviewed by this hospital',
      interactions: 42, generics: 120, howTo: KB_HOW_TO, ...patch.cdss },
    labRanges: { status: 'NOT_SIGNED_OFF', parameters: 15, withoutInterval: 2, withoutLoinc: 0, history: [], howTo: RANGES_HOW_TO, ...patch.labRanges },
  };
  r.ready = r.cdss.status === 'REVIEWED' && r.labRanges.status === 'SIGNED_OFF';
  return r;
}

interface Call { method: string; url: string; body?: Record<string, unknown> }
let calls: Call[];
let state: Readiness | 'down';

beforeEach(() => {
  calls = [];
  state = readiness();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
    if (url === '/api/v1/emr/readiness') return state === 'down' ? json({ detail: 'Service unavailable' }, 503) : json(state);
    if (url === '/api/v1/emr/readiness/lab-ranges/sign-off' && method === 'POST' && state !== 'down') {
      const latest = signOff({ id: 'so-2', signatoryName: body.signatoryName, signatoryDesignation: body.signatoryDesignation,
        authorityReference: body.authorityReference, recordedAt: new Date().toISOString() });
      state = readiness({ cdss: state.cdss, labRanges: { status: 'SIGNED_OFF', latest, history: [latest, ...state.labRanges.history] } });
      return json(state);
    }
    if (url === '/api/v1/iam/users' || url === '/api/v1/iam/staff') return json([]);
    if (url === '/api/v1/abdm/sandbox-checklist') {
      return json({ enabled: true, consentManager: 'sbx', production: false, items: [
        { item: 'PATHS', title: 'Gateway and callback paths', setting: '1 outbound path(s) replaced',
          change: 'SYNCRA_ABDM_SANDBOX_PATH_OVERRIDES=NAME=/path,… (inbound paths: AbdmPaths)', status: 'CONFIRMED' },
        { item: 'CHECKSUM', title: 'Checksum of pushed records', setting: 'MD5, hex, of the plain record',
          change: 'SYNCRA_ABDM_SANDBOX_CHECKSUM_ENCODING=MD5_HEX|MD5_BASE64|SHA256_HEX', status: 'TO_CONFIRM',
          note: 'Records received are accepted with any of these' },
        { item: 'TOKEN_ISSUER', title: "Issuer of ABDM's callback tokens", setting: 'Not pinned (any issuer)',
          change: 'SYNCRA_ABDM_TOKEN_ISSUER', status: 'ACTION_NEEDED' }],
        paths: [{ name: 'HIU_CONSENT_FETCH', direction: 'OUTBOUND', path: '/consent/v3/fetch-details', overridden: true }] });
    }
    return json({ detail: `unexpected ${method} ${url}` }, 404);
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Go-live readiness', () => {
  it('lists the ABDM details still to confirm in the sandbox, with the setting that changes each', async () => {
    const user = userEvent.setup();
    render(<AdminDesk session={ADMIN} />);
    await user.click(screen.getByRole('tab', { name: 'Go-live readiness' }));
    const abdm = await screen.findByRole('region', { name: 'ABDM sandbox verification' });
    expect(abdm).toHaveTextContent('2 to confirm');
    expect(abdm).toHaveTextContent('ABDM on · consent manager sbx');
    const rows = within(abdm).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Gateway and callback paths1 outbound path(s) replaced');
    expect(rows[1]).toHaveTextContent('Confirmed in the sandbox');
    expect(rows[2]).toHaveTextContent('To confirm in the sandbox');
    expect(rows[2]).toHaveTextContent('SYNCRA_ABDM_SANDBOX_CHECKSUM_ENCODING');
    expect(rows[3]).toHaveTextContent('Action needed');
    expect(within(abdm).getByText('/consent/v3/fetch-details')).toBeInTheDocument();
  });

  it('shows what is not signed off and records the laboratory director\'s sign-off of the ranges', async () => {
    const user = userEvent.setup();
    render(<AdminDesk session={ADMIN} />);
    await user.click(screen.getByRole('tab', { name: 'Go-live readiness' }));

    expect(await screen.findByText('Not ready for patients')).toBeInTheDocument();
    const kb = screen.getByRole('region', { name: 'Drug-safety knowledge base' });
    expect(kb).toHaveTextContent('Not reviewed');
    expect(kb).toHaveTextContent('2026.11-starter');
    expect(kb).toHaveTextContent('42 interaction rules over 120 generics');
    expect(kb).toHaveTextContent('"reviewed": true');
    // The knowledge base is reviewed in its file, by people: nothing here can mark it reviewed.
    expect(within(kb).queryByRole('button')).not.toBeInTheDocument();
    expect(within(kb).queryByRole('checkbox')).not.toBeInTheDocument();

    const lab = screen.getByRole('region', { name: 'Laboratory reference ranges' });
    expect(lab).toHaveTextContent('Not signed off');
    expect(lab).toHaveTextContent('15 parameters in use, 2 without a reference interval (flagged by hand)');

    const form = within(lab).getByRole('form', { name: 'Record the sign-off' });
    await user.click(within(form).getByRole('button', { name: 'Record sign-off' }));
    const alert = within(form).getByRole('alert');
    expect(alert).toHaveTextContent("Enter the signatory's name");
    expect(alert).toHaveTextContent('must confirm they reviewed every interval');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    await user.type(within(form).getByRole('textbox', { name: 'Signatory' }), 'Dr Meena Kulkarni');
    await user.type(within(form).getByRole('textbox', { name: 'Designation' }), 'Laboratory Director');
    await user.type(within(form).getByRole('textbox', { name: /Authority/ }), 'LAB/SOP/017 rev 3');
    // Not yet attested: still refused.
    await user.click(within(form).getByRole('button', { name: 'Record sign-off' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('must confirm');
    await user.click(within(form).getByRole('checkbox'));
    await user.click(within(form).getByRole('button', { name: 'Record sign-off' }));

    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
    // An empty note is not sent.
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
      signatoryName: 'Dr Meena Kulkarni', signatoryDesignation: 'Laboratory Director', authorityReference: 'LAB/SOP/017 rev 3', attested: true,
    });
    expect(await screen.findByRole('status')).toHaveTextContent('Reference intervals signed off by Dr Meena Kulkarni');
    const after = screen.getByRole('region', { name: 'Laboratory reference ranges' });
    expect(after).toHaveTextContent('Signed off by Dr Meena Kulkarni, Laboratory Director');
    expect(within(after).queryByRole('form')).not.toBeInTheDocument();
    // The knowledge base still holds go-live back.
    expect(screen.getByText('Not ready for patients')).toBeInTheDocument();
  });

  it('re-opens the sign-off when an interval changed since, and only administrators may record it', async () => {
    const old = signOff({ current: false, recordedAt: '2026-11-01T05:30:00Z' });
    state = readiness({ cdss: { status: 'REVIEWED', version: 'hospital-2027.1', reviewNote: undefined },
      labRanges: { status: 'CHANGED_SINCE_SIGN_OFF', latest: old, history: [old, signOff({ id: 'so-0', current: false })] } });
    const { unmount } = render(<ReadinessPanel canSignOff={false} onError={vi.fn()} onDone={vi.fn()} />);
    const lab = await screen.findByRole('region', { name: 'Laboratory reference ranges' });
    expect(lab).toHaveTextContent('Changed since sign-off');
    expect(lab).toHaveTextContent('Last signed off by Dr Meena Kulkarni');
    expect(lab).toHaveTextContent('must be signed off again');
    expect(lab).toHaveTextContent('Earlier sign-offs (1)');
    expect(screen.getByRole('region', { name: 'Drug-safety knowledge base' })).toHaveTextContent('Reviewed');
    // A pharmacist or lab technician reads the checklist; they cannot sign it off.
    expect(within(lab).queryByRole('form')).not.toBeInTheDocument();
    unmount();

    render(<ReadinessPanel canSignOff onError={vi.fn()} onDone={vi.fn()} />);
    expect(await screen.findByRole('form', { name: 'Record the sign-off' })).toBeInTheDocument();
  });

  it('reports everything signed off as ready', async () => {
    state = readiness({ cdss: { status: 'REVIEWED', version: 'hospital-2027.1' }, labRanges: { status: 'SIGNED_OFF', latest: signOff(), history: [signOff()] } });
    render(<ReadinessPanel canSignOff onError={vi.fn()} onDone={vi.fn()} />);
    expect(await screen.findByText('Ready')).toBeInTheDocument();
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
  });
});

describe('Readiness banners', () => {
  it('reminds the pharmacy that the drug-safety rules are not reviewed', async () => {
    render(<ReadinessBanner item="cdss" />);
    expect(await screen.findByRole('note', { name: 'Go-live sign-off' }))
      .toHaveTextContent('2026.11-starter is the starter rule set, not yet reviewed');
  });

  it('reminds the laboratory that its ranges are not signed off, and says so again after a change', async () => {
    const { unmount } = render(<ReadinessBanner item="labRanges" />);
    expect(await screen.findByRole('note', { name: 'Go-live sign-off' })).toHaveTextContent('not yet signed off by the laboratory director');
    unmount();
    state = readiness({ labRanges: { status: 'CHANGED_SINCE_SIGN_OFF', latest: signOff({ current: false }) } });
    render(<ReadinessBanner item="labRanges" />);
    expect(await screen.findByRole('note', { name: 'Go-live sign-off' })).toHaveTextContent('must be signed off again');
  });

  it('shows nothing once signed off, or when the status cannot be read', async () => {
    state = readiness({ cdss: { status: 'REVIEWED' }, labRanges: { status: 'SIGNED_OFF', latest: signOff() } });
    const { unmount } = render(<><ReadinessBanner item="cdss" /><ReadinessBanner item="labRanges" /></>);
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/v1/emr/readiness')).toHaveLength(2));
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    unmount();
    state = 'down';
    render(<ReadinessBanner item="cdss" />);
    await waitFor(() => expect(calls.filter((c) => c.url === '/api/v1/emr/readiness')).toHaveLength(3));
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});
