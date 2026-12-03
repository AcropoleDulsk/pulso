import type { CallSignal } from '../domain/types';
import {
  applyRemoteMediaStateSignal,
  createInitialMediaSnapshot,
  type MediaDeviceOption,
  type MediaErrorCode,
  type MediaPort,
  type MediaPortEvent,
  type MediaStateSignalPayload,
  type MediaStateSnapshot,
  type StartCallOptions,
} from './MediaPort';
import {
  collectDtlsTransports,
  extractSha256Fingerprints,
  validateRemoteSdpAndFingerprints,
  verifyPeerConnectionDtlsFingerprints,
  type PeerConnectionDtlsLike,
} from './sdpDtlsPolicy';

function createCallId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function mapGetUserMediaError(error: unknown): MediaErrorCode {
  if (error && typeof error === 'object' && 'name' in error) {
    const name = String((error as { name: unknown }).name);
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return 'permission_denied';
    }
  }
  return 'media_unavailable';
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

/**
 * Browser MediaPort implementation backed by navigator.mediaDevices and RTCPeerConnection.
 * Degrades gracefully when media APIs are missing or permissions are denied.
 */
export class BrowserMediaPort implements MediaPort {
  private snapshot: MediaStateSnapshot = createInitialMediaSnapshot();
  private readonly listeners = new Set<(event: MediaPortEvent) => void>();
  private signalSender: ((signal: CallSignal) => Promise<void>) | null = null;
  private localParticipantId: string | null = null;
  private peerConnection: RTCPeerConnection | null = null;
  private iceServers: RTCIceServer[] = [];
  private cameraStream: MediaStream | null = null;
  private screenStream: MediaStream | null = null;
  private activeCallId: string | null = null;
  private localDtlsFingerprints = new Set<string>();
  private expectedRemoteDtlsFingerprints = new Set<string>();
  private observedDtlsTransports = new WeakSet<object>();
  private pendingOffer: {
    description: RTCSessionDescriptionInit;
    fingerprints: string[];
    callId?: string;
  } | null = null;
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private audioContext: AudioContext | null = null;
  private audioTimer: ReturnType<typeof setInterval> | null = null;

  getSnapshot(): MediaStateSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (event: MediaPortEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: MediaPortEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private updateSnapshot(patch: Partial<MediaStateSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.emit({ type: 'state', snapshot: this.snapshot });
  }

  setSignalSender(sender: ((signal: CallSignal) => Promise<void>) | null): void {
    this.signalSender = sender;
  }

  setIceServers(iceServers: RTCIceServer[]): void {
    this.iceServers = iceServers.map((server) => ({ ...server }));
  }

  private async enumerateMediaDevices(): Promise<{
    cameras: MediaDeviceOption[];
    microphones: MediaDeviceOption[];
  }> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return { cameras: [], microphones: [] };
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cameras: MediaDeviceOption[] = [];
      const microphones: MediaDeviceOption[] = [];
      for (const device of devices) {
        if (!device.deviceId) continue;
        if (device.kind === 'videoinput') {
          cameras.push({
            deviceId: device.deviceId,
            label: device.label || `Camera ${cameras.length + 1}`,
            kind: 'videoinput',
          });
        } else if (device.kind === 'audioinput') {
          microphones.push({
            deviceId: device.deviceId,
            label: device.label || `Microphone ${microphones.length + 1}`,
            kind: 'audioinput',
          });
        }
      }
      return { cameras, microphones };
    } catch {
      return { cameras: [], microphones: [] };
    }
  }

  async refreshDevices(): Promise<void> {
    const { cameras, microphones } = await this.enumerateMediaDevices();
    this.updateSnapshot({
      cameras,
      microphones,
      selectedCameraId: this.snapshot.selectedCameraId ?? cameras[0]?.deviceId ?? null,
      selectedMicrophoneId:
        this.snapshot.selectedMicrophoneId ?? microphones[0]?.deviceId ?? null,
    });
  }

  private startAudioMeter(stream: MediaStream): void {
    this.stopAudioMeter();
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx || stream.getAudioTracks().length === 0) return;

    try {
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      this.audioContext = ctx;
      this.audioTimer = setInterval(() => {
        if (!this.snapshot.micEnabled) {
          if (this.snapshot.audioLevel !== 0) {
            this.updateSnapshot({ audioLevel: 0 });
          }
          return;
        }
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          sum += data[i];
        }
        const avg = data.length > 0 ? sum / data.length : 0;
        const normalized = Math.min(100, Math.round((avg / 128) * 100));
        this.updateSnapshot({ audioLevel: normalized });
      }, 180);
    } catch {
      // Ignore AudioContext failures in restricted environments
    }
  }

  private stopAudioMeter(): void {
    if (this.audioTimer) {
      clearInterval(this.audioTimer);
      this.audioTimer = null;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }

  private async acquireStream(
    cameraId?: string | null,
    microphoneId?: string | null,
  ): Promise<MediaStream | null> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      this.updateSnapshot({ error: 'media_unavailable' });
      return null;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: cameraId ? { deviceId: { exact: cameraId } } : true,
        audio: microphoneId ? { deviceId: { exact: microphoneId } } : true,
      });
      return stream;
    } catch (error) {
      this.updateSnapshot({ error: mapGetUserMediaError(error) });
      return null;
    }
  }

  async startPreview(options?: {
    cameraId?: string | null;
    microphoneId?: string | null;
  }): Promise<boolean> {
    const cameraId = options?.cameraId ?? this.snapshot.selectedCameraId;
    const microphoneId = options?.microphoneId ?? this.snapshot.selectedMicrophoneId;

    const stream = await this.acquireStream(cameraId, microphoneId);
    if (!stream) {
      this.updateSnapshot({ phase: 'idle' });
      return false;
    }

    stopStreamTracks(this.cameraStream);
    this.cameraStream = stream;

    const { cameras, microphones } = await this.enumerateMediaDevices();
    const activeVideoTrack = stream.getVideoTracks()[0];
    const activeAudioTrack = stream.getAudioTracks()[0];

    const resolvedCameraId =
      cameraId ??
      activeVideoTrack?.getSettings?.().deviceId ??
      cameras[0]?.deviceId ??
      null;
    const resolvedMicId =
      microphoneId ??
      activeAudioTrack?.getSettings?.().deviceId ??
      microphones[0]?.deviceId ??
      null;

    this.updateSnapshot({
      phase: 'previewing',
      localStream: stream,
      cameras,
      microphones,
      selectedCameraId: resolvedCameraId,
      selectedMicrophoneId: resolvedMicId,
      micEnabled: true,
      cameraEnabled: true,
      error: null,
    });
    this.startAudioMeter(stream);
    return true;
  }

  stopPreview(): void {
    if (this.snapshot.phase !== 'previewing') return;
    this.stopAudioMeter();
    stopStreamTracks(this.cameraStream);
    this.cameraStream = null;
    this.updateSnapshot({
      phase: 'idle',
      localStream: null,
      audioLevel: 0,
      screenSharing: false,
    });
  }

  private async replaceDeviceStream(
    cameraId: string | null,
    microphoneId: string | null,
  ): Promise<void> {
    const nextStream = await this.acquireStream(cameraId, microphoneId);
    if (!nextStream) return;

    for (const track of nextStream.getAudioTracks()) {
      track.enabled = this.snapshot.micEnabled;
    }
    for (const track of nextStream.getVideoTracks()) {
      track.enabled = this.snapshot.cameraEnabled;
    }

    if (this.peerConnection) {
      const senders = this.peerConnection.getSenders();
      const nextAudio = nextStream.getAudioTracks()[0];
      const nextVideo = nextStream.getVideoTracks()[0];
      for (const sender of senders) {
        if (sender.track?.kind === 'audio' && nextAudio) {
          await sender.replaceTrack(nextAudio);
        } else if (sender.track?.kind === 'video' && nextVideo && !this.snapshot.screenSharing) {
          await sender.replaceTrack(nextVideo);
        }
      }
    }

    stopStreamTracks(this.cameraStream);
    this.cameraStream = nextStream;
    this.startAudioMeter(nextStream);
    this.updateSnapshot({
      localStream: this.snapshot.screenSharing ? this.screenStream : nextStream,
      selectedCameraId: cameraId,
      selectedMicrophoneId: microphoneId,
    });
  }

  async selectCamera(deviceId: string): Promise<void> {
    if (this.snapshot.phase === 'idle') {
      this.updateSnapshot({ selectedCameraId: deviceId });
      return;
    }
    await this.replaceDeviceStream(deviceId, this.snapshot.selectedMicrophoneId);
  }

  async selectMicrophone(deviceId: string): Promise<void> {
    if (this.snapshot.phase === 'idle') {
      this.updateSnapshot({ selectedMicrophoneId: deviceId });
      return;
    }
    await this.replaceDeviceStream(this.snapshot.selectedCameraId, deviceId);
  }

  private ensurePeerConnection(): RTCPeerConnection | null {
    if (this.peerConnection) return this.peerConnection;
    if (typeof RTCPeerConnection === 'undefined') return null;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
    });

    pc.onicecandidate = (event) => {
      if (event.candidate && this.signalSender && this.localParticipantId) {
        void this.signalSender({
          type: 'ice',
          fromId: this.localParticipantId,
          ...(this.activeCallId ? { callId: this.activeCallId } : {}),
          payload: event.candidate.toJSON(),
        });
      }
    };

    pc.ontrack = (event) => {
      this.attachDtlsTransportListeners(pc);
      const [remoteStream] = event.streams;
      if (remoteStream) {
        this.updateSnapshot({ remoteStream, remoteInCall: true });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        this.attachDtlsTransportListeners(pc);
        if (pc.connectionState === 'connected') {
          void this.verifyActiveDtls(pc);
        }
      } else if (pc.iceConnectionState === 'failed') {
        this.updateSnapshot({ error: 'connection_failed', dtlsVerified: false });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        this.attachDtlsTransportListeners(pc);
        void this.verifyActiveDtls(pc);
      } else if (pc.connectionState === 'failed') {
        this.updateSnapshot({ error: 'connection_failed', dtlsVerified: false });
      }
    };

    this.peerConnection = pc;
    return pc;
  }

  private attachDtlsTransportListeners(pc: RTCPeerConnection): void {
    const dtlsPc = pc as unknown as PeerConnectionDtlsLike;
    for (const transport of collectDtlsTransports(dtlsPc)) {
      if (this.observedDtlsTransports.has(transport)) continue;
      this.observedDtlsTransports.add(transport);

      const handleStateChange = () => {
        if (this.peerConnection !== pc) return;
        if (transport.state === 'connected') {
          void this.verifyActiveDtls(pc);
        }
      };

      if (typeof transport.addEventListener === 'function') {
        transport.addEventListener('statechange', handleStateChange);
      } else {
        const previous = transport.onstatechange;
        transport.onstatechange = () => {
          previous?.();
          handleStateChange();
        };
      }

      if (transport.state === 'connected') {
        void this.verifyActiveDtls(pc);
      }
    }
  }

  private async verifyActiveDtls(pc: RTCPeerConnection): Promise<boolean> {
    if (this.peerConnection !== pc) return false;
    const dtlsPc = pc as unknown as PeerConnectionDtlsLike;
    const result = await verifyPeerConnectionDtlsFingerprints(
      dtlsPc,
      this.expectedRemoteDtlsFingerprints,
      this.localDtlsFingerprints,
    );
    if (this.peerConnection !== pc) return false;

    if (!result.ok) {
      await this.abortCallForDtlsMismatch(pc);
      return false;
    }

    if (result.verifiedCount > 0 && !this.snapshot.dtlsVerified) {
      this.updateSnapshot({ dtlsVerified: true });
    }
    return true;
  }

  private async teardownCall(options: {
    pc: RTCPeerConnection | null;
    error?: MediaErrorCode;
    resetRemoteFlags?: boolean;
    swallowHangupErrors?: boolean;
  }): Promise<void> {
    const wasActive = this.snapshot.phase === 'active';
    const participantId = this.localParticipantId;
    const callId = this.activeCallId;
    const targetPc = options.pc ?? this.peerConnection;

    if (targetPc) {
      try {
        targetPc.close();
      } catch {
        // Ignore close errors
      }
    }

    this.peerConnection = null;
    this.localParticipantId = null;
    this.activeCallId = null;
    this.pendingOffer = null;
    this.pendingIceCandidates = [];
    this.localDtlsFingerprints.clear();
    this.expectedRemoteDtlsFingerprints.clear();
    this.stopAudioMeter();

    stopStreamTracks(this.screenStream);
    this.screenStream = null;
    stopStreamTracks(this.cameraStream);
    this.cameraStream = null;

    this.updateSnapshot({
      phase: 'idle',
      localStream: null,
      remoteStream: null,
      screenSharing: false,
      audioLevel: 0,
      micEnabled: true,
      cameraEnabled: true,
      dtlsVerified: false,
      ...(options.resetRemoteFlags
        ? {
            remoteInCall: false,
            remoteMicMuted: false,
            remoteCameraOff: false,
            remoteScreenSharing: false,
          }
        : {}),
      ...(options.error !== undefined ? { error: options.error } : {}),
    });

    if (wasActive && this.signalSender && participantId) {
      const hangupPromise = this.signalSender({
        type: 'hangup',
        fromId: participantId,
        ...(callId ? { callId } : {}),
      });
      if (options.swallowHangupErrors) {
        await hangupPromise.catch(() => {});
      } else {
        await hangupPromise;
      }
    }
  }

  private async abortCallForDtlsMismatch(pc: RTCPeerConnection | null): Promise<void> {
    await this.teardownCall({
      pc,
      error: 'dtls_fingerprint_mismatch',
      resetRemoteFlags: true,
      swallowHangupErrors: true,
    });
  }

  private async createAndSendLocalDescription(
    pc: RTCPeerConnection,
    kind: 'offer' | 'answer',
    participantId: string,
    callId: string,
  ): Promise<boolean> {
    const description = kind === 'offer' ? await pc.createOffer() : await pc.createAnswer();
    await pc.setLocalDescription(description);

    const effectiveSdp = pc.localDescription?.sdp ?? description.sdp ?? '';
    const extracted = extractSha256Fingerprints(effectiveSdp);
    if (!extracted.ok) {
      await this.abortCallForDtlsMismatch(pc);
      return false;
    }

    this.localDtlsFingerprints = new Set(extracted.fingerprints);
    this.attachDtlsTransportListeners(pc);

    if (this.signalSender) {
      await this.signalSender({
        type: kind,
        fromId: participantId,
        callId,
        dtlsFingerprints: extracted.fingerprints,
        payload: { type: kind, sdp: effectiveSdp },
      });
    }
    return true;
  }

  private async applyRemoteDescription(
    pc: RTCPeerConnection,
    description: RTCSessionDescriptionInit,
  ): Promise<void> {
    await pc.setRemoteDescription(description);
    if (this.pendingIceCandidates.length === 0) return;
    const queued = this.pendingIceCandidates.splice(0);
    for (const candidate of queued) {
      if (this.peerConnection !== pc) break;
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale ICE candidates
      }
    }
  }

  private async sendMediaStateSignal(): Promise<void> {
    if (!this.signalSender || !this.localParticipantId) return;
    const payload: MediaStateSignalPayload = {
      inCall: this.snapshot.phase === 'active',
      micEnabled: this.snapshot.micEnabled,
      cameraEnabled: this.snapshot.cameraEnabled,
      screenSharing: this.snapshot.screenSharing,
    };
    await this.signalSender({
      type: 'media_state',
      fromId: this.localParticipantId,
      ...(this.activeCallId ? { callId: this.activeCallId } : {}),
      payload,
    });
  }

  async startCall(options: StartCallOptions): Promise<boolean> {
    this.localParticipantId = options.localParticipantId;

    if (!this.cameraStream) {
      const ok = await this.startPreview({
        cameraId: options.cameraId,
        microphoneId: options.microphoneId,
      });
      if (!ok || !this.cameraStream) {
        return false;
      }
    }

    const micEnabled = options.micEnabled ?? this.snapshot.micEnabled;
    const cameraEnabled = options.cameraEnabled ?? this.snapshot.cameraEnabled;

    for (const track of this.cameraStream.getAudioTracks()) {
      track.enabled = micEnabled;
    }
    for (const track of this.cameraStream.getVideoTracks()) {
      track.enabled = cameraEnabled;
    }

    try {
      const pc = this.ensurePeerConnection();
      if (pc) {
        const existingTracks = new Set(pc.getSenders().map((s) => s.track));
        for (const track of this.cameraStream.getTracks()) {
          if (!existingTracks.has(track)) {
            pc.addTrack(track, this.cameraStream);
          }
        }

        if (this.pendingOffer) {
          const offerToApply = this.pendingOffer;
          this.pendingOffer = null;
          this.activeCallId = offerToApply.callId ?? createCallId();
          this.expectedRemoteDtlsFingerprints = new Set(offerToApply.fingerprints);
          await this.applyRemoteDescription(pc, offerToApply.description);
          const sent = await this.createAndSendLocalDescription(
            pc,
            'answer',
            options.localParticipantId,
            this.activeCallId,
          );
          if (!sent) return false;
        } else {
          this.activeCallId = createCallId();
          this.expectedRemoteDtlsFingerprints.clear();
          const sent = await this.createAndSendLocalDescription(
            pc,
            'offer',
            options.localParticipantId,
            this.activeCallId,
          );
          if (!sent) return false;
        }
      }

      this.updateSnapshot({
        phase: 'active',
        localStream: this.cameraStream,
        micEnabled,
        cameraEnabled,
        screenSharing: false,
        dtlsVerified: false,
        error: null,
      });

      await this.sendMediaStateSignal();
      return true;
    } catch {
      this.updateSnapshot({ phase: 'idle', dtlsVerified: false, error: 'connection_failed' });
      return false;
    }
  }

  async endCall(): Promise<void> {
    await this.teardownCall({ pc: this.peerConnection });
  }

  async setMicEnabled(enabled: boolean): Promise<void> {
    if (this.cameraStream) {
      for (const track of this.cameraStream.getAudioTracks()) {
        track.enabled = enabled;
      }
    }
    this.updateSnapshot({
      micEnabled: enabled,
      audioLevel: enabled ? this.snapshot.audioLevel : 0,
    });
    if (this.snapshot.phase === 'active') {
      await this.sendMediaStateSignal();
    }
  }

  async setCameraEnabled(enabled: boolean): Promise<void> {
    if (this.cameraStream) {
      for (const track of this.cameraStream.getVideoTracks()) {
        track.enabled = enabled;
      }
    }
    this.updateSnapshot({ cameraEnabled: enabled });
    if (this.snapshot.phase === 'active') {
      await this.sendMediaStateSignal();
    }
  }

  async startScreenShare(): Promise<boolean> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
      this.updateSnapshot({ error: 'screen_share_denied' });
      return false;
    }

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });
      const screenTrack = displayStream.getVideoTracks()[0];
      if (!screenTrack) {
        stopStreamTracks(displayStream);
        this.updateSnapshot({ error: 'screen_share_denied' });
        return false;
      }

      screenTrack.onended = () => {
        void this.stopScreenShare();
      };

      if (this.peerConnection) {
        const videoSender = this.peerConnection
          .getSenders()
          .find((s) => s.track?.kind === 'video');
        if (videoSender) {
          await videoSender.replaceTrack(screenTrack);
        }
      }

      stopStreamTracks(this.screenStream);
      this.screenStream = displayStream;

      this.updateSnapshot({
        screenSharing: true,
        localStream: displayStream,
        error: null,
      });
      if (this.snapshot.phase === 'active') {
        await this.sendMediaStateSignal();
      }
      return true;
    } catch {
      this.updateSnapshot({ error: 'screen_share_denied' });
      return false;
    }
  }

  async stopScreenShare(): Promise<void> {
    if (!this.snapshot.screenSharing) return;

    stopStreamTracks(this.screenStream);
    this.screenStream = null;

    if (this.peerConnection && this.cameraStream) {
      const cameraTrack = this.cameraStream.getVideoTracks()[0];
      const videoSender = this.peerConnection
        .getSenders()
        .find((s) => s.track?.kind === 'video');
      if (videoSender && cameraTrack) {
        await videoSender.replaceTrack(cameraTrack);
      }
    }

    this.updateSnapshot({
      screenSharing: false,
      localStream: this.cameraStream,
    });
    if (this.snapshot.phase === 'active') {
      await this.sendMediaStateSignal();
    }
  }

  async handleSignal(signal: CallSignal): Promise<void> {
    const remoteStateResult = applyRemoteMediaStateSignal(this.snapshot, signal);
    if (remoteStateResult) {
      if (signal.type === 'hangup') {
        this.pendingOffer = null;
        this.pendingIceCandidates = [];
        this.expectedRemoteDtlsFingerprints.clear();
        this.updateSnapshot({ ...remoteStateResult.patch, dtlsVerified: false });
      } else {
        this.updateSnapshot(remoteStateResult.patch);
      }
      for (const event of remoteStateResult.events) {
        this.emit(event);
      }
      return;
    }

    if (signal.type === 'offer' && signal.payload) {
      const offer = signal.payload as RTCSessionDescriptionInit;
      const validation = validateRemoteSdpAndFingerprints(
        offer,
        'offer',
        signal.dtlsFingerprints,
      );
      if (!validation.ok) {
        if (this.snapshot.phase === 'active' || this.peerConnection) {
          await this.abortCallForDtlsMismatch(this.peerConnection);
        } else {
          this.pendingOffer = null;
          this.pendingIceCandidates = [];
          this.expectedRemoteDtlsFingerprints.clear();
          this.updateSnapshot({ dtlsVerified: false, error: 'dtls_fingerprint_mismatch' });
        }
        return;
      }

      if (this.snapshot.phase !== 'active') {
        this.pendingOffer = {
          description: offer,
          fingerprints: validation.fingerprints,
          callId: signal.callId,
        };
        return;
      }

      const pc = this.ensurePeerConnection();
      if (!pc || !this.localParticipantId) return;
      try {
        this.activeCallId = signal.callId ?? this.activeCallId ?? createCallId();
        this.expectedRemoteDtlsFingerprints = new Set(validation.fingerprints);
        this.updateSnapshot({ dtlsVerified: false });
        await this.applyRemoteDescription(pc, offer);
        await this.createAndSendLocalDescription(
          pc,
          'answer',
          this.localParticipantId,
          this.activeCallId,
        );
      } catch {
        this.updateSnapshot({ error: 'connection_failed', dtlsVerified: false });
      }
      return;
    }

    if (signal.type === 'answer' && signal.payload) {
      const pc = this.peerConnection;
      if (!pc) return;
      if (signal.callId && this.activeCallId && signal.callId !== this.activeCallId) {
        return;
      }

      const answer = signal.payload as RTCSessionDescriptionInit;
      const validation = validateRemoteSdpAndFingerprints(
        answer,
        'answer',
        signal.dtlsFingerprints,
      );
      if (!validation.ok) {
        await this.abortCallForDtlsMismatch(pc);
        return;
      }

      try {
        this.expectedRemoteDtlsFingerprints = new Set(validation.fingerprints);
        await this.applyRemoteDescription(pc, answer);
        this.attachDtlsTransportListeners(pc);
        if (pc.connectionState === 'connected') {
          await this.verifyActiveDtls(pc);
        }
      } catch {
        this.updateSnapshot({ error: 'connection_failed', dtlsVerified: false });
      }
      return;
    }

    if (
      signal.type === 'ice' &&
      signal.payload &&
      typeof signal.payload === 'object' &&
      !Array.isArray(signal.payload)
    ) {
      if (signal.callId && this.activeCallId && signal.callId !== this.activeCallId) {
        return;
      }
      const candidate = signal.payload as RTCIceCandidateInit;
      const pc = this.peerConnection;
      if (!pc || !pc.remoteDescription) {
        this.pendingIceCandidates.push(candidate);
        return;
      }
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale ICE candidates
      }
    }
  }

  clearError(): void {
    this.updateSnapshot({ error: null });
  }

  dispose(): void {
    void this.endCall();
    this.signalSender = null;
    this.listeners.clear();
  }
}
