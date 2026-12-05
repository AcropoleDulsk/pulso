import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deriveMediaKeyBundle,
  detectMediaE2eeCapability,
  wipeMediaKeyBundle,
} from './mediaE2eeKeys';
import {
  createMediaE2eeWorkerController,
  type MediaWorkerOutboundMessage,
  type RtcEncodedFrameLike,
  type RtcTransformEventLike,
} from './mediaE2eeWorkerCore';

async function createFakeMediaRootKey(seedByte = 0x7a): Promise<CryptoKey> {
  const raw = new Uint8Array(48).fill(seedByte);
  return crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);
}

function makeEncodedFrame(
  bytes: number[],
  options: { type?: 'key' | 'delta' | 'empty'; mimeType?: string; payloadType?: number } = {},
): RtcEncodedFrameLike {
  const buf = new Uint8Array(bytes).buffer;
  return {
    data: buf,
    type: options.type ?? 'key',
    getMetadata: () => ({
      ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
      ...(options.payloadType !== undefined ? { payloadType: options.payloadType } : {}),
    }),
  };
}

function createTransformPipe(
  controller: ReturnType<typeof createMediaE2eeWorkerController>,
  options: { direction: 'encrypt' | 'decrypt'; mediaKind: 'audio' | 'video' },
) {
  let readableController: ReadableStreamDefaultController<RtcEncodedFrameLike> | null = null;
  const readable = new ReadableStream<RtcEncodedFrameLike>({
    start(ctrl) {
      readableController = ctrl;
    },
  });
  const outputFrames: RtcEncodedFrameLike[] = [];
  const writable = new WritableStream<RtcEncodedFrameLike>({
    write(frame) {
      outputFrames.push(frame);
    },
  });
  const generateKeyFrame = vi.fn().mockResolvedValue(123456);

  const event: RtcTransformEventLike = {
    transformer: {
      readable,
      writable,
      options,
      generateKeyFrame,
    },
  };

  controller.handleRtcTransform(event);

  return {
    push: (frame: RtcEncodedFrameLike) => {
      readableController?.enqueue(frame);
    },
    close: async () => {
      readableController?.close();
      await new Promise((r) => setTimeout(r, 30));
    },
    outputFrames,
    generateKeyFrame,
  };
}

describe('mediaE2eeKeys & mediaE2eeWorkerCore', () => {
  const originalIsSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  const originalWorker = globalThis.Worker;
  const originalPeerConnection = globalThis.RTCPeerConnection;
  const originalScriptTransform = (globalThis as Record<string, unknown>).RTCRtpScriptTransform;
  const originalSender = globalThis.RTCRtpSender;
  const originalReceiver = globalThis.RTCRtpReceiver;

  afterEach(() => {
    if (originalIsSecureContext) {
      Object.defineProperty(globalThis, 'isSecureContext', originalIsSecureContext);
    } else {
      Reflect.deleteProperty(globalThis, 'isSecureContext');
    }
    globalThis.Worker = originalWorker;
    globalThis.RTCPeerConnection = originalPeerConnection;
    if (originalScriptTransform === undefined) {
      Reflect.deleteProperty(globalThis, 'RTCRtpScriptTransform');
    } else {
      (globalThis as Record<string, unknown>).RTCRtpScriptTransform = originalScriptTransform;
    }
    globalThis.RTCRtpSender = originalSender;
    globalThis.RTCRtpReceiver = originalReceiver;
  });

  function installFullBrowserMediaCapabilities() {
    Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true });
    globalThis.Worker = function FakeWorker() {} as unknown as typeof Worker;
    globalThis.RTCPeerConnection = function FakePc() {} as unknown as typeof RTCPeerConnection;
    (globalThis as Record<string, unknown>).RTCRtpScriptTransform =
      function FakeScriptTransform() {};
    class FakeSender {}
    Object.defineProperty(FakeSender.prototype, 'transform', {
      value: null,
      writable: true,
      configurable: true,
    });
    class FakeReceiver {}
    Object.defineProperty(FakeReceiver.prototype, 'transform', {
      value: null,
      writable: true,
      configurable: true,
    });
    globalThis.RTCRtpSender = FakeSender as unknown as typeof RTCRtpSender;
    globalThis.RTCRtpReceiver = FakeReceiver as unknown as typeof RTCRtpReceiver;
  }

  it('detectMediaE2eeCapability fails closed when any prerequisite is missing and succeeds when all exist', () => {
    installFullBrowserMediaCapabilities();
    expect(detectMediaE2eeCapability()).toEqual({ supported: true });

    Object.defineProperty(globalThis, 'isSecureContext', { value: false, configurable: true });
    expect(detectMediaE2eeCapability()).toEqual({
      supported: false,
      reason: 'insecure_context',
    });

    installFullBrowserMediaCapabilities();
    Reflect.deleteProperty(globalThis, 'Worker');
    expect(detectMediaE2eeCapability()).toEqual({
      supported: false,
      reason: 'worker_unavailable',
    });

    installFullBrowserMediaCapabilities();
    Reflect.deleteProperty(globalThis, 'RTCRtpScriptTransform');
    expect(detectMediaE2eeCapability()).toEqual({
      supported: false,
      reason: 'encoded_transform_unsupported',
    });

    installFullBrowserMediaCapabilities();
    globalThis.RTCRtpSender = function NoTransformSender() {} as unknown as typeof RTCRtpSender;
    expect(detectMediaE2eeCapability()).toEqual({
      supported: false,
      reason: 'encoded_transform_unsupported',
    });
  });

  it('derives 4 isolated non-extractable HKDF-SHA384 AES-GCM contexts per (callId, keyGeneration) and wipes salts', async () => {
    const rootKey = await createFakeMediaRootKey(0x5a);
    const hostBundle = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-abc',
      localRole: 'host',
      keyGeneration: 0,
    });
    const guestBundle = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-abc',
      localRole: 'guest',
      keyGeneration: 0,
    });

    expect(hostBundle.outboundAudio.key.extractable).toBe(false);
    expect(hostBundle.outboundVideo.key.extractable).toBe(false);
    expect(hostBundle.inboundAudio.key.extractable).toBe(false);
    expect(hostBundle.inboundVideo.key.extractable).toBe(false);
    expect(hostBundle.outboundAudio.salt).toHaveLength(12);
    expect(hostBundle.outboundVideo.salt).toHaveLength(12);

    // Host outbound matches guest inbound; audio and video salts are distinct; host and guest salts are distinct
    expect(hostBundle.outboundAudio.salt).toEqual(guestBundle.inboundAudio.salt);
    expect(hostBundle.outboundVideo.salt).toEqual(guestBundle.inboundVideo.salt);
    expect(hostBundle.inboundAudio.salt).toEqual(guestBundle.outboundAudio.salt);
    expect(hostBundle.outboundAudio.salt).not.toEqual(hostBundle.outboundVideo.salt);
    expect(hostBundle.outboundAudio.salt).not.toEqual(hostBundle.inboundAudio.salt);

    // Different callId or keyGeneration produces distinct salts/keys
    const nextGen = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-abc',
      localRole: 'host',
      keyGeneration: 1,
    });
    const otherCall = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-xyz',
      localRole: 'host',
      keyGeneration: 0,
    });
    expect(nextGen.outboundVideo.salt).not.toEqual(hostBundle.outboundVideo.salt);
    expect(otherCall.outboundVideo.salt).not.toEqual(hostBundle.outboundVideo.salt);

    wipeMediaKeyBundle(hostBundle);
    expect(hostBundle.outboundAudio.salt.every((b) => b === 0)).toBe(true);
    expect(hostBundle.outboundVideo.salt.every((b) => b === 0)).toBe(true);
    expect(hostBundle.inboundAudio.salt.every((b) => b === 0)).toBe(true);
    expect(hostBundle.inboundVideo.salt.every((b) => b === 0)).toBe(true);
  });

  it('encrypts/decrypts Opus & VP8 streams in worker controller, fails closed without keys, rotates with overlap window + generateKeyFrame, and wipes on destroy', async () => {
    const hostMessages: MediaWorkerOutboundMessage[] = [];
    const guestMessages: MediaWorkerOutboundMessage[] = [];
    const hostWorker = createMediaE2eeWorkerController({
      postMessage: (m) => hostMessages.push(m),
      defaultOverlapWindowMs: 80,
    });
    const guestWorker = createMediaE2eeWorkerController({
      postMessage: (m) => guestMessages.push(m),
      defaultOverlapWindowMs: 80,
    });

    await hostWorker.handleMessage({ type: 'ping', requestId: 'p1' });
    expect(hostMessages.find((m) => m.type === 'ready' && m.requestId === 'p1')).toBeDefined();

    const hostAudioPipe = createTransformPipe(hostWorker, {
      direction: 'encrypt',
      mediaKind: 'audio',
    });
    const hostVideoPipe = createTransformPipe(hostWorker, {
      direction: 'encrypt',
      mediaKind: 'video',
    });
    const guestAudioPipe = createTransformPipe(guestWorker, {
      direction: 'decrypt',
      mediaKind: 'audio',
    });
    const guestVideoPipe = createTransformPipe(guestWorker, {
      direction: 'decrypt',
      mediaKind: 'video',
    });

    // Fail-closed before keys are installed: frames are dropped
    hostVideoPipe.push(makeEncodedFrame([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], { mimeType: 'video/VP8' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(hostVideoPipe.outputFrames).toHaveLength(0);

    // Install keyGeneration 0
    const rootKey = await createFakeMediaRootKey(0x99);
    const hostKeys0 = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-1',
      localRole: 'host',
      keyGeneration: 0,
    });
    const guestKeys0 = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-1',
      localRole: 'guest',
      keyGeneration: 0,
    });

    await hostWorker.handleMessage({ type: 'set_keys', requestId: 'k0', bundle: hostKeys0 });
    await guestWorker.handleMessage({ type: 'set_keys', requestId: 'k0', bundle: guestKeys0 });
    expect(hostMessages.some((m) => m.type === 'keys_ack' && m.keyGeneration === 0)).toBe(true);

    // Audio & video round-trip through TransformStreams
    const rawOpus = [0xf8, 0xaa, 0xbb, 0xcc, 0xdd];
    hostAudioPipe.push(makeEncodedFrame(rawOpus, { type: 'empty', mimeType: 'audio/opus' }));
    const rawVp8 = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 1, 2, 3, 4];
    hostVideoPipe.push(makeEncodedFrame(rawVp8, { type: 'key', mimeType: 'video/VP8' }));

    await vi.waitFor(() => {
      expect(hostAudioPipe.outputFrames).toHaveLength(1);
      expect(hostVideoPipe.outputFrames).toHaveLength(1);
    });

    const encryptedOpus = hostAudioPipe.outputFrames[0];
    const encryptedVp8 = hostVideoPipe.outputFrames[0];
    expect(new Uint8Array(encryptedVp8.data)).not.toEqual(new Uint8Array(rawVp8));

    guestAudioPipe.push(encryptedOpus);
    guestVideoPipe.push(encryptedVp8);

    await vi.waitFor(() => {
      expect(guestAudioPipe.outputFrames).toHaveLength(1);
      expect(guestVideoPipe.outputFrames).toHaveLength(1);
    });
    expect(new Uint8Array(guestAudioPipe.outputFrames[0].data)).toEqual(new Uint8Array(rawOpus));
    expect(new Uint8Array(guestVideoPipe.outputFrames[0].data)).toEqual(new Uint8Array(rawVp8));

    // Explicit generate_key_frame triggers transformer.generateKeyFrame()
    await hostWorker.handleMessage({ type: 'generate_key_frame' });
    expect(hostVideoPipe.generateKeyFrame).toHaveBeenCalledTimes(1);

    // Produce an encrypted gen-0 frame BEFORE rotating host to gen-1 (simulating in-flight UDP packet)
    const inFlightRaw = [1, 2, 3, 99, 88, 77];
    hostVideoPipe.push(makeEncodedFrame(inFlightRaw, { type: 'delta', mimeType: 'video/VP8' }));
    await vi.waitFor(() => {
      expect(hostVideoPipe.outputFrames).toHaveLength(2);
    });
    const inFlightGen0 = hostVideoPipe.outputFrames[1];

    // Rotate both sides to keyGeneration 1 -> triggers generateKeyFrame() on video encrypt transformer
    const hostKeys1 = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-1',
      localRole: 'host',
      keyGeneration: 1,
    });
    const guestKeys1 = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-1',
      localRole: 'guest',
      keyGeneration: 1,
    });
    await hostWorker.handleMessage({ type: 'set_keys', requestId: 'k1', bundle: hostKeys1 });
    await guestWorker.handleMessage({ type: 'set_keys', requestId: 'k1', bundle: guestKeys1 });
    expect(hostVideoPipe.generateKeyFrame).toHaveBeenCalledTimes(2);

    // Delayed gen-0 frame still decrypts inside overlap window
    guestVideoPipe.push(inFlightGen0);
    await vi.waitFor(() => {
      expect(guestVideoPipe.outputFrames).toHaveLength(2);
    });
    expect(new Uint8Array(guestVideoPipe.outputFrames[1].data)).toEqual(new Uint8Array(inFlightRaw));

    // Gen-1 frame decrypts cleanly
    const rawGen1 = [11, 22, 33, 44, 55, 66, 77, 88, 99, 101, 202, 203];
    hostVideoPipe.push(makeEncodedFrame(rawGen1, { type: 'key', mimeType: 'video/VP8' }));
    await vi.waitFor(() => {
      expect(hostVideoPipe.outputFrames).toHaveLength(3);
    });
    guestVideoPipe.push(hostVideoPipe.outputFrames[2]);
    await vi.waitFor(() => {
      expect(guestVideoPipe.outputFrames).toHaveLength(3);
    });
    expect(new Uint8Array(guestVideoPipe.outputFrames[2].data)).toEqual(new Uint8Array(rawGen1));

    // After overlap window expires, gen-0 key is evicted & zeroed
    await new Promise((r) => setTimeout(r, 110));
    expect(guestKeys0.inboundVideo.salt.every((b) => b === 0)).toBe(true);

    // Destroy wipes remaining salts and stops processing frames
    await hostWorker.handleMessage({ type: 'destroy' });
    await guestWorker.handleMessage({ type: 'destroy' });
    expect(hostKeys1.outboundVideo.salt.every((b) => b === 0)).toBe(true);
    expect(guestKeys1.inboundVideo.salt.every((b) => b === 0)).toBe(true);
    expect(hostMessages.some((m) => m.type === 'destroyed')).toBe(true);

    hostVideoPipe.push(makeEncodedFrame([1, 2, 3, 4, 5], { type: 'delta', mimeType: 'video/VP8' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(hostVideoPipe.outputFrames).toHaveLength(3);

    await hostAudioPipe.close();
    await hostVideoPipe.close();
    await guestAudioPipe.close();
    await guestVideoPipe.close();
  });

  it('resolves video/audio codec via set_codec_map payloadType when frame.getMetadata().mimeType is absent (Safari/Firefox)', async () => {
    const hostWorker = createMediaE2eeWorkerController({ postMessage: () => {} });
    const guestWorker = createMediaE2eeWorkerController({ postMessage: () => {} });

    const rootKey = await createFakeMediaRootKey(0xab);
    const hostBundle = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-safari-pt',
      localRole: 'host',
      keyGeneration: 0,
    });
    const guestBundle = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'X9K2-P7M4',
      callId: 'call-safari-pt',
      localRole: 'guest',
      keyGeneration: 0,
    });

    await hostWorker.handleMessage({ type: 'set_keys', requestId: 'k0', bundle: hostBundle });
    await guestWorker.handleMessage({ type: 'set_keys', requestId: 'k0', bundle: guestBundle });
    await hostWorker.handleMessage({
      type: 'set_codec_map',
      codecs: { 102: 'h264', 111: 'opus' },
    });
    await guestWorker.handleMessage({
      type: 'set_codec_map',
      codecs: { 102: 'h264', 111: 'opus' },
    });

    const hostVideoPipe = createTransformPipe(hostWorker, {
      direction: 'encrypt',
      mediaKind: 'video',
    });
    const guestVideoPipe = createTransformPipe(guestWorker, {
      direction: 'decrypt',
      mediaKind: 'video',
    });

    // Frame only provides payloadType=102 without mimeType
    const rawH264 = [
      0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x11, 0x22, 0x33, 0x44, 0x55,
    ];
    hostVideoPipe.push(makeEncodedFrame(rawH264, { type: 'key', payloadType: 102 }));

    await vi.waitFor(() => {
      expect(hostVideoPipe.outputFrames).toHaveLength(1);
    });
    const encrypted = new Uint8Array(hostVideoPipe.outputFrames[0].data);
    // H.264 start code + NALU header + 2B slice header preserved intact
    expect(Array.from(encrypted.subarray(0, 7))).toEqual(rawH264.slice(0, 7));

    guestVideoPipe.push(
      makeEncodedFrame(Array.from(encrypted), { type: 'key', payloadType: 102 }),
    );
    await vi.waitFor(() => {
      expect(guestVideoPipe.outputFrames).toHaveLength(1);
    });
    expect(new Uint8Array(guestVideoPipe.outputFrames[0].data)).toEqual(new Uint8Array(rawH264));

    await hostVideoPipe.close();
    await guestVideoPipe.close();
    await hostWorker.handleMessage({ type: 'destroy' });
    await guestWorker.handleMessage({ type: 'destroy' });
  });
});
