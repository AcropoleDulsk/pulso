import type { ParticipantRole } from '../domain/types';
import {
  AntiReplayWindow,
  MAX_MEDIA_FRAME_COUNTER,
  decryptMediaFrame,
  encryptMediaFrame,
  normalizeMediaCodec,
  type MediaCodec,
  type MediaDirection,
  type MediaFrameType,
  type MediaKeyMaterial,
  type MediaKind,
} from './mediaE2eeFrame';
import type { DerivedMediaKeyBundle } from './mediaE2eeKeys';

export interface RtcEncodedFrameMetadataLike {
  mimeType?: string;
  payloadType?: number;
}

export interface RtcEncodedFrameLike {
  data: ArrayBuffer;
  type?: 'key' | 'delta' | 'empty';
  getMetadata?: () => RtcEncodedFrameMetadataLike;
}

export interface MediaTransformAttachOptions {
  direction: 'encrypt' | 'decrypt';
  mediaKind: MediaKind;
  localRole?: ParticipantRole;
}

export interface RtcRtpScriptTransformerLike {
  readable: ReadableStream<RtcEncodedFrameLike>;
  writable: WritableStream<RtcEncodedFrameLike>;
  options?: unknown;
  generateKeyFrame?: (rid?: string) => Promise<number>;
}

export interface RtcTransformEventLike {
  transformer: RtcRtpScriptTransformerLike;
}

export type MediaWorkerInboundMessage =
  | { type: 'ping'; requestId: string }
  | { type: 'set_keys'; requestId: string; bundle: DerivedMediaKeyBundle; overlapWindowMs?: number }
  | { type: 'set_codec_map'; codecs: Record<number, MediaCodec> }
  | { type: 'generate_key_frame' }
  | { type: 'destroy' };

export type MediaWorkerTransformErrorReason =
  | 'invalid_transform_options'
  | 'media_counter_exhausted'
  | 'encrypt_failed';

export type MediaWorkerOutboundMessage =
  | { type: 'ready'; requestId: string }
  | { type: 'keys_ack'; requestId: string; keyGeneration: number }
  | { type: 'transform_attached'; direction: 'encrypt' | 'decrypt'; mediaKind: MediaKind }
  | { type: 'transform_error'; reason: MediaWorkerTransformErrorReason }
  | { type: 'destroyed' };

export interface MediaE2eeWorkerControllerOptions {
  postMessage: (message: MediaWorkerOutboundMessage) => void;
  subtle?: SubtleCrypto;
  defaultOverlapWindowMs?: number;
}

export interface MediaE2eeWorkerController {
  handleMessage(message: MediaWorkerInboundMessage): Promise<void>;
  handleRtcTransform(event: RtcTransformEventLike): void;
}

function resolveMediaDirection(
  transformDirection: 'encrypt' | 'decrypt',
  localRole: ParticipantRole,
): MediaDirection {
  if (transformDirection === 'encrypt') {
    return localRole === 'host' ? 'host-to-guest' : 'guest-to-host';
  }
  return localRole === 'host' ? 'guest-to-host' : 'host-to-guest';
}

function resolveFrameType(frame: RtcEncodedFrameLike): MediaFrameType {
  if (frame.type === 'key' || frame.type === 'delta' || frame.type === 'empty') {
    return frame.type;
  }
  return 'delta';
}

function parseAttachOptions(raw: unknown): MediaTransformAttachOptions | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.direction !== 'encrypt' && obj.direction !== 'decrypt') return null;
  if (obj.mediaKind !== 'audio' && obj.mediaKind !== 'video') return null;
  const localRole =
    obj.localRole === 'host' || obj.localRole === 'guest' ? obj.localRole : undefined;
  return {
    direction: obj.direction,
    mediaKind: obj.mediaKind,
    localRole,
  };
}

export function createMediaE2eeWorkerController(
  options: MediaE2eeWorkerControllerOptions,
): MediaE2eeWorkerController {
  const subtle = options.subtle ?? globalThis.crypto.subtle;
  const defaultOverlapWindowMs = options.defaultOverlapWindowMs ?? 5_000;

  let destroyed = false;
  let activeRoomCode = '';
  let activeCallId = '';
  let activeLocalRole: ParticipantRole = 'host';
  let activeKeyGeneration: number | null = null;

  let outboundAudioKey: MediaKeyMaterial | null = null;
  let outboundVideoKey: MediaKeyMaterial | null = null;
  let outboundAudioCounter = 0;
  let outboundVideoCounter = 0;

  const inboundAudioKeys = new Map<number, MediaKeyMaterial>();
  const inboundVideoKeys = new Map<number, MediaKeyMaterial>();
  const inboundAudioWindows = new Map<number, AntiReplayWindow>();
  const inboundVideoWindows = new Map<number, AntiReplayWindow>();
  const overlapTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const codecByPayloadType = new Map<number, MediaCodec>();

  const videoEncryptTransformers = new Set<RtcRtpScriptTransformerLike>();

  function clearAllOverlapTimers(): void {
    for (const timer of overlapTimers.values()) {
      clearTimeout(timer);
    }
    overlapTimers.clear();
  }

  function evictGeneration(generation: number): void {
    const timer = overlapTimers.get(generation);
    if (timer) {
      clearTimeout(timer);
      overlapTimers.delete(generation);
    }
    const audioMat = inboundAudioKeys.get(generation);
    if (audioMat) {
      audioMat.salt.fill(0);
      inboundAudioKeys.delete(generation);
    }
    const videoMat = inboundVideoKeys.get(generation);
    if (videoMat) {
      videoMat.salt.fill(0);
      inboundVideoKeys.delete(generation);
    }
    inboundAudioWindows.delete(generation);
    inboundVideoWindows.delete(generation);
  }

  function wipeAllKeys(): void {
    clearAllOverlapTimers();

    if (outboundAudioKey) {
      outboundAudioKey.salt.fill(0);
      outboundAudioKey = null;
    }
    if (outboundVideoKey) {
      outboundVideoKey.salt.fill(0);
      outboundVideoKey = null;
    }
    for (const mat of inboundAudioKeys.values()) {
      mat.salt.fill(0);
    }
    for (const mat of inboundVideoKeys.values()) {
      mat.salt.fill(0);
    }
    inboundAudioKeys.clear();
    inboundVideoKeys.clear();
    inboundAudioWindows.clear();
    inboundVideoWindows.clear();
    outboundAudioCounter = 0;
    outboundVideoCounter = 0;
    activeKeyGeneration = null;
  }

  function triggerVideoKeyFrames(): void {
    for (const transformer of videoEncryptTransformers) {
      if (typeof transformer.generateKeyFrame !== 'function') continue;
      try {
        void Promise.resolve(transformer.generateKeyFrame()).catch(() => {});
      } catch {
        // generateKeyFrame is best-effort and may throw InvalidStateError / NotFoundError
      }
    }
  }

  async function handleMessage(message: MediaWorkerInboundMessage): Promise<void> {
    if (message.type === 'ping') {
      if (destroyed) return;
      options.postMessage({ type: 'ready', requestId: message.requestId });
      return;
    }

    if (message.type === 'generate_key_frame') {
      if (destroyed) return;
      triggerVideoKeyFrames();
      return;
    }

    if (message.type === 'set_codec_map') {
      if (destroyed) return;
      for (const [ptRaw, codec] of Object.entries(message.codecs)) {
        const pt = Number(ptRaw);
        if (!Number.isInteger(pt) || pt < 0 || pt > 127) continue;
        if (
          codec === 'vp8' ||
          codec === 'vp9' ||
          codec === 'h264' ||
          codec === 'av1' ||
          codec === 'opus'
        ) {
          codecByPayloadType.set(pt, codec);
        }
      }
      return;
    }

    if (message.type === 'destroy') {
      destroyed = true;
      wipeAllKeys();
      codecByPayloadType.clear();
      videoEncryptTransformers.clear();
      options.postMessage({ type: 'destroyed' });
      return;
    }

    if (message.type === 'set_keys') {
      if (destroyed) return;
      const { bundle } = message;
      const callChanged = activeCallId !== bundle.callId || activeRoomCode !== bundle.roomCode;
      const previousGeneration = activeKeyGeneration;

      if (callChanged) {
        wipeAllKeys();
        codecByPayloadType.clear();
      }

      activeRoomCode = bundle.roomCode;
      activeCallId = bundle.callId;
      activeLocalRole = bundle.localRole;

      const rotationOccurred =
        !callChanged && previousGeneration !== null && previousGeneration !== bundle.keyGeneration;

      if (callChanged || rotationOccurred) {
        outboundAudioCounter = 0;
        outboundVideoCounter = 0;
      }

      if (rotationOccurred) {
        if (outboundAudioKey && outboundAudioKey.keyGeneration !== bundle.keyGeneration) {
          outboundAudioKey.salt.fill(0);
        }
        if (outboundVideoKey && outboundVideoKey.keyGeneration !== bundle.keyGeneration) {
          outboundVideoKey.salt.fill(0);
        }
      }

      outboundAudioKey = bundle.outboundAudio;
      outboundVideoKey = bundle.outboundVideo;
      activeKeyGeneration = bundle.keyGeneration;

      // Cancel any pending eviction for this generation if reused
      const existingTimer = overlapTimers.get(bundle.keyGeneration);
      if (existingTimer) {
        clearTimeout(existingTimer);
        overlapTimers.delete(bundle.keyGeneration);
      }

      inboundAudioKeys.set(bundle.keyGeneration, bundle.inboundAudio);
      inboundVideoKeys.set(bundle.keyGeneration, bundle.inboundVideo);
      if (!inboundAudioWindows.has(bundle.keyGeneration)) {
        inboundAudioWindows.set(bundle.keyGeneration, new AntiReplayWindow());
      }
      if (!inboundVideoWindows.has(bundle.keyGeneration)) {
        inboundVideoWindows.set(bundle.keyGeneration, new AntiReplayWindow());
      }

      if (rotationOccurred && previousGeneration !== null) {
        const overlapMs = message.overlapWindowMs ?? defaultOverlapWindowMs;
        const genToEvict = previousGeneration;
        const oldTimer = overlapTimers.get(genToEvict);
        if (oldTimer) clearTimeout(oldTimer);
        const timer = setTimeout(() => {
          evictGeneration(genToEvict);
        }, overlapMs);
        overlapTimers.set(genToEvict, timer);
        triggerVideoKeyFrames();
      }

      options.postMessage({
        type: 'keys_ack',
        requestId: message.requestId,
        keyGeneration: bundle.keyGeneration,
      });
    }
  }

  function handleRtcTransform(event: RtcTransformEventLike): void {
    const { transformer } = event;
    const attachOptions = parseAttachOptions(transformer.options);
    if (!attachOptions) {
      options.postMessage({
        type: 'transform_error',
        reason: 'invalid_transform_options',
      });
      return;
    }

    if (attachOptions.direction === 'encrypt' && attachOptions.mediaKind === 'video') {
      videoEncryptTransformers.add(transformer);
    }

    const transformStream = new TransformStream<RtcEncodedFrameLike, RtcEncodedFrameLike>({
      async transform(frame, controller) {
        if (destroyed || !activeRoomCode || !activeCallId) {
          return;
        }
        const inputBytes = new Uint8Array(frame.data);
        if (inputBytes.byteLength === 0) {
          return;
        }

        const role = attachOptions.localRole ?? activeLocalRole;
        const metadata = frame.getMetadata?.();
        const codecFromMime = metadata?.mimeType
          ? normalizeMediaCodec(metadata.mimeType, attachOptions.mediaKind)
          : 'unknown';
        const codec: MediaCodec =
          codecFromMime !== 'unknown'
            ? codecFromMime
            : typeof metadata?.payloadType === 'number'
              ? (codecByPayloadType.get(metadata.payloadType) ??
                (attachOptions.mediaKind === 'audio' ? 'opus' : 'unknown'))
              : attachOptions.mediaKind === 'audio'
                ? 'opus'
                : 'unknown';
        const cipherContext = {
          roomCode: activeRoomCode,
          callId: activeCallId,
          direction: resolveMediaDirection(attachOptions.direction, role),
          mediaKind: attachOptions.mediaKind,
          codec,
        };

        if (attachOptions.direction === 'encrypt') {
          const keyMaterial =
            attachOptions.mediaKind === 'audio' ? outboundAudioKey : outboundVideoKey;
          if (!keyMaterial) {
            return;
          }
          const counter =
            attachOptions.mediaKind === 'audio' ? outboundAudioCounter++ : outboundVideoCounter++;
          if (counter > MAX_MEDIA_FRAME_COUNTER) {
            options.postMessage({
              type: 'transform_error',
              reason: 'media_counter_exhausted',
            });
            return;
          }

          try {
            const encrypted = await encryptMediaFrame(
              inputBytes,
              resolveFrameType(frame),
              counter,
              keyMaterial,
              cipherContext,
              subtle,
            );
            frame.data = encrypted.buffer;
            inputBytes.fill(0);
            controller.enqueue(frame);
          } catch {
            options.postMessage({
              type: 'transform_error',
              reason: 'encrypt_failed',
            });
          }
          return;
        }

        const keysMap = attachOptions.mediaKind === 'audio' ? inboundAudioKeys : inboundVideoKeys;
        const windowsMap =
          attachOptions.mediaKind === 'audio' ? inboundAudioWindows : inboundVideoWindows;
        if (keysMap.size === 0) {
          return;
        }

        try {
          const decrypted = await decryptMediaFrame(
            inputBytes,
            keysMap,
            windowsMap,
            cipherContext,
            subtle,
          );
          if (!decrypted) {
            return;
          }
          frame.data = decrypted.plaintext.buffer;
          controller.enqueue(frame);
        } catch {
          // Drop unauthenticated or malformed frame silently
        }
      },
    });

    void transformer.readable
      .pipeThrough(transformStream)
      .pipeTo(transformer.writable)
      .catch(() => {
        // Stream aborted when RTCPeerConnection closes or track ends
      });

    options.postMessage({
      type: 'transform_attached',
      direction: attachOptions.direction,
      mediaKind: attachOptions.mediaKind,
    });
  }

  return {
    handleMessage,
    handleRtcTransform,
  };
}
