import { useEffect, useState } from 'react';
import { RENEW_BEFORE_MS, iam } from './auth/iam';
import { loadSession, onSessionChange, type Session } from './auth/session';
import { DoctorDesk } from './components/DoctorDesk';
import { AdminDesk } from './components/AdminDesk';
import { FrontOffice } from './components/front/FrontOffice';
import { PharmacyDesk } from './components/pharmacy/PharmacyDesk';
import { ImagingDesk } from './components/ImagingDesk';
import { LabDesk } from './components/LabDesk';
import { LoginGate } from './components/LoginGate';
import { QueueDisplay } from './components/QueueDisplay';
import { WardDesk } from './components/ward/WardDesk';
import { BillingDesk } from './components/billing/BillingDesk';
import { EmergencyDesk } from './components/emergency/EmergencyDesk';
import { MisDesk } from './components/mis/MisDesk';
import { TeleconsultDesk } from './components/teleconsult/TeleconsultDesk';
import { OtDesk } from './components/ot/OtDesk';
import { type DeskId, desksFor } from './emr/diagnostics';

const DESK_KEY = 'syncra.desk';

function storedDesk(): DeskId | null {
  try {
    return localStorage.getItem(DESK_KEY) as DeskId | null;
  } catch {
    return null;
  }
}

/** Signs in, then opens the desk for the user's role (remembering the last one they chose). */
export function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [chosen, setChosen] = useState<DeskId | null>(storedDesk);
  useEffect(() => onSessionChange(setSession), []);
  // Renew the access token shortly before it expires, from the HttpOnly refresh cookie. If that
  // fails (session over, or a pasted development token) the token simply runs out.
  useEffect(() => {
    if (!session) return undefined;
    const timer = window.setTimeout(() => void iam.refresh().catch(() => undefined),
      Math.max(5_000, session.expiresAt - Date.now() - RENEW_BEFORE_MS));
    return () => window.clearTimeout(timer);
  }, [session]);

  if (!session) return <LoginGate />;
  // The waiting-area board is its own full-screen page, opened from the front office's OPD queue.
  if (window.location.pathname === '/queue-display') return <QueueDisplay session={session} />;
  const available = desksFor(session.roles);
  const desk = chosen && available.includes(chosen) ? chosen : available[0];
  const change = (next: DeskId) => {
    setChosen(next);
    try {
      localStorage.setItem(DESK_KEY, next);
    } catch {
      // per-browser convenience only
    }
  };
  switch (desk) {
    case 'lab':
      return <LabDesk session={session} onDeskChange={change} />;
    case 'imaging':
      return <ImagingDesk session={session} onDeskChange={change} />;
    case 'doctor':
      return <DoctorDesk session={session} onDeskChange={change} />;
    case 'ward':
      return <WardDesk session={session} onDeskChange={change} />;
    case 'front':
      return <FrontOffice session={session} onDeskChange={change} />;
    case 'billing':
      return <BillingDesk session={session} onDeskChange={change} />;
    case 'pharmacy':
      return <PharmacyDesk session={session} onDeskChange={change} />;
    case 'admin':
      return <AdminDesk session={session} onDeskChange={change} />;
    case 'emergency':
      return <EmergencyDesk session={session} onDeskChange={change} />;
    case 'ot':
      return <OtDesk session={session} onDeskChange={change} />;
    case 'mis':
      return <MisDesk session={session} onDeskChange={change} />;
    case 'teleconsult':
      return <TeleconsultDesk session={session} onDeskChange={change} />;
    default:
      return <LoginGate />;
  }
}
