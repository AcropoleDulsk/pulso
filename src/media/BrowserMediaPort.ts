import type { CallSignal } from '../domain/types';
import {
  applyRemoteMediaStateSignal,
  createInitialMediaSnapshot,
  type MediaDeviceOption,
  type MediaE2eeSessionContext,
  type MediaErrorCode,
  type MediaPort,
  type MediaPortEvent,
  type MediaStateSignalPayload,
  type MediaStateSnapshot,
  type StartCallOptions,
} from './MediaPort';
import { normalizeMediaCodec, type MediaCodec } from './mediaE2eeFrame';
import {
  deriveMediaKeyBundle,
  detectMediaE2eeCapability,
  wipeMediaKeyBundle,
  type MediaE2eeCapability,
} from './mediaE2eeKeys';
import type {
  MediaTransformAttachOptions,
  MediaWorkerInboundMessage,
  MediaWorkerOutboundMessage,
} from './mediaE2eeWorkerCore';
import {
  collectDtlsTransports,
  extractSha256Fingerprints,
  validateRemoteSdpAndFingerprints,
  verifyPeerConnectionDtlsFingerprints,
  type PeerConnectionDtlsLike,
} from './sdpDtlsPolicy';

export interface BrowserMediaPortOptions {
  workerFactory?: () => Worker;
  createScriptTransform?: (worker: Worker, options: MediaTransformAttachOptions) => unknown;
  capabilityDetector?: () => MediaE2eeCapability;
  workerAckTimeoutMs?: number;
}

const DEFAULT_WORKER_ACK_TIMEOUT_MS = 3_000;

function defaultWorkerFactory(): Worker {
  return new Worker(new URL('./mediaE2ee.worker.ts', import.meta.url), {
    type: 'module',
  });
}

function defaultCreateScriptTransform(
  worker: Worker,
  options: MediaTransformAttachOptions,
): unknown {
  const Ctor = (
    globalThis as unknown as {
      RTCRtpScriptTransform: new (w: Worker, o?: unknown) => unknown;
    }
  ).RTCRtpScriptTransform;
  return new Ctor(worker, options);
}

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

function extractCodecMapFromSdp(sdp: string): Record<number, MediaCodec> {
  const codecs: Record<number, MediaCodec> = {};
  let currentKind: 'audio' | 'video' | undefined;
  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('m=audio ')) {
      currentKind = 'audio';
      continue;
    }
    if (line.startsWith('m=video ')) {
      currentKind = 'video';
      continue;
    }
    if (line.startsWith('m=')) {
      currentKind = undefined;
      continue;
    }
    if (!currentKind || !line.startsWith('a=rtpmap:')) {
      continue;
    }
    const match = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
    if (!match) continue;
    const payloadType = Number.parseInt(match[1], 10);
    if (!Number.isInteger(payloadType) || payloadType < 0 || payloadType > 127) continue;
    const normalized = normalizeMediaCodec(match[2], currentKind);
    if (normalized !== 'unknown') {
      codecs[payloadType] = normalized;
    }
  }
  return codecs;
}

/**
 * Browser MediaPort implementation backed by navigator.mediaDevices and RTCPeerConnection.
 * Degrades gracefully when media APIs are missing or permissions are denied.
 */
export class BrowserMediaPort implements MediaPort {
  private snapshot: MediaStateSnapshot;
  private readonly listeners = new Set<(event: MediaPortEvent) => void>();
  private readonly workerFactory: () => Worker;
  private readonly createScriptTransform: (
    worker: Worker,
    options: MediaTransformAttachOptions,
  ) => unknown;
  private readonly capabilityDetector: () => MediaE2eeCapability;
  private readonly workerAckTimeoutMs: number;
  private signalSender: ((signal: CallSignal) => Promise<void>) | null = null;
  private localParticipantId: string | null = null;
  private peerConnection: RTCPeerConnection | null = null;
  private iceServers: RTCIceServer[] = [];
  private cameraStream: MediaStream | null = null;
  private screenStream: MediaStream | null = null;
  private activeCallId: string | null = null;
  private mediaE2eeContext: MediaE2eeSessionContext | null = null;
  private mediaWorker: Worker | null = null;
  private mediaKeysInstalled = false;
  private currentKeyGeneration = 0;
  private keyRotationChain: Promise<boolean> = Promise.resolve(true);
  private audioSender: RTCRtpSender | null = null;
  private videoSender: RTCRtpSender | null = null;
  private audioTransceiver: RTCRtpTransceiver | null = null;
  private videoTransceiver: RTCRtpTransceiver | null = null;
  private attachedSenders = new WeakSet<object>();
  private attachedReceivers = new WeakSet<object>();
  private pendingWorkerRequests = new Map<
    string,
    {
      resolve: () => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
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

  constructor(options: BrowserMediaPortOptions = {}) {
    this.workerFactory = options.workerFactory ?? defaultWorkerFactory;
    this.createScriptTransform = options.createScriptTransform ?? defaultCreateScriptTransform;
    this.capabilityDetector = options.capabilityDetector ?? detectMediaE2eeCapability;
    this.workerAckTimeoutMs = options.workerAckTimeoutMs ?? DEFAULT_WORKER_ACK_TIMEOUT_MS;
    this.snapshot = {
      ...createInitialMediaSnapshot(),
      mediaE2eeSupported: this.capabilityDetector().supported,
    };
  }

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

  setMediaE2eeContext(context: MediaE2eeSessionContext | null): void {
    if (!context) {
      this.mediaE2eeContext = null;
      if (this.peerConnection || this.mediaWorker || this.snapshot.phase === 'active') {
        void this.teardownCall({
          pc: this.peerConnection,
          resetRemoteFlags: true,
          swallowHangupErrors: true,
        });
      }
      return;
    }

    const previous = this.mediaE2eeContext;
    this.mediaE2eeContext = context;

    if (
      this.snapshot.phase === 'active' &&
      this.mediaWorker &&
      this.mediaKeysInstalled &&
      previous &&
      (previous.epoch !== context.epoch || previous.mediaRootKey !== context.mediaRootKey)
    ) {
      void this.rotateMediaKeys();
    }
  }

  rotateMediaKeys(): Promise<boolean> {
    const task = this.keyRotationChain.then(async () => {
      const worker = this.mediaWorker;
      const context = this.mediaE2eeContext;
      const callId = this.activeCallId;
      if (
        !worker ||
        !this.mediaKeysInstalled ||
        !context ||
        !callId ||
        this.snapshot.phase !== 'active'
      ) {
        return false;
      }

      const nextGeneration = (this.currentKeyGeneration + 1) & 0xff;
      try {
        await this.installKeysInWorker(worker, context, callId, nextGeneration);
        if (this.mediaWorker !== worker) {
          return false;
        }
        this.currentKeyGeneration = nextGeneration;
        return true;
      } catch {
        await this.abortCallForMediaE2eeError(this.peerConnection);
        return false;
      }
    });
    this.keyRotationChain = task.catch(() => false);
    return task;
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
    const capability = this.capabilityDetector();
    if (!capability.supported) {
      this.updateSnapshot({
        phase: 'idle',
        mediaE2eeSupported: false,
        mediaE2eeActive: false,
        error: 'media_e2ee_unsupported',
      });
      return false;
    }

    const cameraId = options?.cameraId ?? this.snapshot.selectedCameraId;
    const microphoneId = options?.microphoneId ?? this.snapshot.selectedMicrophoneId;

    const stream = await this.acquireStream(cameraId, microphoneId);
    if (!stream) {
      this.updateSnapshot({ phase: 'idle', mediaE2eeSupported: true });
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
      mediaE2eeSupported: true,
      mediaE2eeActive: false,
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
      const nextAudio = nextStream.getAudioTracks()[0];
      const nextVideo = nextStream.getVideoTracks()[0];
      const audioSender = this.resolveSender('audio');
      if (audioSender && nextAudio) {
        await audioSender.replaceTrack(nextAudio);
      }
      const videoSender = this.resolveSender('video');
      if (videoSender && nextVideo && !this.snapshot.screenSharing) {
        await videoSender.replaceTrack(nextVideo);
        this.requestVideoKeyFrame();
      }
    }

    stopStreamTracks(this.cameraStream);
    this.cameraStream = nextStream;
    if (this.snapshot.phase === 'previewing') {
      this.startAudioMeter(nextStream);
    } else {
      this.stopAudioMeter();
    }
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
      if (this.peerConnection !== pc || !this.mediaWorker || !this.mediaE2eeContext) {
        void this.abortCallForMediaE2eeError(pc);
        return;
      }

      const mediaKind = event.track?.kind === 'audio' ? 'audio' : 'video';
      if (event.receiver && !this.attachReceiverTransform(event.receiver, mediaKind)) {
        void this.abortCallForMediaE2eeError(pc);
        return;
      }
      if (event.transceiver) {
        if (mediaKind === 'audio' && !this.audioTransceiver) {
          this.audioTransceiver = event.transceiver;
        } else if (mediaKind === 'video' && !this.videoTransceiver) {
          this.videoTransceiver = event.transceiver;
        }
      }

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

  private sendWorkerRequest(
    worker: Worker,
    payload: { type: 'ping' } | { type: 'set_keys'; bundle: unknown },
  ): Promise<void> {
    const requestId = createCallId();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingWorkerRequests.delete(requestId);
        reject(new Error('Media E2EE worker ACK timeout'));
      }, this.workerAckTimeoutMs);
      this.pendingWorkerRequests.set(requestId, { resolve, reject, timer });
      try {
        worker.postMessage({ ...payload, requestId } as MediaWorkerInboundMessage);
      } catch (err) {
        clearTimeout(timer);
        this.pendingWorkerRequests.delete(requestId);
        reject(err instanceof Error ? err : new Error('Worker postMessage failed'));
      }
    });
  }

  private async installKeysInWorker(
    worker: Worker,
    context: MediaE2eeSessionContext,
    callId: string,
    keyGeneration: number,
  ): Promise<void> {
    const bundle = await deriveMediaKeyBundle({
      mediaRootKey: context.mediaRootKey,
      roomCode: context.roomCode,
      callId,
      localRole: context.localRole,
      keyGeneration,
    });
    try {
      await this.sendWorkerRequest(worker, { type: 'set_keys', bundle });
    } finally {
      wipeMediaKeyBundle(bundle);
    }
  }

  private async initMediaWorkerAndKeys(
    context: MediaE2eeSessionContext,
    callId: string,
  ): Promise<boolean> {
    this.destroyMediaWorker();

    let worker: Worker;
    try {
      worker = this.workerFactory();
    } catch {
      return false;
    }

    this.mediaWorker = worker;
    this.currentKeyGeneration = 0;

    worker.onmessage = (event: MessageEvent<MediaWorkerOutboundMessage>) => {
      if (this.mediaWorker !== worker) return;
      const msg = event?.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready' || msg.type === 'keys_ack') {
        const pending = this.pendingWorkerRequests.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingWorkerRequests.delete(msg.requestId);
          pending.resolve();
        }
        return;
      }
      if (msg.type === 'transform_error') {
        void this.abortCallForMediaE2eeError(this.peerConnection);
      }
    };

    worker.onerror = () => {
      if (this.mediaWorker !== worker) return;
      void this.abortCallForMediaE2eeError(this.peerConnection);
    };

    worker.onmessageerror = () => {
      if (this.mediaWorker !== worker) return;
      void this.abortCallForMediaE2eeError(this.peerConnection);
    };

    try {
      await this.sendWorkerRequest(worker, { type: 'ping' });
      if (this.mediaWorker !== worker) return false;
      await this.installKeysInWorker(worker, context, callId, 0);
      if (this.mediaWorker !== worker) return false;
      this.mediaKeysInstalled = true;
      return true;
    } catch {
      this.destroyMediaWorker();
      return false;
    }
  }

  private destroyMediaWorker(): void {
    for (const pending of this.pendingWorkerRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Media E2EE worker terminated'));
    }
    this.pendingWorkerRequests.clear();

    const worker = this.mediaWorker;
    this.mediaWorker = null;
    this.mediaKeysInstalled = false;
    this.currentKeyGeneration = 0;

    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      try {
        worker.postMessage({ type: 'destroy' } satisfies MediaWorkerInboundMessage);
      } catch {
        // Ignore postMessage failure on shutdown
      }
      try {
        worker.terminate();
      } catch {
        // Ignore terminate errors
      }
    }
  }

  private requestVideoKeyFrame(): void {
    if (!this.mediaWorker) return;
    try {
      this.mediaWorker.postMessage({ type: 'generate_key_frame' } satisfies MediaWorkerInboundMessage);
    } catch {
      // Non-fatal
    }
  }

  private syncWorkerCodecMap(pc: RTCPeerConnection, sdp?: string): void {
    if (!this.mediaWorker) return;
    const codecs: Record<number, MediaCodec> = sdp ? extractCodecMapFromSdp(sdp) : {};

    const collectFromEndpoints = (
      endpoints: Array<{
        track?: MediaStreamTrack | null;
        getParameters?: () => RTCRtpParameters;
      }>,
    ) => {
      for (const endpoint of endpoints) {
        const params = typeof endpoint.getParameters === 'function' ? endpoint.getParameters() : null;
        if (!params?.codecs) continue;
        const kind =
          endpoint.track?.kind === 'audio'
            ? 'audio'
            : endpoint.track?.kind === 'video'
              ? 'video'
              : undefined;
        for (const codec of params.codecs) {
          if (
            typeof codec.payloadType !== 'number' ||
            !Number.isInteger(codec.payloadType) ||
            codec.payloadType < 0 ||
            codec.payloadType > 127
          ) {
            continue;
          }
          const normalized = normalizeMediaCodec(codec.mimeType, kind);
          if (normalized !== 'unknown') {
            codecs[codec.payloadType] = normalized;
          }
        }
      }
    };

    try {
      collectFromEndpoints(
        (pc.getSenders?.() ?? []) as Array<{
          track?: MediaStreamTrack | null;
          getParameters?: () => RTCRtpParameters;
        }>,
      );
      collectFromEndpoints(
        (pc.getReceivers?.() ?? []) as Array<{
          track?: MediaStreamTrack | null;
          getParameters?: () => RTCRtpParameters;
        }>,
      );
    } catch {
      // Non-fatal in mock or pre-negotiated peer connections
    }

    if (Object.keys(codecs).length === 0) return;
    try {
      this.mediaWorker.postMessage({
        type: 'set_codec_map',
        codecs,
      } satisfies MediaWorkerInboundMessage);
    } catch {
      // Non-fatal
    }
  }

  private syncTrackedTransceivers(pc: RTCPeerConnection): void {
    const transceivers = pc.getTransceivers?.();
    if (!transceivers) return;
    for (const transceiver of transceivers) {
      const kind = transceiver.sender?.track?.kind ?? transceiver.receiver?.track?.kind;
      if (kind === 'audio' || transceiver.sender === this.audioSender) {
        this.audioTransceiver = transceiver;
        if (transceiver.sender && !this.audioSender) {
          this.audioSender = transceiver.sender;
        }
      } else if (kind === 'video' || transceiver.sender === this.videoSender) {
        this.videoTransceiver = transceiver;
        if (transceiver.sender && !this.videoSender) {
          this.videoSender = transceiver.sender;
        }
      }
    }
  }

  private resolveSender(kind: 'audio' | 'video'): RTCRtpSender | null {
    const pc = this.peerConnection;
    if (!pc) return null;
    const senders = pc.getSenders();
    const tracked = kind === 'audio' ? this.audioSender : this.videoSender;
    if (tracked && (senders.length === 0 || senders.includes(tracked))) {
      return tracked;
    }
    const trackedTransceiver = kind === 'audio' ? this.audioTransceiver : this.videoTransceiver;
    if (trackedTransceiver?.sender) {
      return trackedTransceiver.sender;
    }
    const transceivers = pc.getTransceivers?.();
    if (transceivers) {
      const matched = transceivers.find(
        (t) => t.sender?.track?.kind === kind || t.receiver?.track?.kind === kind,
      );
      if (matched?.sender) {
        if (kind === 'audio') {
          this.audioTransceiver = matched;
          this.audioSender = matched.sender;
        } else {
          this.videoTransceiver = matched;
          this.videoSender = matched.sender;
        }
        return matched.sender;
      }
    }
    return senders.find((s) => s.track?.kind === kind) ?? null;
  }

  private attachSenderTransform(
    pc: RTCPeerConnection,
    sender: RTCRtpSender,
    mediaKind: 'audio' | 'video',
  ): boolean {
    if (!this.mediaWorker || !this.mediaE2eeContext) return false;
    if (mediaKind === 'audio') {
      this.audioSender = sender;
    } else {
      this.videoSender = sender;
    }
    this.syncTrackedTransceivers(pc);

    if (this.attachedSenders.has(sender)) {
      return true;
    }
    try {
      const transform = this.createScriptTransform(this.mediaWorker, {
        direction: 'encrypt',
        mediaKind,
        localRole: this.mediaE2eeContext.localRole,
      });
      (sender as unknown as { transform: unknown }).transform = transform;
      this.attachedSenders.add(sender);
      return true;
    } catch {
      return false;
    }
  }

  private attachReceiverTransform(
    receiver: RTCRtpReceiver,
    mediaKind: 'audio' | 'video',
  ): boolean {
    if (!this.mediaWorker || !this.mediaE2eeContext) return false;
    if (this.attachedReceivers.has(receiver)) {
      return true;
    }
    try {
      const transform = this.createScriptTransform(this.mediaWorker, {
        direction: 'decrypt',
        mediaKind,
        localRole: this.mediaE2eeContext.localRole,
      });
      (receiver as unknown as { transform: unknown }).transform = transform;
      this.attachedReceivers.add(receiver);
      return true;
    } catch {
      return false;
    }
  }

  private ensureSenderTransformsAttached(pc: RTCPeerConnection): boolean {
    if (!this.mediaWorker || !this.mediaE2eeContext) return false;
    this.syncTrackedTransceivers(pc);
    const transceivers = pc.getTransceivers?.() ?? [];
    for (const sender of pc.getSenders()) {
      if (this.attachedSenders.has(sender)) continue;
      let kind: 'audio' | 'video' | null = null;
      if (sender === this.audioSender || sender.track?.kind === 'audio') {
        kind = 'audio';
      } else if (sender === this.videoSender || sender.track?.kind === 'video') {
        kind = 'video';
      } else {
        const matched = transceivers.find((t) => t.sender === sender);
        const rxKind = matched?.receiver?.track?.kind;
        if (rxKind === 'audio' || rxKind === 'video') {
          kind = rxKind;
        }
      }
      if (!kind || !this.attachSenderTransform(pc, sender, kind)) {
        return false;
      }
    }
    return true;
  }

  private ensureReceiverTransformsAttached(pc: RTCPeerConnection): boolean {
    if (!this.mediaWorker || !this.mediaE2eeContext) return false;
    const receivers = pc.getReceivers?.() ?? [];
    for (const receiver of receivers) {
      if (this.attachedReceivers.has(receiver)) continue;
      const kind = receiver.track?.kind === 'audio' ? 'audio' : 'video';
      if (!this.attachReceiverTransform(receiver, kind)) {
        return false;
      }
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

    this.destroyMediaWorker();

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
    this.audioSender = null;
    this.videoSender = null;
    this.audioTransceiver = null;
    this.videoTransceiver = null;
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
      mediaE2eeActive: false,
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

  private async abortCallForMediaE2eeError(pc: RTCPeerConnection | null): Promise<void> {
    await this.teardownCall({
      pc,
      error: 'media_e2ee_unsupported',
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
    if (!this.ensureSenderTransformsAttached(pc)) {
      await this.abortCallForMediaE2eeError(pc);
      return false;
    }

    const description = kind === 'offer' ? await pc.createOffer() : await pc.createAnswer();
    if (!this.ensureSenderTransformsAttached(pc)) {
      await this.abortCallForMediaE2eeError(pc);
      return false;
    }
    await pc.setLocalDescription(description);

    const effectiveSdp = pc.localDescription?.sdp ?? description.sdp ?? '';
    const extracted = extractSha256Fingerprints(effectiveSdp);
    if (!extracted.ok) {
      await this.abortCallForDtlsMismatch(pc);
      return false;
    }

    this.localDtlsFingerprints = new Set(extracted.fingerprints);
    this.attachDtlsTransportListeners(pc);
    this.syncWorkerCodecMap(pc, effectiveSdp);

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
    this.syncWorkerCodecMap(pc, description.sdp);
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
    const capability = this.capabilityDetector();
    const e2eeContext = this.mediaE2eeContext;
    if (!capability.supported || !e2eeContext) {
      this.updateSnapshot({
        phase: 'idle',
        mediaE2eeSupported: capability.supported,
        mediaE2eeActive: false,
        dtlsVerified: false,
        error: 'media_e2ee_unsupported',
      });
      return false;
    }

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

    const resolvedCallId = this.pendingOffer?.callId ?? createCallId();
    this.activeCallId = resolvedCallId;

    const workerReady = await this.initMediaWorkerAndKeys(e2eeContext, resolvedCallId);
    if (!workerReady) {
      await this.abortCallForMediaE2eeError(this.peerConnection);
      return false;
    }

    try {
      const pc = this.ensurePeerConnection();
      if (!pc) {
        await this.abortCallForMediaE2eeError(null);
        return false;
      }

      const existingTracks = new Set(pc.getSenders().map((s) => s.track));
      for (const track of this.cameraStream.getTracks()) {
        if (!existingTracks.has(track)) {
          const sender = pc.addTrack(track, this.cameraStream);
          const mediaKind = track.kind === 'audio' ? 'audio' : 'video';
          if (sender && !this.attachSenderTransform(pc, sender, mediaKind)) {
            await this.abortCallForMediaE2eeError(pc);
            return false;
          }
        }
      }

      if (!this.ensureSenderTransformsAttached(pc)) {
        await this.abortCallForMediaE2eeError(pc);
        return false;
      }

      if (this.pendingOffer) {
        const offerToApply = this.pendingOffer;
        this.pendingOffer = null;
        if (offerToApply.callId && offerToApply.callId !== resolvedCallId) {
          this.activeCallId = offerToApply.callId;
          const activeContext = this.mediaE2eeContext;
          if (!this.mediaWorker || !activeContext) {
            await this.abortCallForMediaE2eeError(pc);
            return false;
          }
          await this.installKeysInWorker(
            this.mediaWorker,
            activeContext,
            offerToApply.callId,
            this.currentKeyGeneration,
          );
        }
        this.expectedRemoteDtlsFingerprints = new Set(offerToApply.fingerprints);
        await this.applyRemoteDescription(pc, offerToApply.description);
        if (!this.ensureReceiverTransformsAttached(pc)) {
          await this.abortCallForMediaE2eeError(pc);
          return false;
        }
        const sent = await this.createAndSendLocalDescription(
          pc,
          'answer',
          options.localParticipantId,
          this.activeCallId ?? resolvedCallId,
        );
        if (!sent) return false;
      } else {
        this.expectedRemoteDtlsFingerprints.clear();
        const sent = await this.createAndSendLocalDescription(
          pc,
          'offer',
          options.localParticipantId,
          resolvedCallId,
        );
        if (!sent) return false;
      }

      this.stopAudioMeter();
      this.updateSnapshot({
        phase: 'active',
        localStream: this.cameraStream,
        audioLevel: 0,
        micEnabled,
        cameraEnabled,
        screenSharing: false,
        dtlsVerified: false,
        mediaE2eeSupported: true,
        mediaE2eeActive: true,
        error: null,
      });

      await this.sendMediaStateSignal();
      return true;
    } catch {
      await this.teardownCall({
        pc: this.peerConnection,
        error: 'connection_failed',
        resetRemoteFlags: false,
        swallowHangupErrors: true,
      });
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
        const videoSender = this.resolveSender('video');
        if (videoSender) {
          await videoSender.replaceTrack(screenTrack);
          this.requestVideoKeyFrame();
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
      const videoSender = this.resolveSender('video');
      if (videoSender && cameraTrack) {
        await videoSender.replaceTrack(cameraTrack);
        this.requestVideoKeyFrame();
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
      if (!this.mediaWorker || !this.mediaKeysInstalled || !this.mediaE2eeContext) {
        await this.abortCallForMediaE2eeError(pc);
        return;
      }
      try {
        const nextCallId = signal.callId ?? this.activeCallId ?? createCallId();
        if (nextCallId !== this.activeCallId) {
          this.activeCallId = nextCallId;
          await this.installKeysInWorker(
            this.mediaWorker,
            this.mediaE2eeContext,
            nextCallId,
            this.currentKeyGeneration,
          );
        }
        this.expectedRemoteDtlsFingerprints = new Set(validation.fingerprints);
        this.updateSnapshot({ dtlsVerified: false });
        await this.applyRemoteDescription(pc, offer);
        if (!this.ensureReceiverTransformsAttached(pc) || !this.ensureSenderTransformsAttached(pc)) {
          await this.abortCallForMediaE2eeError(pc);
          return;
        }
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
