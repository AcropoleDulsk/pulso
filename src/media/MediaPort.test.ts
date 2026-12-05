import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallSignal } from '../domain/types';
import { BrowserMediaPort } from './BrowserMediaPort';
import type { MediaE2eeSessionContext } from './MediaPort';
import {
  createMediaE2eeWorkerController,
  type MediaWorkerInboundMessage,
  type MediaWorkerOutboundMessage,
} from './mediaE2eeWorkerCore';
import { formatCertificateSha256Fingerprint } from './sdpDtlsPolicy';

const LOCAL_FP =
  'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const REMOTE_FP =
  '11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00';
const ATTACKER_FP =
  'FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00';

function makeValidSdp(label: string, fp: string): string {
  return [
    'v=0',
    `o=- 1 2 IN IP4 127.0.0.1`,
    `s=${label}`,
    't=0 0',
    `a=fingerprint:sha-256 ${fp}`,
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 102',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:102 H264/90000',
  ].join('\r\n');
}

function setupFakeUserMedia() {
  const fakeTrack = {
    kind: 'video',
    enabled: true,
    stop: vi.fn(),
    getSettings: () => ({ deviceId: 'cam-1' }),
  };
  const fakeAudioTrack = {
    kind: 'audio',
    enabled: true,
    stop: vi.fn(),
    getSettings: () => ({ deviceId: 'mic-1' }),
  };
  const fakeStream = {
    getTracks: () => [fakeAudioTrack, fakeTrack],
    getAudioTracks: () => [fakeAudioTrack],
    getVideoTracks: () => [fakeTrack],
  } as unknown as MediaStream;

  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getUserMedia: vi.fn().mockResolvedValue(fakeStream),
      enumerateDevices: vi.fn().mockResolvedValue([
        { kind: 'videoinput', deviceId: 'cam-1', label: 'Cam 1' },
        { kind: 'audioinput', deviceId: 'mic-1', label: 'Mic 1' },
      ]),
    },
    configurable: true,
  });

  return { fakeTrack, fakeAudioTrack, fakeStream };
}

function cloneWorkerInboundMessage(msg: MediaWorkerInboundMessage): MediaWorkerInboundMessage {
  if (msg.type !== 'set_keys') return msg;
  return {
    ...msg,
    bundle: {
      ...msg.bundle,
      outboundAudio: { ...msg.bundle.outboundAudio, salt: new Uint8Array(msg.bundle.outboundAudio.salt) },
      outboundVideo: { ...msg.bundle.outboundVideo, salt: new Uint8Array(msg.bundle.outboundVideo.salt) },
      inboundAudio: { ...msg.bundle.inboundAudio, salt: new Uint8Array(msg.bundle.inboundAudio.salt) },
      inboundVideo: { ...msg.bundle.inboundVideo, salt: new Uint8Array(msg.bundle.inboundVideo.salt) },
    },
  };
}

async function createTestMediaE2eeContext(epoch = 0): Promise<MediaE2eeSessionContext> {
  const raw = new Uint8Array(48).fill(0x42 + epoch);
  const mediaRootKey = await crypto.subtle.importKey('raw', raw, 'HKDF', false, [
    'deriveKey',
    'deriveBits',
  ]);
  return {
    roomCode: 'X9K2-P7M4',
    localRole: 'host',
    epoch,
    mediaRootKey,
  };
}

function setupMediaE2eeEnvironment(options?: { failPingAck?: boolean }) {
  const createdWorkers: Array<{
    posted: MediaWorkerInboundMessage[];
    terminate: ReturnType<typeof vi.fn>;
  }> = [];
  const createdTransforms: Array<{ worker: unknown; options: unknown }> = [];

  class FakeWorker {
    onmessage: ((ev: MessageEvent<MediaWorkerOutboundMessage>) => void) | null = null;
    onerror: ((ev: ErrorEvent) => void) | null = null;
    onmessageerror: ((ev: MessageEvent) => void) | null = null;
    readonly posted: MediaWorkerInboundMessage[] = [];
    readonly terminate = vi.fn();
    private readonly controller = createMediaE2eeWorkerController({
      postMessage: (msg) => {
        queueMicrotask(() => {
          this.onmessage?.({ data: msg } as MessageEvent<MediaWorkerOutboundMessage>);
        });
      },
    });

    constructor() {
      createdWorkers.push(this);
    }

    postMessage(msg: MediaWorkerInboundMessage): void {
      this.posted.push(msg);
      if (options?.failPingAck && msg.type === 'ping') {
        return;
      }
      void this.controller.handleMessage(cloneWorkerInboundMessage(msg));
    }
  }

  class FakeRTCRtpScriptTransform {
    readonly worker: unknown;
    readonly options: unknown;
    constructor(worker: unknown, transformOptions: unknown) {
      this.worker = worker;
      this.options = transformOptions;
      createdTransforms.push({ worker, options: transformOptions });
    }
  }

  class FakeRTCRtpSender {}
  Object.defineProperty(FakeRTCRtpSender.prototype, 'transform', {
    value: null,
    writable: true,
    configurable: true,
  });

  class FakeRTCRtpReceiver {}
  Object.defineProperty(FakeRTCRtpReceiver.prototype, 'transform', {
    value: null,
    writable: true,
    configurable: true,
  });

  Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true });
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  (globalThis as Record<string, unknown>).RTCRtpScriptTransform = FakeRTCRtpScriptTransform;
  globalThis.RTCRtpSender = FakeRTCRtpSender as unknown as typeof RTCRtpSender;
  globalThis.RTCRtpReceiver = FakeRTCRtpReceiver as unknown as typeof RTCRtpReceiver;

  return {
    createdWorkers,
    createdTransforms,
    workerFactory: () => new FakeWorker() as unknown as Worker,
  };
}

describe('BrowserMediaPort graceful degradation & DTLS/SDP security', () => {
  const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const originalRTCPeerConnection = globalThis.RTCPeerConnection;
  const originalIsSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  const originalWorker = globalThis.Worker;
  const originalScriptTransform = (globalThis as Record<string, unknown>).RTCRtpScriptTransform;
  const originalSender = globalThis.RTCRtpSender;
  const originalReceiver = globalThis.RTCRtpReceiver;

  afterEach(() => {
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    } else {
      Reflect.deleteProperty(navigator, 'mediaDevices');
    }
    globalThis.RTCPeerConnection = originalRTCPeerConnection;
    if (originalIsSecureContext) {
      Object.defineProperty(globalThis, 'isSecureContext', originalIsSecureContext);
    } else {
      Reflect.deleteProperty(globalThis, 'isSecureContext');
    }
    globalThis.Worker = originalWorker;
    if (originalScriptTransform === undefined) {
      Reflect.deleteProperty(globalThis, 'RTCRtpScriptTransform');
    } else {
      (globalThis as Record<string, unknown>).RTCRtpScriptTransform = originalScriptTransform;
    }
    globalThis.RTCRtpSender = originalSender;
    globalThis.RTCRtpReceiver = originalReceiver;
    vi.restoreAllMocks();
  });

  it('reports media_unavailable when navigator.mediaDevices is missing', async () => {
    const env = setupMediaE2eeEnvironment();
    globalThis.RTCPeerConnection = function FakePc() {} as unknown as typeof RTCPeerConnection;
    Object.defineProperty(navigator, 'mediaDevices', {
      value: undefined,
      configurable: true,
    });

    const port = new BrowserMediaPort({ workerFactory: env.workerFactory });
    const ok = await port.startPreview();
    expect(ok).toBe(false);
    expect(port.getSnapshot().error).toBe('media_unavailable');
    port.dispose();
  });

  it('maps NotAllowedError to permission_denied and NotFoundError to media_unavailable', async () => {
    const env = setupMediaE2eeEnvironment();
    globalThis.RTCPeerConnection = function FakePc() {} as unknown as typeof RTCPeerConnection;
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Denied'), { name: 'NotAllowedError' }))
      .mockRejectedValueOnce(Object.assign(new Error('No camera'), { name: 'NotFoundError' }));

    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia,
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
      configurable: true,
    });

    const port = new BrowserMediaPort({ workerFactory: env.workerFactory });

    expect(await port.startPreview()).toBe(false);
    expect(port.getSnapshot().error).toBe('permission_denied');

    expect(await port.startPreview()).toBe(false);
    expect(port.getSnapshot().error).toBe('media_unavailable');

    expect(await port.startScreenShare()).toBe(false);
    expect(port.getSnapshot().error).toBe('screen_share_denied');

    port.dispose();
  });

  it('creates RTCPeerConnection with empty iceServers (zero external STUN requests), enumerates devices, and attaches callId + sha-256 dtlsFingerprints to outbound offers', async () => {
    const env = setupMediaE2eeEnvironment();
    setupFakeUserMedia();

    const rtcConfigs: RTCConfiguration[] = [];
    class FakeRTCPeerConnection {
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      connectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      private readonly senders: Array<{ track: MediaStreamTrack; transform: unknown }> = [];
      constructor(config: RTCConfiguration) {
        rtcConfigs.push(config);
      }
      getSenders() {
        return this.senders;
      }
      getReceivers() {
        return [];
      }
      addTrack(track: MediaStreamTrack) {
        const sender = { track, transform: null };
        this.senders.push(sender);
        return sender;
      }
      createOffer() {
        return Promise.resolve({
          type: 'offer',
          sdp: makeValidSdp('offer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc;
        return Promise.resolve();
      }
      close() {}
    }
    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;

    const sentSignals: CallSignal[] = [];
    const port = new BrowserMediaPort({ workerFactory: env.workerFactory });
    port.setMediaE2eeContext(await createTestMediaE2eeContext());
    port.setSignalSender(async (s) => {
      sentSignals.push(s);
    });
    await port.refreshDevices();
    expect(port.getSnapshot().cameras).toEqual([
      { deviceId: 'cam-1', label: 'Cam 1', kind: 'videoinput' },
    ]);
    expect(port.getSnapshot().microphones).toEqual([
      { deviceId: 'mic-1', label: 'Mic 1', kind: 'audioinput' },
    ]);

    const started = await port.startCall({ localParticipantId: 'host-1' });
    expect(started).toBe(true);
    expect(rtcConfigs).toHaveLength(1);
    expect(rtcConfigs[0].iceServers).toEqual([]);
    expect((rtcConfigs[0] as Record<string, unknown>).encodedInsertableStreams).toBeUndefined();
    expect(port.getSnapshot().mediaE2eeActive).toBe(true);

    const offerSig = sentSignals.find((s) => s.type === 'offer');
    expect(offerSig).toBeDefined();
    expect(offerSig?.callId).toBeTruthy();
    expect(offerSig?.dtlsFingerprints).toEqual([LOCAL_FP]);

    await port.endCall();
    port.dispose();
  });

  it('passes configured iceServers to RTCPeerConnection, buffers and flushes early ICE candidates, and reports connection_failed on ICE failure', async () => {
    const env = setupMediaE2eeEnvironment();
    setupFakeUserMedia();

    const createdPcs: Array<{
      config: RTCConfiguration;
      addedCandidates: RTCIceCandidateInit[];
      remoteDescription: RTCSessionDescriptionInit | null;
      iceConnectionState: RTCIceConnectionState;
      connectionState: RTCPeerConnectionState;
      oniceconnectionstatechange: (() => void) | null;
      onconnectionstatechange: (() => void) | null;
    }> = [];

    class FakeRTCPeerConnection {
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      iceConnectionState: RTCIceConnectionState = 'new';
      connectionState: RTCPeerConnectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      readonly addedCandidates: RTCIceCandidateInit[] = [];
      readonly config: RTCConfiguration;
      private readonly senders: Array<{ track: MediaStreamTrack; transform: unknown }> = [];

      constructor(config: RTCConfiguration) {
        this.config = config;
        createdPcs.push(this);
      }
      getSenders() {
        return this.senders;
      }
      getReceivers() {
        return [];
      }
      addTrack(track: MediaStreamTrack) {
        const sender = { track, transform: null };
        this.senders.push(sender);
        return sender;
      }
      createOffer() {
        return Promise.resolve({
          type: 'offer',
          sdp: makeValidSdp('offer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      createAnswer() {
        return Promise.resolve({
          type: 'answer',
          sdp: makeValidSdp('answer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc;
        return Promise.resolve();
      }
      setRemoteDescription(desc: RTCSessionDescriptionInit) {
        this.remoteDescription = desc;
        return Promise.resolve();
      }
      addIceCandidate(cand: RTCIceCandidateInit) {
        if (!this.remoteDescription) {
          return Promise.reject(new Error('remoteDescription not set'));
        }
        this.addedCandidates.push(cand);
        return Promise.resolve();
      }
      close() {}
    }
    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;

    const sentSignals: CallSignal[] = [];
    const port = new BrowserMediaPort({ workerFactory: env.workerFactory });
    port.setMediaE2eeContext(await createTestMediaE2eeContext());
    port.setSignalSender(async (s) => {
      sentSignals.push(s);
    });
    const configuredIce: RTCIceServer[] = [
      { urls: ['stun:stun.l.google.com:19302'] },
      { urls: ['turn:turn.example.org:3478'], username: 'u', credential: 'p' },
    ];
    port.setIceServers(configuredIce);

    // Early ICE candidate arrives before peer connection or remoteDescription exists
    await port.handleSignal({
      type: 'ice',
      fromId: 'peer-1',
      payload: { candidate: 'candidate:early-1', sdpMid: '0' },
    });

    await port.startCall({ localParticipantId: 'host-1' });
    expect(createdPcs).toHaveLength(1);
    expect(createdPcs[0].config.iceServers).toEqual(configuredIce);

    const activeCallId = sentSignals.find((s) => s.type === 'offer')?.callId;
    expect(activeCallId).toBeTruthy();

    // Another candidate arrives while remoteDescription is still null
    await port.handleSignal({
      type: 'ice',
      fromId: 'peer-1',
      callId: activeCallId,
      payload: { candidate: 'candidate:early-2', sdpMid: '0' },
    });
    expect(createdPcs[0].addedCandidates).toEqual([]);

    // Answer with valid sha-256 SDP + matching dtlsFingerprints sets remoteDescription and flushes candidates
    await port.handleSignal({
      type: 'answer',
      fromId: 'peer-1',
      callId: activeCallId,
      dtlsFingerprints: [REMOTE_FP],
      payload: { type: 'answer', sdp: makeValidSdp('answer-1', REMOTE_FP) },
    });
    expect(createdPcs[0].addedCandidates).toEqual([
      { candidate: 'candidate:early-1', sdpMid: '0' },
      { candidate: 'candidate:early-2', sdpMid: '0' },
    ]);

    // Subsequent ICE failure sets connection_failed error
    createdPcs[0].iceConnectionState = 'failed';
    createdPcs[0].oniceconnectionstatechange?.();
    expect(port.getSnapshot().error).toBe('connection_failed');

    // Hangup/endCall clears buffered candidates so stale ones do not leak to next call
    await port.handleSignal({
      type: 'ice',
      fromId: 'peer-1',
      callId: activeCallId,
      payload: { candidate: 'candidate:stale', sdpMid: '0' },
    });
    await port.endCall();
    sentSignals.length = 0;

    await port.startCall({ localParticipantId: 'host-1' });
    const nextCallId = sentSignals.find((s) => s.type === 'offer')?.callId;
    await port.handleSignal({
      type: 'answer',
      fromId: 'peer-1',
      callId: nextCallId,
      dtlsFingerprints: [REMOTE_FP],
      payload: { type: 'answer', sdp: makeValidSdp('answer-2', REMOTE_FP) },
    });
    expect(createdPcs[1].addedCandidates).toEqual([]);

    port.dispose();
  });

  it('rejects remote SDP with SDES, weak hashes, or dtlsFingerprints mismatch before setRemoteDescription and aborts fail-closed', async () => {
    const env = setupMediaE2eeEnvironment();
    const { fakeAudioTrack, fakeTrack } = setupFakeUserMedia();

    const setRemoteDescription = vi.fn().mockResolvedValue(undefined);
    const closeMock = vi.fn();

    class FakeRTCPeerConnection {
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      connectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      private readonly senders: Array<{ track: MediaStreamTrack; transform: unknown }> = [];
      getSenders() {
        return this.senders;
      }
      getReceivers() {
        return [];
      }
      addTrack(track: MediaStreamTrack) {
        const sender = { track, transform: null };
        this.senders.push(sender);
        return sender;
      }
      createOffer() {
        return Promise.resolve({
          type: 'offer',
          sdp: makeValidSdp('offer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc;
        return Promise.resolve();
      }
      setRemoteDescription = setRemoteDescription;
      close = closeMock;
    }
    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;

    const sentSignals: CallSignal[] = [];
    const port = new BrowserMediaPort({ workerFactory: env.workerFactory });
    port.setMediaE2eeContext(await createTestMediaE2eeContext());
    port.setSignalSender(async (s) => {
      sentSignals.push(s);
    });

    // Case 1: Pre-call pending offer with SDES (a=crypto:) is rejected before startCall
    await port.handleSignal({
      type: 'offer',
      fromId: 'peer-1',
      callId: 'call-sdes',
      dtlsFingerprints: [REMOTE_FP],
      payload: {
        type: 'offer',
        sdp: `${makeValidSdp('sdes', REMOTE_FP)}\r\na=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:abc\r\n`,
      },
    });
    expect(port.getSnapshot().error).toBe('dtls_fingerprint_mismatch');
    expect(setRemoteDescription).not.toHaveBeenCalled();

    // Case 2: Active call receives answer with tampered SDP fingerprint (doesn't match authenticated dtlsFingerprints)
    await port.startCall({ localParticipantId: 'host-1' });
    const callId = sentSignals.find((s) => s.type === 'offer')?.callId;
    sentSignals.length = 0;

    await port.handleSignal({
      type: 'answer',
      fromId: 'peer-1',
      callId,
      dtlsFingerprints: [REMOTE_FP],
      payload: {
        type: 'answer',
        sdp: makeValidSdp('tampered', ATTACKER_FP),
      },
    });

    expect(setRemoteDescription).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(fakeTrack.stop).toHaveBeenCalled();
    expect(fakeAudioTrack.stop).toHaveBeenCalled();
    expect(port.getSnapshot().phase).toBe('idle');
    expect(port.getSnapshot().dtlsVerified).toBe(false);
    expect(port.getSnapshot().error).toBe('dtls_fingerprint_mismatch');
    expect(sentSignals.some((s) => s.type === 'hangup')).toBe(true);

    port.dispose();
  });

  it('verifies post-handshake DTLS certificates via getRemoteCertificates() + getStats() and closes fail-closed on mismatch or weak algorithm', async () => {
    const env = setupMediaE2eeEnvironment();
    setupFakeUserMedia();

    const validRemoteDer = new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50]);
    const validRemoteFp = await formatCertificateSha256Fingerprint(validRemoteDer);
    const rogueDer = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);

    interface ControllableTransport {
      state: RTCDtlsTransportState;
      onstatechange: (() => void) | null;
      getRemoteCertificates: () => ArrayBuffer[];
    }

    let currentMode: 'valid' | 'cert_mismatch' | 'stats_weak' = 'valid';
    let transportObj: ControllableTransport;
    let closeMock = vi.fn();

    class FakeRTCPeerConnection {
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      iceConnectionState: RTCIceConnectionState = 'new';
      connectionState: RTCPeerConnectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      private readonly senders: Array<{
        track: MediaStreamTrack;
        transport: ControllableTransport;
        transform: unknown;
      }> = [];

      constructor() {
        transportObj = {
          state: 'connecting',
          onstatechange: null,
          getRemoteCertificates: () => [
            currentMode === 'cert_mismatch' ? rogueDer.buffer : validRemoteDer.buffer,
          ],
        };
      }
      getSenders() {
        return this.senders;
      }
      getReceivers() {
        return [];
      }
      addTrack(track: MediaStreamTrack) {
        const sender = { track, transport: transportObj, transform: null };
        this.senders.push(sender);
        return sender;
      }
      createOffer() {
        return Promise.resolve({
          type: 'offer',
          sdp: makeValidSdp('offer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc;
        return Promise.resolve();
      }
      setRemoteDescription(desc: RTCSessionDescriptionInit) {
        this.remoteDescription = desc;
        return Promise.resolve();
      }
      getStats() {
        return Promise.resolve(
          new Map<string, Record<string, unknown>>([
            ['T1', { type: 'transport', remoteCertificateId: 'RC1', localCertificateId: 'LC1' }],
            [
              'RC1',
              {
                type: 'certificate',
                fingerprintAlgorithm: currentMode === 'stats_weak' ? 'sha-1' : 'sha-256',
                fingerprint: validRemoteFp,
              },
            ],
            ['LC1', { type: 'certificate', fingerprintAlgorithm: 'sha-256', fingerprint: LOCAL_FP }],
          ]) as unknown as RTCStatsReport,
        );
      }
      close = closeMock;
    }
    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;

    const sentSignals: CallSignal[] = [];
    const port = new BrowserMediaPort({ workerFactory: env.workerFactory });
    port.setMediaE2eeContext(await createTestMediaE2eeContext());
    port.setSignalSender(async (s) => {
      sentSignals.push(s);
    });

    // 1. Happy path: DTLS connects with matching certificate & sha-256 stats -> dtlsVerified = true
    currentMode = 'valid';
    await port.startCall({ localParticipantId: 'host-1' });
    const callId1 = sentSignals.find((s) => s.type === 'offer')?.callId;
    await port.handleSignal({
      type: 'answer',
      fromId: 'peer-1',
      callId: callId1,
      dtlsFingerprints: [validRemoteFp],
      payload: { type: 'answer', sdp: makeValidSdp('answer-valid', validRemoteFp) },
    });

    transportObj!.state = 'connected';
    transportObj!.onstatechange?.();
    await vi.waitFor(() => {
      expect(port.getSnapshot().dtlsVerified).toBe(true);
    });
    expect(port.getSnapshot().phase).toBe('active');
    expect(port.getSnapshot().error).toBeNull();
    await port.endCall();

    // 2. Runtime getRemoteCertificates() mismatch -> immediate pc.close() + dtls_fingerprint_mismatch
    closeMock = vi.fn();
    sentSignals.length = 0;
    currentMode = 'cert_mismatch';
    await port.startCall({ localParticipantId: 'host-1' });
    const callId2 = sentSignals.find((s) => s.type === 'offer')?.callId;
    await port.handleSignal({
      type: 'answer',
      fromId: 'peer-1',
      callId: callId2,
      dtlsFingerprints: [validRemoteFp],
      payload: { type: 'answer', sdp: makeValidSdp('answer-2', validRemoteFp) },
    });

    transportObj!.state = 'connected';
    transportObj!.onstatechange?.();
    await vi.waitFor(() => {
      expect(port.getSnapshot().error).toBe('dtls_fingerprint_mismatch');
    });
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(port.getSnapshot().phase).toBe('idle');
    expect(port.getSnapshot().dtlsVerified).toBe(false);
    expect(sentSignals.some((s) => s.type === 'hangup')).toBe(true);

    // 3. Runtime getStats() weak fingerprintAlgorithm ('sha-1') -> immediate pc.close() + dtls_fingerprint_mismatch
    closeMock = vi.fn();
    sentSignals.length = 0;
    currentMode = 'stats_weak';
    await port.startCall({ localParticipantId: 'host-1' });
    const callId3 = sentSignals.find((s) => s.type === 'offer')?.callId;
    await port.handleSignal({
      type: 'answer',
      fromId: 'peer-1',
      callId: callId3,
      dtlsFingerprints: [validRemoteFp],
      payload: { type: 'answer', sdp: makeValidSdp('answer-3', validRemoteFp) },
    });

    transportObj!.state = 'connected';
    transportObj!.onstatechange?.();
    await vi.waitFor(() => {
      expect(port.getSnapshot().error).toBe('dtls_fingerprint_mismatch');
    });
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(port.getSnapshot().phase).toBe('idle');
    expect(port.getSnapshot().dtlsVerified).toBe(false);

    port.dispose();
  });

  it('fails closed when connectionState reaches connected without any verifiable remote certificate', async () => {
    const env = setupMediaE2eeEnvironment();
    setupFakeUserMedia();
    const closeMock = vi.fn();

    class EmptyStatsPeerConnection {
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      connectionState: RTCPeerConnectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      private readonly senders: Array<{ track: MediaStreamTrack; transform: unknown }> = [];
      getSenders() {
        return this.senders;
      }
      getReceivers() {
        return [];
      }
      addTrack(track: MediaStreamTrack) {
        const sender = { track, transform: null };
        this.senders.push(sender);
        return sender;
      }
      createOffer() {
        return Promise.resolve({
          type: 'offer',
          sdp: makeValidSdp('offer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc;
        return Promise.resolve();
      }
      setRemoteDescription(desc: RTCSessionDescriptionInit) {
        this.remoteDescription = desc;
        return Promise.resolve();
      }
      getStats() {
        return Promise.resolve(new Map() as unknown as RTCStatsReport);
      }
      close = closeMock;
    }

    const created: EmptyStatsPeerConnection[] = [];
    globalThis.RTCPeerConnection = class extends EmptyStatsPeerConnection {
      constructor() {
        super();
        created.push(this);
      }
    } as unknown as typeof RTCPeerConnection;

    const sentSignals: CallSignal[] = [];
    const port = new BrowserMediaPort({ workerFactory: env.workerFactory });
    port.setMediaE2eeContext(await createTestMediaE2eeContext());
    port.setSignalSender(async (s) => {
      sentSignals.push(s);
    });

    await port.startCall({ localParticipantId: 'host-1' });
    const callId = sentSignals.find((s) => s.type === 'offer')?.callId;
    await port.handleSignal({
      type: 'answer',
      fromId: 'peer-1',
      callId,
      dtlsFingerprints: [REMOTE_FP],
      payload: { type: 'answer', sdp: makeValidSdp('answer-empty', REMOTE_FP) },
    });

    created[0].connectionState = 'connected';
    created[0].onconnectionstatechange?.();
    await vi.waitFor(() => {
      expect(port.getSnapshot().error).toBe('dtls_fingerprint_mismatch');
    });
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(port.getSnapshot().phase).toBe('idle');
    expect(port.getSnapshot().dtlsVerified).toBe(false);

    port.dispose();
  });

  it('fails closed with media_e2ee_unsupported when RTCRtpScriptTransform, Worker ACK, or mediaE2eeContext is missing (without creating RTCPeerConnection)', async () => {
    setupFakeUserMedia();
    const pcConstructorSpy = vi.fn();
    globalThis.RTCPeerConnection = class SpyPc {
      constructor() {
        pcConstructorSpy();
      }
    } as unknown as typeof RTCPeerConnection;

    // 1. Missing RTCRtpScriptTransform
    setupMediaE2eeEnvironment();
    Reflect.deleteProperty(globalThis, 'RTCRtpScriptTransform');
    const unsupportedPort = new BrowserMediaPort();
    unsupportedPort.setMediaE2eeContext(await createTestMediaE2eeContext());
    expect(unsupportedPort.getSnapshot().mediaE2eeSupported).toBe(false);
    expect(await unsupportedPort.startPreview()).toBe(false);
    expect(unsupportedPort.getSnapshot().error).toBe('media_e2ee_unsupported');
    expect(await unsupportedPort.startCall({ localParticipantId: 'host-1' })).toBe(false);
    expect(unsupportedPort.getSnapshot().error).toBe('media_e2ee_unsupported');
    expect(pcConstructorSpy).not.toHaveBeenCalled();

    // 2. Missing mediaE2eeContext (e.g. pre-SAS)
    const envOk = setupMediaE2eeEnvironment();
    const noCtxPort = new BrowserMediaPort({ workerFactory: envOk.workerFactory });
    expect(await noCtxPort.startCall({ localParticipantId: 'host-1' })).toBe(false);
    expect(noCtxPort.getSnapshot().error).toBe('media_e2ee_unsupported');
    expect(pcConstructorSpy).not.toHaveBeenCalled();

    // 3. Worker fails to ACK ping within timeout
    const envTimeout = setupMediaE2eeEnvironment({ failPingAck: true });
    const timeoutPort = new BrowserMediaPort({
      workerFactory: envTimeout.workerFactory,
      workerAckTimeoutMs: 40,
    });
    timeoutPort.setMediaE2eeContext(await createTestMediaE2eeContext());
    expect(await timeoutPort.startCall({ localParticipantId: 'host-1' })).toBe(false);
    expect(timeoutPort.getSnapshot().error).toBe('media_e2ee_unsupported');
    expect(pcConstructorSpy).not.toHaveBeenCalled();
    expect(envTimeout.createdWorkers[0].terminate).toHaveBeenCalledTimes(1);

    unsupportedPort.dispose();
    noCtxPort.dispose();
    timeoutPort.dispose();
  });

  it('attaches sender.transform before setLocalDescription, receiver.transform synchronously in ontrack, preserves transforms across replaceTrack() + generateKeyFrame(), rotates keys on epoch change, and terminates Worker on endCall', async () => {
    const env = setupMediaE2eeEnvironment();
    setupFakeUserMedia();

    const eventsOrder: string[] = [];
    const replacedVideoTracks: unknown[] = [];
    const replacedAudioTracks: unknown[] = [];
    const closeMock = vi.fn();

    interface TrackedSender {
      track: MediaStreamTrack | null;
      transform: unknown;
      replaceTrack: (next: MediaStreamTrack | null) => Promise<void>;
    }
    interface TrackedReceiver {
      track: MediaStreamTrack;
      transform: unknown;
    }

    let activePc: {
      senders: TrackedSender[];
      receivers: TrackedReceiver[];
      transceivers: Array<{ sender: TrackedSender; receiver: TrackedReceiver }>;
      ontrack: ((ev: RTCTrackEvent) => void) | null;
    } | null = null;

    class FullLifecyclePeerConnection {
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      connectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      readonly senders: TrackedSender[] = [];
      readonly receivers: TrackedReceiver[] = [];
      readonly transceivers: Array<{ sender: TrackedSender; receiver: TrackedReceiver }> = [];

      constructor() {
        activePc = this;
      }

      getSenders() {
        return this.senders;
      }
      getReceivers() {
        return this.receivers;
      }
      getTransceivers() {
        return this.transceivers;
      }
      addTrack(track: MediaStreamTrack) {
        const sender: TrackedSender = {
          track,
          transform: null,
          replaceTrack: async (next) => {
            sender.track = next;
            if (track.kind === 'video') {
              replacedVideoTracks.push(next);
            } else {
              replacedAudioTracks.push(next);
            }
          },
        };
        const receiver: TrackedReceiver = {
          track: { kind: track.kind } as MediaStreamTrack,
          transform: null,
        };
        this.senders.push(sender);
        this.receivers.push(receiver);
        this.transceivers.push({ sender, receiver });
        return sender;
      }
      createOffer() {
        eventsOrder.push(
          `createOffer:transforms=${this.senders.every((s) => s.transform !== null)}`,
        );
        return Promise.resolve({
          type: 'offer',
          sdp: makeValidSdp('offer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      createAnswer() {
        return Promise.resolve({
          type: 'answer',
          sdp: makeValidSdp('answer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      setLocalDescription(desc: RTCSessionDescriptionInit) {
        eventsOrder.push(
          `setLocalDescription:transforms=${this.senders.every((s) => s.transform !== null)}`,
        );
        this.localDescription = desc;
        return Promise.resolve();
      }
      setRemoteDescription(desc: RTCSessionDescriptionInit) {
        this.remoteDescription = desc;
        return Promise.resolve();
      }
      close = closeMock;
    }

    globalThis.RTCPeerConnection = FullLifecyclePeerConnection as unknown as typeof RTCPeerConnection;

    const screenTrack = { kind: 'video', stop: vi.fn(), onended: null };
    const displayStream = {
      getTracks: () => [screenTrack],
      getVideoTracks: () => [screenTrack],
      getAudioTracks: () => [],
    } as unknown as MediaStream;
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: vi.fn().mockResolvedValue(displayStream),
      configurable: true,
    });

    const port = new BrowserMediaPort({ workerFactory: env.workerFactory });
    port.setMediaE2eeContext(await createTestMediaE2eeContext(0));

    expect(await port.startCall({ localParticipantId: 'host-1' })).toBe(true);
    expect(eventsOrder).toEqual([
      'createOffer:transforms=true',
      'setLocalDescription:transforms=true',
    ]);

    const initialAudioTransform = activePc!.senders.find((s) => s.track?.kind === 'audio')?.transform;
    const initialVideoTransform = activePc!.senders.find((s) => s.track?.kind === 'video')?.transform;
    expect(initialAudioTransform).toBeTruthy();
    expect(initialVideoTransform).toBeTruthy();

    // Simulate synchronous receiver.transform attachment inside ontrack
    const remoteReceiver = { track: { kind: 'video' }, transform: null };
    const remoteStream = {} as MediaStream;
    activePc!.ontrack?.({
      track: remoteReceiver.track as MediaStreamTrack,
      receiver: remoteReceiver as unknown as RTCRtpReceiver,
      streams: [remoteStream],
    } as unknown as RTCTrackEvent);
    expect(remoteReceiver.transform).toBeTruthy();

    // Even if videoSender.track temporarily becomes null, explicit sender tracking still works
    const videoSender = activePc!.senders.find((s) => s.track?.kind === 'video')!;
    videoSender.track = null;

    // Screen share + stopScreenShare preserve exact sender.transform & request key frame
    expect(await port.startScreenShare()).toBe(true);
    expect(replacedVideoTracks).toContain(screenTrack);
    expect(videoSender.transform).toBe(initialVideoTransform);

    await port.stopScreenShare();
    expect(videoSender.transform).toBe(initialVideoTransform);

    // Camera & microphone selection preserves transforms and requests keyframe for video
    await port.selectCamera('cam-2');
    await port.selectMicrophone('mic-2');
    expect(replacedAudioTracks.length).toBeGreaterThan(0);
    expect(videoSender.transform).toBe(initialVideoTransform);

    const worker = env.createdWorkers[0];
    expect(worker.posted.some((m) => m.type === 'generate_key_frame')).toBe(true);
    expect(
      worker.posted.some(
        (m) => m.type === 'set_codec_map' && m.codecs[111] === 'opus' && m.codecs[102] === 'h264',
      ),
    ).toBe(true);

    // Epoch change triggers key rotation (keyGeneration 1) in Worker
    port.setMediaE2eeContext(await createTestMediaE2eeContext(1));
    await vi.waitFor(() => {
      expect(
        worker.posted.some((m) => m.type === 'set_keys' && m.bundle.keyGeneration === 1),
      ).toBe(true);
    });

    // Renegotiation offer with a new receiver attaches transform
    const newReceiver = { track: { kind: 'video' }, transform: null } as unknown as TrackedReceiver;
    activePc!.receivers.push(newReceiver);
    await port.handleSignal({
      type: 'offer',
      fromId: 'peer-1',
      dtlsFingerprints: [REMOTE_FP],
      payload: { type: 'offer', sdp: makeValidSdp('renegotiate', REMOTE_FP) },
    });
    expect(newReceiver.transform).toBeTruthy();

    // endCall destroys Worker and clears active media E2EE state
    await port.endCall();
    expect(worker.posted.some((m) => m.type === 'destroy')).toBe(true);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(port.getSnapshot().mediaE2eeActive).toBe(false);
    expect(port.getSnapshot().dtlsVerified).toBe(false);

    port.dispose();
  });

  it('stops preview audio meter when entering active call so audioLevel polling does not re-render during calls', async () => {
    const env = setupMediaE2eeEnvironment();
    setupFakeUserMedia();

    const analyserStub = {
      fftSize: 256,
      frequencyBinCount: 4,
      getByteFrequencyData: vi.fn((arr: Uint8Array) => {
        arr.fill(64);
      }),
    };
    const audioCtxClose = vi.fn().mockResolvedValue(undefined);
    const originalAudioContext = (window as unknown as { AudioContext?: unknown }).AudioContext;
    (window as unknown as { AudioContext?: unknown }).AudioContext = function FakeAudioContext() {
      return {
        createMediaStreamSource: () => ({ connect: vi.fn() }),
        createAnalyser: () => analyserStub,
        close: audioCtxClose,
      };
    };

    class MinimalPc {
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      connectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      private readonly senders: Array<{ track: MediaStreamTrack; transform: unknown }> = [];
      getSenders() {
        return this.senders;
      }
      getReceivers() {
        return [];
      }
      addTrack(track: MediaStreamTrack) {
        const sender = { track, transform: null };
        this.senders.push(sender);
        return sender;
      }
      createOffer() {
        return Promise.resolve({
          type: 'offer',
          sdp: makeValidSdp('offer', LOCAL_FP),
        } as RTCSessionDescriptionInit);
      }
      setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc;
        return Promise.resolve();
      }
      close() {}
    }
    globalThis.RTCPeerConnection = MinimalPc as unknown as typeof RTCPeerConnection;

    try {
      const port = new BrowserMediaPort({ workerFactory: env.workerFactory });
      port.setMediaE2eeContext(await createTestMediaE2eeContext());

      expect(await port.startPreview()).toBe(true);
      await vi.waitFor(() => {
        expect(analyserStub.getByteFrequencyData).toHaveBeenCalled();
      });

      expect(await port.startCall({ localParticipantId: 'host-1' })).toBe(true);
      expect(audioCtxClose).toHaveBeenCalled();
      expect(port.getSnapshot().audioLevel).toBe(0);

      const callsAfterStart = analyserStub.getByteFrequencyData.mock.calls.length;
      await new Promise((r) => setTimeout(r, 420));
      expect(analyserStub.getByteFrequencyData.mock.calls.length).toBe(callsAfterStart);

      await port.endCall();
      port.dispose();
    } finally {
      if (originalAudioContext === undefined) {
        Reflect.deleteProperty(window, 'AudioContext');
      } else {
        (window as unknown as { AudioContext?: unknown }).AudioContext = originalAudioContext;
      }
    }
  });
});
