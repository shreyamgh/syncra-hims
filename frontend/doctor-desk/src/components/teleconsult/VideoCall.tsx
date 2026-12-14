import { useCallback, useEffect, useRef, useState } from 'react';
import { type Signal, type SignalKind, teleconsult } from '../../api/teleconsult';

export type CallSide = 'DOCTOR' | 'SITE';
type CallState = 'idle' | 'starting' | 'waiting' | 'connecting' | 'connected' | 'ended' | 'failed';

interface Props {
  requestId: string;
  /** DOCTOR calls (sends the offer); SITE (with the patient) answers. */
  side: CallSide;
  iceServers: RTCIceServer[];
  /** The hospital's meeting room for this consultation, when a meeting server is configured. */
  videoLink?: string;
  /** Video runs only while the consultation is in progress. */
  active: boolean;
  onError(error: unknown): void;
}

const POLL_MS = 1000;
const STATE_TEXT: Record<CallState, string> = {
  idle: 'Not started',
  starting: 'Starting camera…',
  waiting: 'Waiting for the doctor to call…',
  connecting: 'Connecting…',
  connected: 'Connected',
  ended: 'Call ended',
  failed: 'Could not connect',
};

/**
 * Peer-to-peer video (WebRTC) between the doctor's desk and the patient's side. The offer, answer and
 * network candidates go through the Patient Service (deleted when the consultation ends); audio and video
 * flow directly between the two browsers, or through the hospital's TURN server when one is configured.
 * Nothing is recorded.
 */
export function VideoCall({ requestId, side, iceServers, videoLink, active, onError }: Props) {
  const [state, setState] = useState<CallState>('idle');
  const [micOn, setMicOn] = useState(true);
  const [cameraOn, setCameraOn] = useState(true);
  const local = useRef<HTMLVideoElement>(null);
  const remote = useRef<HTMLVideoElement>(null);
  const peer = useRef<RTCPeerConnection | null>(null);
  const media = useRef<MediaStream | null>(null);
  const lastSignal = useRef(0);
  const firstPoll = useRef(true);
  const queued = useRef<RTCIceCandidateInit[]>([]);
  const supported = typeof window !== 'undefined' && typeof window.RTCPeerConnection === 'function'
    && typeof navigator.mediaDevices?.getUserMedia === 'function';
  const secure = typeof window === 'undefined' || window.isSecureContext !== false;
  const running = state === 'waiting' || state === 'connecting' || state === 'connected';

  const send = useCallback((kind: SignalKind, payload: string) => teleconsult.signal(requestId, kind, payload), [requestId]);

  const cleanup = useCallback(() => {
    peer.current?.close();
    peer.current = null;
    media.current?.getTracks().forEach((track) => track.stop());
    media.current = null;
    queued.current = [];
    if (local.current) local.current.srcObject = null;
    if (remote.current) remote.current.srcObject = null;
  }, []);

  useEffect(() => cleanup, [cleanup]);

  const hangUp = useCallback(async (tellOtherSide: boolean) => {
    cleanup();
    setState('ended');
    if (tellOtherSide) {
      try {
        await send('bye', '{}');
      } catch {
        // the consultation may already have ended; nothing else to do
      }
    }
  }, [cleanup, send]);

  const handle = useCallback(async (signal: Signal) => {
    const pc = peer.current;
    if (!pc) return;
    if (signal.kind === 'bye') {
      await hangUp(false);
      return;
    }
    if (signal.kind === 'candidate') {
      const candidate = JSON.parse(signal.payload) as RTCIceCandidateInit;
      if (pc.remoteDescription) await pc.addIceCandidate(candidate);
      else queued.current.push(candidate);
      return;
    }
    const description = JSON.parse(signal.payload) as RTCSessionDescriptionInit;
    if (signal.kind === 'offer' && side === 'SITE') {
      await pc.setRemoteDescription(description);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await send('answer', JSON.stringify(answer));
      setState('connecting');
    } else if (signal.kind === 'answer' && side === 'DOCTOR') {
      await pc.setRemoteDescription(description);
    } else {
      return;
    }
    for (const candidate of queued.current.splice(0)) await pc.addIceCandidate(candidate);
  }, [side, send, hangUp]);

  // Signalling: the other side's messages since the last one seen, while the call runs.
  useEffect(() => {
    if (!running) return undefined;
    let stopped = false;
    const poll = async () => {
      try {
        const batch = await teleconsult.signals(requestId, lastSignal.current);
        if (stopped) return;
        let signals = batch.signals;
        if (firstPoll.current) {
          // Joining late: only what followed the other side's last hang-up belongs to this call.
          const lastBye = signals.map((s) => s.kind).lastIndexOf('bye');
          if (lastBye >= 0) {
            lastSignal.current = signals[lastBye]!.id;
            signals = signals.slice(lastBye + 1);
          }
          firstPoll.current = false;
        }
        for (const signal of signals) {
          lastSignal.current = Math.max(lastSignal.current, signal.id);
          await handle(signal);
        }
        if (batch.status !== 'IN_CALL') await hangUp(false);
      } catch (e) {
        if (!stopped) onError(e);
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [running, requestId, handle, hangUp, onError]);

  const start = async () => {
    if (!secure) {
      onError(new Error('Video needs a secure connection: open the desk over https://'));
      return;
    }
    if (!supported) {
      onError(new Error('This browser cannot make video calls'));
      return;
    }
    setState('starting');
    firstPoll.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      media.current = stream;
      if (local.current) local.current.srcObject = stream;
      const pc = new RTCPeerConnection({ iceServers });
      peer.current = pc;
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      pc.onicecandidate = (event) => {
        if (event.candidate) void send('candidate', JSON.stringify(event.candidate.toJSON())).catch(onError);
      };
      pc.ontrack = (event) => {
        if (remote.current) remote.current.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') setState('connected');
        else if (pc.connectionState === 'failed') setState('failed');
      };
      if (side === 'DOCTOR') {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await send('offer', JSON.stringify(offer));
        setState('connecting');
      } else {
        setState('waiting');
      }
    } catch (e) {
      cleanup();
      setState('failed');
      onError(e);
    }
  };

  const toggle = (kind: 'audio' | 'video') => {
    const tracks = kind === 'audio' ? media.current?.getAudioTracks() : media.current?.getVideoTracks();
    tracks?.forEach((track) => { track.enabled = !track.enabled; });
    if (kind === 'audio') setMicOn((on) => !on);
    else setCameraOn((on) => !on);
  };

  return (
    <section aria-label="Video consultation" className="rounded border border-slate-200 bg-slate-900 p-2 text-[12px] text-slate-100">
      <div className="relative aspect-video max-h-56 w-full overflow-hidden rounded bg-slate-800">
        <video ref={remote} autoPlay playsInline aria-label={side === 'DOCTOR' ? 'Patient video' : 'Doctor video'} className="h-full w-full object-cover" />
        <video ref={local} autoPlay playsInline muted aria-label="Your video"
          className="absolute bottom-1 right-1 h-16 w-24 rounded border border-slate-600 bg-slate-700 object-cover" />
        {!running && (
          <p className="absolute inset-0 flex items-center justify-center text-slate-400">{STATE_TEXT[state]}</p>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <span role="status" className="text-[11px] text-slate-300">{STATE_TEXT[state]}</span>
        {!running && state !== 'starting' && (
          <button type="button" className="btn-primary h-7" disabled={!active} onClick={() => void start()}>
            {side === 'DOCTOR' ? 'Start video call' : 'Join video call'}
          </button>
        )}
        {running && (
          <>
            <button type="button" className="btn-secondary h-7" aria-pressed={!micOn} onClick={() => toggle('audio')}>{micOn ? 'Mute' : 'Unmute'}</button>
            <button type="button" className="btn-secondary h-7" aria-pressed={!cameraOn} onClick={() => toggle('video')}>{cameraOn ? 'Camera off' : 'Camera on'}</button>
            <button type="button" className="h-7 rounded bg-red-600 px-2 font-medium text-white hover:bg-red-700" onClick={() => void hangUp(true)}>Hang up</button>
          </>
        )}
        {videoLink && (
          <a className="ml-auto text-indigo-300 underline" href={videoLink} target="_blank" rel="noopener noreferrer">
            Open the meeting link instead
          </a>
        )}
      </div>
      {!secure && <p className="mt-1 text-[11px] text-amber-300">Video and dictation need HTTPS on this computer.</p>}
    </section>
  );
}
