import type { ParticipantRole } from '../domain/types';
import {
  MEDIA_E2EE_SALT_BYTES,
  type MediaKeyMaterial,
} from './mediaE2eeFrame';

export type MediaE2eeUnsupportedReason =
  | 'insecure_context'
  | 'webcrypto_unavailable'
  | 'worker_unavailable'
  | 'encoded_transform_unsupported';

export interface MediaE2eeCapability {
  supported: boolean;
  reason?: MediaE2eeUnsupportedReason;
}

export interface DerivedMediaKeyBundle {
  roomCode: string;
  callId: string;
  localRole: ParticipantRole;
  keyGeneration: number;
  outboundAudio: MediaKeyMaterial;
  outboundVideo: MediaKeyMaterial;
  inboundAudio: MediaKeyMaterial;
  inboundVideo: MediaKeyMaterial;
}

export interface DeriveMediaKeyBundleParams {
  mediaRootKey: CryptoKey;
  roomCode: string;
  callId: string;
  localRole: ParticipantRole;
  keyGeneration: number;
  subtle?: SubtleCrypto;
}

const textEncoder = new TextEncoder();

function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(textEncoder.encode(value));
}

/**
 * Deterministic fail-closed capability check for application-layer media E2EE.
 * Requires SecureContext, Web Crypto, Dedicated Worker, and W3C RTCRtpScriptTransform.
 */
export function detectMediaE2eeCapability(): MediaE2eeCapability {
  if (typeof globalThis.isSecureContext === 'boolean' && !globalThis.isSecureContext) {
    return { supported: false, reason: 'insecure_context' };
  }
  if (!globalThis.crypto?.subtle) {
    return { supported: false, reason: 'webcrypto_unavailable' };
  }
  if (typeof globalThis.Worker !== 'function') {
    return { supported: false, reason: 'worker_unavailable' };
  }
  const scriptTransform = (globalThis as Record<string, unknown>).RTCRtpScriptTransform;
  if (
    typeof globalThis.RTCPeerConnection !== 'function' ||
    typeof scriptTransform !== 'function' ||
    typeof globalThis.RTCRtpSender !== 'function' ||
    !('transform' in globalThis.RTCRtpSender.prototype) ||
    typeof globalThis.RTCRtpReceiver !== 'function' ||
    !('transform' in globalThis.RTCRtpReceiver.prototype)
  ) {
    return { supported: false, reason: 'encoded_transform_unsupported' };
  }
  return { supported: true };
}

async function deriveSingleMediaContextKey(params: {
  subtle: SubtleCrypto;
  mediaRootKey: CryptoKey;
  salt: Uint8Array<ArrayBuffer>;
  contextLabel: 'host-audio' | 'host-video' | 'guest-audio' | 'guest-video';
  keyGeneration: number;
  usage: 'encrypt' | 'decrypt';
}): Promise<MediaKeyMaterial> {
  const [key, saltBits] = await Promise.all([
    params.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-384',
        salt: params.salt,
        info: encodeUtf8(`pulso-media-v1|key|${params.contextLabel}`),
      },
      params.mediaRootKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [params.usage],
    ),
    params.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-384',
        salt: params.salt,
        info: encodeUtf8(`pulso-media-v1|iv-salt|${params.contextLabel}`),
      },
      params.mediaRootKey,
      MEDIA_E2EE_SALT_BYTES * 8,
    ),
  ]);

  return {
    keyGeneration: params.keyGeneration,
    key,
    salt: new Uint8Array(saltBits),
  };
}

/**
 * Derives 4 isolated HKDF-SHA384 AES-256-GCM keys and 12-byte IV salts
 * (`host-audio`, `host-video`, `guest-audio`, `guest-video`) per `(callId, keyGeneration)`.
 */
export async function deriveMediaKeyBundle(
  params: DeriveMediaKeyBundleParams,
): Promise<DerivedMediaKeyBundle> {
  if (!params.roomCode) {
    throw new Error('Invalid roomCode for media key derivation');
  }
  if (!params.callId) {
    throw new Error('Invalid callId for media key derivation');
  }
  if (
    !Number.isInteger(params.keyGeneration) ||
    params.keyGeneration < 0 ||
    params.keyGeneration > 255
  ) {
    throw new Error('Invalid keyGeneration for media key derivation');
  }

  const subtle = params.subtle ?? globalThis.crypto.subtle;
  const hkdfSalt = encodeUtf8(
    `pulso-media-salt-v1|${params.roomCode}|${params.callId}|gen:${params.keyGeneration}`,
  );

  try {
    const [hostAudio, hostVideo, guestAudio, guestVideo] = await Promise.all([
      deriveSingleMediaContextKey({
        subtle,
        mediaRootKey: params.mediaRootKey,
        salt: hkdfSalt,
        contextLabel: 'host-audio',
        keyGeneration: params.keyGeneration,
        usage: params.localRole === 'host' ? 'encrypt' : 'decrypt',
      }),
      deriveSingleMediaContextKey({
        subtle,
        mediaRootKey: params.mediaRootKey,
        salt: hkdfSalt,
        contextLabel: 'host-video',
        keyGeneration: params.keyGeneration,
        usage: params.localRole === 'host' ? 'encrypt' : 'decrypt',
      }),
      deriveSingleMediaContextKey({
        subtle,
        mediaRootKey: params.mediaRootKey,
        salt: hkdfSalt,
        contextLabel: 'guest-audio',
        keyGeneration: params.keyGeneration,
        usage: params.localRole === 'guest' ? 'encrypt' : 'decrypt',
      }),
      deriveSingleMediaContextKey({
        subtle,
        mediaRootKey: params.mediaRootKey,
        salt: hkdfSalt,
        contextLabel: 'guest-video',
        keyGeneration: params.keyGeneration,
        usage: params.localRole === 'guest' ? 'encrypt' : 'decrypt',
      }),
    ]);

    return {
      roomCode: params.roomCode,
      callId: params.callId,
      localRole: params.localRole,
      keyGeneration: params.keyGeneration,
      outboundAudio: params.localRole === 'host' ? hostAudio : guestAudio,
      outboundVideo: params.localRole === 'host' ? hostVideo : guestVideo,
      inboundAudio: params.localRole === 'host' ? guestAudio : hostAudio,
      inboundVideo: params.localRole === 'host' ? guestVideo : hostVideo,
    };
  } finally {
    hkdfSalt.fill(0);
  }
}

export function wipeMediaKeyBundle(bundle: DerivedMediaKeyBundle): void {
  bundle.outboundAudio.salt.fill(0);
  bundle.outboundVideo.salt.fill(0);
  bundle.inboundAudio.salt.fill(0);
  bundle.inboundVideo.salt.fill(0);
}
