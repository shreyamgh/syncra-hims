import { useState } from 'react';
import {
  type AbhaLoginMethod, type AbhaProfile, type EnrolmentCreated, type EnrolmentStarted, type LinkedAbha, type OtpRequested,
  type Verified, abha, openAbhaCard,
} from '../../api/abha';
import type { Patient } from '../../api/frontoffice';
import {
  aadhaarDigits, aadhaarProblem, abhaAddressProblem, abhaNumberProblem, formatAbhaNumber, maskAadhaar, otpProblem,
} from '../../emr/abha';
import { Badge } from '../ui';

type Mode = 'verify' | 'enrol';

interface Props {
  /** The patient to attach the ABHA to; without one, a verified ABHA starts a registration. */
  patient?: Patient;
  initialMode?: Mode;
  onLinked(linked: LinkedAbha): void;
  onRegisterFrom?(profile: AbhaProfile, verificationId: string): void;
  onOpenExisting?(uhid: string): void;
  onClose(): void;
  onError(error: unknown): void;
  onDone(text: string): void;
}

const MOBILE = /^[6-9]\d{9}$/;

/**
 * ABDM Milestone 1 at the desk: verify the patient's ABHA by OTP, or create one with their
 * Aadhaar (OTP to the Aadhaar-linked mobile). The Aadhaar number lives only in the input until it
 * is sent, and is shown afterwards only as XXXX-XXXX-1234.
 */
export function AbhaPanel({ patient, initialMode = 'verify', ...rest }: Props) {
  const [mode, setMode] = useState<Mode>(initialMode);
  return (
    <section aria-label="ABHA" className="space-y-2 rounded border border-indigo-200 bg-white p-2">
      <div className="flex items-center gap-1">
        <h3 className="section-title mr-2">ABHA{patient ? ` for ${patient.fullName}` : ''}</h3>
        <div role="tablist" aria-label="ABHA action" className="flex gap-1">
          {(['verify', 'enrol'] as const).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)}
              className={`btn h-6 ${mode === m ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'}`}>
              {m === 'verify' ? 'Verify existing ABHA' : 'Create ABHA with Aadhaar'}
            </button>
          ))}
        </div>
        <button type="button" className="btn-ghost ml-auto h-6" onClick={rest.onClose}>Close</button>
      </div>
      {mode === 'verify' ? <VerifyFlow patient={patient} {...rest} /> : <EnrolFlow patient={patient} {...rest} />}
    </section>
  );
}

type FlowProps = Omit<Props, 'initialMode' | 'onClose'>;

function ProfileCard({ profile, title }: { profile: AbhaProfile; title: string }) {
  return (
    <div aria-label="ABHA profile" className="rounded bg-slate-50 p-2 text-[12px]">
      <p className="font-medium">{title}</p>
      <p><b>{profile.name}</b> · {profile.gender ?? '?'} · born {profile.yearOfBirth ?? '?'}</p>
      <p className="font-mono">{formatAbhaNumber(profile.abhaNumber)}{profile.abhaAddress ? ` · ${profile.abhaAddress}` : ''}</p>
      {(profile.districtName || profile.stateName) && <p className="text-slate-500">{[profile.districtName, profile.stateName].filter(Boolean).join(', ')}</p>}
    </div>
  );
}

/** After a profile is verified: attach it, open the patient who already has it, or register from it. */
function Outcome({ patient, verificationId, profile, existing, linked, onLinked, onRegisterFrom, onOpenExisting, onError }: FlowProps & {
  verificationId: string;
  profile: AbhaProfile;
  existing?: { patientId: string; uhid: string; name: string };
  linked?: LinkedAbha;
}) {
  const [busy, setBusy] = useState(false);
  if (linked) {
    return <p role="status" className="text-[12px] text-emerald-800">ABHA attached to {linked.uhid} as verified.</p>;
  }
  if (existing && existing.patientId !== patient?.id) {
    return (
      <div role="alert" className="flex items-center gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-[12px] text-amber-900">
        This ABHA already belongs to {existing.name} ({existing.uhid}).
        {onOpenExisting && <button type="button" className="btn-secondary ml-auto h-6" onClick={() => onOpenExisting(existing.uhid)}>Open {existing.uhid}</button>}
      </div>
    );
  }
  if (patient) {
    return (
      <button type="button" className="btn-primary" disabled={busy} onClick={() => {
        setBusy(true);
        void abha.link(patient.id, verificationId).then(onLinked, onError).finally(() => setBusy(false));
      }}>Attach to {patient.uhid}</button>
    );
  }
  return onRegisterFrom
    ? <button type="button" className="btn-primary" onClick={() => onRegisterFrom(profile, verificationId)}>Register with these details</button>
    : null;
}

function VerifyFlow(props: FlowProps) {
  const { patient, onLinked, onError, onDone } = props;
  const [method, setMethod] = useState<AbhaLoginMethod>('MOBILE_OTP');
  const [abhaNumber, setAbhaNumber] = useState(patient?.abhaNumber && !patient.abhaVerified ? patient.abhaNumber : '');
  const [requested, setRequested] = useState<OtpRequested | null>(null);
  const [otp, setOtp] = useState('');
  const [verified, setVerified] = useState<Verified | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const send = () => {
    const found = abhaNumberProblem(abhaNumber);
    setProblem(found);
    if (!found) void run(async () => {
      setRequested(await abha.requestOtp(method, abhaNumber.replace(/[\s-]/g, '')));
      setOtp('');
    });
  };

  const verify = () => {
    const found = otpProblem(otp);
    setProblem(found);
    if (!found) void run(async () => {
      const result = await abha.verify(method, requested!.txnId, otp.trim(), abhaNumber.replace(/[\s-]/g, ''), patient?.id);
      setVerified(result);
      setOtp('');
      if (result.linked) {
        onDone(`ABHA ${formatAbhaNumber(result.linked.abhaNumber)} verified and attached to ${result.linked.uhid}.`);
        onLinked(result.linked);
      }
    });
  };

  if (verified) {
    return (
      <div className="space-y-2">
        <ProfileCard profile={verified.profile} title="Verified with ABDM" />
        <Outcome {...props} verificationId={verified.verificationId} profile={verified.profile}
          existing={verified.existingPatient} linked={verified.linked} />
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-[12rem_1fr_auto] items-end gap-2">
        <label className="text-[11px] text-slate-500">OTP goes to
          <select className="field" value={method} disabled={busy || Boolean(requested)} onChange={(e) => setMethod(e.target.value as AbhaLoginMethod)}>
            <option value="MOBILE_OTP">Mobile registered with ABHA</option>
            <option value="AADHAAR_OTP">Aadhaar-linked mobile</option>
          </select>
        </label>
        <label className="text-[11px] text-slate-500">ABHA number
          <input className="field font-mono" inputMode="numeric" maxLength={17} placeholder="91-1234-5678-9012" value={abhaNumber}
            disabled={busy || Boolean(requested)} onChange={(e) => setAbhaNumber(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } }} />
        </label>
        {!requested
          ? <button type="button" className="btn-primary" disabled={busy} onClick={send}>Send OTP</button>
          : <button type="button" className="btn-ghost" disabled={busy} onClick={() => setRequested(null)}>Change</button>}
      </div>
      {requested && (
        <div className="grid grid-cols-[1fr_auto] items-end gap-2">
          <label className="text-[11px] text-slate-500">
            OTP sent for {requested.abhaNumber}{requested.message ? ` (${requested.message})` : ''}
            <input className="field font-mono tracking-widest" inputMode="numeric" maxLength={6} autoComplete="one-time-code" value={otp}
              disabled={busy} autoFocus onChange={(e) => setOtp(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); verify(); } }} aria-label="OTP" />
          </label>
          <button type="button" className="btn-primary" disabled={busy} onClick={verify}>Verify</button>
        </div>
      )}
      {problem && <p role="alert" className="text-[12px] text-red-600">{problem}</p>}
    </div>
  );
}

function EnrolFlow(props: FlowProps) {
  const { patient, onLinked, onError, onDone } = props;
  const [consent, setConsent] = useState(false);
  // The Aadhaar number exists only here, until "Send OTP"; it is cleared before the request goes out.
  const [aadhaar, setAadhaar] = useState('');
  const [started, setStarted] = useState<EnrolmentStarted | null>(null);
  const [otp, setOtp] = useState('');
  const [mobile, setMobile] = useState(patient?.mobile ?? '');
  const [created, setCreated] = useState<EnrolmentCreated | null>(null);
  const [mobileOtp, setMobileOtp] = useState<{ sent: boolean; otp: string; verified: boolean }>({ sent: false, otp: '', verified: false });
  const [suggestions, setSuggestions] = useState<string[] | null>(null);
  const [address, setAddress] = useState('');
  const [addressCreated, setAddressCreated] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    const found = !consent ? 'Read the consent to the patient and tick it first' : aadhaarProblem(aadhaar);
    setProblem(found);
    if (found) return;
    const digits = aadhaarDigits(aadhaar);
    setAadhaar('');
    void run(async () => {
      setStarted(await abha.startEnrolment(digits, true));
    });
  };

  const create = () => {
    const found = otpProblem(otp) ?? (MOBILE.test(mobile.trim()) ? null : 'Give the 10-digit mobile for ABHA messages');
    setProblem(found);
    if (!found) void run(async () => {
      const result = await abha.verifyEnrolment(started!.enrolmentId, otp.trim(), mobile.trim(), patient?.id);
      setCreated(result);
      setOtp('');
      onDone(result.isNew ? `ABHA ${formatAbhaNumber(result.profile.abhaNumber)} created.` : 'This Aadhaar already had an ABHA; it is now verified.');
      if (result.linked) onLinked(result.linked);
    });
  };

  if (!started) {
    const masked = aadhaarProblem(aadhaar) === null ? maskAadhaar(aadhaar) : null;
    return (
      <div className="space-y-2">
        <label className="flex items-start gap-2 rounded bg-slate-50 p-2 text-[12px]">
          <input type="checkbox" className="mt-0.5" checked={consent} disabled={busy} onChange={(e) => setConsent(e.target.checked)} />
          <span>
            Read to the patient: <i>“I share my Aadhaar number voluntarily to create my Ayushman Bharat Health Account (ABHA).
            It is used only to authenticate me with UIDAI by OTP; the hospital does not keep it.”</i> The patient agrees.
          </span>
        </label>
        <div className="grid grid-cols-[1fr_auto] items-end gap-2">
          <label className="text-[11px] text-slate-500">Aadhaar number
            {/* Masked as typed, never autofilled or saved by the browser, never put in the URL. */}
            <input className="field font-mono" type="password" inputMode="numeric" autoComplete="off" maxLength={14}
              data-lpignore="true" data-1p-ignore="true" spellCheck={false} value={aadhaar} disabled={busy}
              onChange={(e) => setAadhaar(e.target.value.replace(/[^\d\s-]/g, ''))}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); start(); } }} aria-label="Aadhaar number" />
          </label>
          <button type="button" className="btn-primary" disabled={busy} onClick={start}>Send OTP</button>
        </div>
        {masked && <p className="text-[11px] text-slate-500">Will be sent as <span className="font-mono">{masked}</span>.</p>}
        {problem && <p role="alert" className="text-[12px] text-red-600">{problem}</p>}
      </div>
    );
  }

  if (!created) {
    return (
      <div className="space-y-2">
        <p role="status" className="text-[12px] text-slate-700">
          OTP sent to the mobile linked with Aadhaar <span className="font-mono">{started.aadhaar}</span>{started.message ? `: ${started.message}` : '.'}
        </p>
        <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
          <label className="text-[11px] text-slate-500">OTP from Aadhaar
            <input className="field font-mono tracking-widest" inputMode="numeric" maxLength={6} autoComplete="one-time-code" value={otp}
              disabled={busy} autoFocus onChange={(e) => setOtp(e.target.value)} aria-label="Aadhaar OTP" />
          </label>
          <label className="text-[11px] text-slate-500">Mobile for ABHA messages
            <input className="field font-mono" inputMode="numeric" maxLength={10} value={mobile} disabled={busy}
              onChange={(e) => setMobile(e.target.value)} aria-label="Mobile for ABHA" />
          </label>
          <button type="button" className="btn-primary" disabled={busy} onClick={create}>Create ABHA</button>
        </div>
        {problem && <p role="alert" className="text-[12px] text-red-600">{problem}</p>}
      </div>
    );
  }

  const profile = created.profile;
  return (
    <div className="space-y-2">
      <ProfileCard profile={{ ...profile, abhaAddress: addressCreated ?? profile.abhaAddress }}
        title={created.isNew ? 'New ABHA created' : 'This Aadhaar already had an ABHA (now verified)'} />
      {created.mobileVerificationRequired && !mobileOtp.verified && (
        <div className="grid grid-cols-[1fr_auto] items-end gap-2 rounded bg-amber-50 p-2">
          <p className="col-span-2 text-[12px] text-amber-900">{mobile} is not linked with Aadhaar. Verify it to make it the ABHA mobile (the ABHA exists either way).</p>
          {mobileOtp.sent ? (
            <>
              <input className="field font-mono" inputMode="numeric" maxLength={6} aria-label="Mobile OTP" value={mobileOtp.otp} disabled={busy}
                onChange={(e) => setMobileOtp({ ...mobileOtp, otp: e.target.value })} />
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => {
                const found = otpProblem(mobileOtp.otp);
                setProblem(found);
                if (!found) void run(async () => {
                  await abha.verifyMobile(created.enrolmentId, mobileOtp.otp.trim());
                  setMobileOtp({ sent: true, otp: '', verified: true });
                });
              }}>Verify mobile</button>
            </>
          ) : (
            <button type="button" className="btn-secondary col-start-2" disabled={busy} onClick={() => void run(async () => {
              await abha.mobileOtp(created.enrolmentId, mobile.trim());
              setMobileOtp({ sent: true, otp: '', verified: false });
            })}>Send OTP to {mobile}</button>
          )}
        </div>
      )}
      {!profile.abhaAddress && !addressCreated && (
        <div className="space-y-1">
          {suggestions === null ? (
            <button type="button" className="btn-ghost h-6" disabled={busy} onClick={() => void run(async () => {
              setSuggestions(await abha.addressSuggestions(created.enrolmentId));
            })}>Create an ABHA address…</button>
          ) : (
            <div className="flex flex-wrap items-end gap-1">
              {suggestions.map((s) => (
                <button key={s} type="button" className="btn-ghost h-6 font-mono" disabled={busy} onClick={() => setAddress(s)}>{s}</button>
              ))}
              <input className="field h-7 w-44 font-mono" aria-label="ABHA address" placeholder="e.g. ramesh.k1975" value={address}
                disabled={busy} onChange={(e) => setAddress(e.target.value)} />
              <button type="button" className="btn-secondary h-7" disabled={busy} onClick={() => {
                const found = abhaAddressProblem(address);
                setProblem(found);
                if (!found) void run(async () => {
                  const result = await abha.createAddress(created.enrolmentId, address.trim());
                  setAddressCreated(result.abhaAddress);
                  onDone(`ABHA address ${result.abhaAddress} created.`);
                });
              }}>Create address</button>
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Outcome {...props} verificationId={created.verificationId} profile={profile} existing={created.existingPatient} linked={created.linked} />
        <button type="button" className="btn-ghost h-7" disabled={busy}
          onClick={() => void openAbhaCard(created.enrolmentId).catch(onError)}>Print ABHA card</button>
        {created.isNew && <Badge tone="emerald">New</Badge>}
      </div>
      {problem && <p role="alert" className="text-[12px] text-red-600">{problem}</p>}
    </div>
  );
}
