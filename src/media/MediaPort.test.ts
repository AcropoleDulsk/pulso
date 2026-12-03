import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallSignal } from '../domain/types';
import { BrowserMediaPort } from './BrowserMediaPort';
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
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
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

describe('BrowserMediaPort graceful degradation & DTLS/SDP security', () => {
  const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const originalRTCPeerConnection = globalThis.RTCPeerConnection;

  afterEach(() => {
    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
    } else {
      Reflect.deleteProperty(navigator, 'mediaDevices');
    }
    globalThis.RTCPeerConnection = originalRTCPeerConnection;
    vi.restoreAllMocks();
  });

  it('reports media_unavailable when navigator.mediaDevices is missing', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: undefined,
      configurable: true,
    });

    const port = new BrowserMediaPort();
    const ok = await port.startPreview();
    expect(ok).toBe(false);
    expect(port.getSnapshot().error).toBe('media_unavailable');
    port.dispose();
  });

  it('maps NotAllowedError to permission_denied and NotFoundError to media_unavailable', async () => {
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

    const port = new BrowserMediaPort();

    expect(await port.startPreview()).toBe(false);
    expect(port.getSnapshot().error).toBe('permission_denied');

    expect(await port.startPreview()).toBe(false);
    expect(port.getSnapshot().error).toBe('media_unavailable');

    expect(await port.startScreenShare()).toBe(false);
    expect(port.getSnapshot().error).toBe('screen_share_denied');

    port.dispose();
  });

  it('creates RTCPeerConnection with empty iceServers (zero external STUN requests), enumerates devices, and attaches callId + sha-256 dtlsFingerprints to outbound offers', async () => {
    setupFakeUserMedia();

    const rtcConfigs: RTCConfiguration[] = [];
    class FakeRTCPeerConnection {
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      connectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      constructor(config: RTCConfiguration) {
        rtcConfigs.push(config);
      }
      getSenders() {
        return [];
      }
      getReceivers() {
        return [];
      }
      addTrack() {}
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
    const port = new BrowserMediaPort();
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

    const offerSig = sentSignals.find((s) => s.type === 'offer');
    expect(offerSig).toBeDefined();
    expect(offerSig?.callId).toBeTruthy();
    expect(offerSig?.dtlsFingerprints).toEqual([LOCAL_FP]);

    port.dispose();
  });

  it('passes configured iceServers to RTCPeerConnection, buffers and flushes early ICE candidates, and reports connection_failed on ICE failure', async () => {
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

      constructor(config: RTCConfiguration) {
        this.config = config;
        createdPcs.push(this);
      }
      getSenders() {
        return [];
      }
      getReceivers() {
        return [];
      }
      addTrack() {}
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
    const port = new BrowserMediaPort();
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
      getSenders() {
        return [];
      }
      getReceivers() {
        return [];
      }
      addTrack() {}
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
    const port = new BrowserMediaPort();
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
        return [{ transport: transportObj }];
      }
      getReceivers() {
        return [];
      }
      addTrack() {}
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
    const port = new BrowserMediaPort();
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
      getSenders() {
        return [];
      }
      getReceivers() {
        return [];
      }
      addTrack() {}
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
    const port = new BrowserMediaPort();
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
});
