import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import {
  HMAC_SHA384_TAG_BYTES,
  INVITE_SECRET_BYTES,
  MLKEM1024_CT_BYTES,
  MLKEM1024_EK_BYTES,
  P256_COORD_BYTES,
  REKEY_NONCE_BYTES,
  constantTimeEqualBytes,
  decodeBase64UrlStrict,
  encodeBase64Url,
} from '../../shared/joinAuth';
import { E2EE_SUITE_V2 } from '../../shared/protocol';
import { formatRoomCode, isValidRoomCode } from '../domain/roomCode';
import type { EncryptedEnvelope, ParticipantRole } from '../domain/types';
import {
  E2EE_PROTOCOL_VERSION,
  E2eeCounterExhaustedError,
  MAX_MESSAGES_PER_EPOCH,
  type CreateE2eeSessionOptions,
  type E2eeEncryptContext,
  type E2eeInitResult,
  type E2eeSession,
  type PeerRekeyExchangeInput,
  type RekeyCompletionResult,
  type RekeyExchangeMessage,
  type RekeyResponseResult,
} from './cipherPort';

const ECDH_PARAMS: EcKeyGenParams = { name: 'ECDH', namedCurve: 'P-256' };
const ECDH_IMPORT_PARAMS: EcKeyImportParams = { name: 'ECDH', namedCurve: 'P-256' };
const MLKEM_SEED_BYTES = 64;
const MLKEM_MSG_RAND_BYTES = 32;
const P256_RAW_BYTES = 65;
const HOST_DIR_ID = 1;
const GUEST_DIR_ID = 2;

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_A = P256_P - 3n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type ChannelKind = 'text' | 'signal';

interface EpochKeys {
  kcKey: CryptoKey;
  textHostToGuestKey: CryptoKey;
  textGuestToHostKey: CryptoKey;
  sigHostToGuestKey: CryptoKey;
  sigGuestToHostKey: CryptoKey;
  rekeyAuthKey: CryptoKey;
  mediaRootKey: CryptoKey;
}

interface PendingHostRekey {
  epoch: number;
  ecdhKeyPair: CryptoKeyPair;
  pubRaw: Uint8Array<ArrayBuffer>;
  nonce: Uint8Array<ArrayBuffer>;
  mlkemEk: Uint8Array;
  mlkemDk: Uint8Array;
}

interface PendingEpoch {
  epoch: number;
  keys: EpochKeys;
}

function toNativeUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  return toNativeUint8Array(encoder.encode(text));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint16be(value: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(2);
  new DataView(buf.buffer).setUint16(0, value, false);
  return buf;
}

function uint32be(value: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value, false);
  return buf;
}

function u16str(value: string): Uint8Array<ArrayBuffer> {
  const bytes = encodeUtf8(value);
  return concatBytes(uint16be(bytes.length), bytes);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }
  return combined;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = 0; i < bytes.length; i++) {
    result = (result << 8n) | BigInt(bytes[i]);
  }
  return result;
}

function isOnP256Curve(xBytes: Uint8Array, yBytes: Uint8Array): boolean {
  if (xBytes.length !== P256_COORD_BYTES || yBytes.length !== P256_COORD_BYTES) {
    return false;
  }
  const x = bytesToBigInt(xBytes);
  const y = bytesToBigInt(yBytes);
  if (x < 0n || x >= P256_P || y < 0n || y >= P256_P) {
    return false;
  }
  if (x === 0n && y === 0n) {
    return false;
  }
  const lhs = (y * y) % P256_P;
  const x2 = (x * x) % P256_P;
  const x3 = (x2 * x) % P256_P;
  const ax = (P256_A * x) % P256_P;
  const rhs = (x3 + ax + P256_B) % P256_P;
  return lhs === rhs;
}

function isAllZeroBytes(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc |= bytes[i];
  }
  return acc === 0;
}

function directionLabel(role: ParticipantRole): string {
  return role === 'host' ? 'host-to-guest' : 'guest-to-host';
}

function directionId(role: ParticipantRole): number {
  return role === 'host' ? HOST_DIR_ID : GUEST_DIR_ID;
}

function buildDeterministicIv(dirId: number, seq: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setUint32(0, dirId, false);
  view.setBigUint64(4, BigInt(seq), false);
  return iv;
}

function buildAad(
  channel: ChannelKind,
  roomCode: string,
  roomSessionId: string,
  epoch: number,
  senderRole: ParticipantRole,
  senderId: string,
  seq: number,
): Uint8Array<ArrayBuffer> {
  return encodeUtf8(
    `pulso-v2|${channel}|${roomCode}|${roomSessionId}|epoch:${epoch}|${directionLabel(senderRole)}|${senderId}|${seq}`,
  );
}

function formatSasCode(bytes: Uint8Array): string {
  const hex = Array.from(bytes.subarray(0, 6), (b) =>
    b.toString(16).toUpperCase().padStart(2, '0'),
  ).join('');
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

function getSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is unavailable in this context');
  }
  return subtle;
}

function copyValidatedSecretKey(secretKey: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (secretKey instanceof Uint8Array) {
    if (secretKey.byteLength !== INVITE_SECRET_BYTES) {
      throw new Error('Invite secret must be exactly 32 bytes');
    }
    return new Uint8Array(secretKey);
  }
  const decoded = decodeBase64UrlStrict(secretKey, INVITE_SECRET_BYTES);
  if (!decoded) {
    throw new Error('Invite secret must be canonical 32-byte base64url');
  }
  return decoded;
}

function sanitizePublicJwk(jwk: JsonWebKey): JsonWebKey {
  return {
    kty: jwk.kty,
    crv: jwk.crv,
    x: jwk.x,
    y: jwk.y,
    ext: true,
  };
}

function generateMlkem1024Keypair(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const seed = new Uint8Array(MLKEM_SEED_BYTES);
  globalThis.crypto.getRandomValues(seed);
  try {
    return ml_kem1024.keygen(seed);
  } finally {
    seed.fill(0);
  }
}

async function validateAndImportPeerP256Key(
  subtle: SubtleCrypto,
  peerJwk: JsonWebKey,
  localPubRaw?: Uint8Array,
): Promise<{ peerKey: CryptoKey; peerPubRaw: Uint8Array<ArrayBuffer> }> {
  if (!peerJwk || typeof peerJwk !== 'object' || Array.isArray(peerJwk)) {
    throw new Error('Invalid peer ECDH public key JWK');
  }
  if ('d' in peerJwk && peerJwk.d !== undefined) {
    throw new Error('Peer JWK must not contain private coordinate d');
  }
  if (peerJwk.kty !== 'EC' || peerJwk.crv !== 'P-256') {
    throw new Error('Invalid peer ECDH curve or key type');
  }

  const xBytes =
    typeof peerJwk.x === 'string' ? decodeBase64UrlStrict(peerJwk.x, P256_COORD_BYTES) : null;
  const yBytes =
    typeof peerJwk.y === 'string' ? decodeBase64UrlStrict(peerJwk.y, P256_COORD_BYTES) : null;
  try {
    if (!xBytes || !yBytes || !isOnP256Curve(xBytes, yBytes)) {
      throw new Error('Peer P-256 point is not on curve');
    }
  } finally {
    xBytes?.fill(0);
    yBytes?.fill(0);
  }

  const sanitizedJwk = sanitizePublicJwk(peerJwk);

  const peerKey = await subtle.importKey('jwk', sanitizedJwk, ECDH_IMPORT_PARAMS, true, []);
  const peerRawBuf = await subtle.exportKey('raw', peerKey);
  const peerPubRaw = toNativeUint8Array(new Uint8Array(peerRawBuf));

  if (
    peerPubRaw.length !== P256_RAW_BYTES ||
    peerPubRaw[0] !== 0x04 ||
    !isOnP256Curve(peerPubRaw.subarray(1, 33), peerPubRaw.subarray(33, 65))
  ) {
    peerPubRaw.fill(0);
    throw new Error('Peer P-256 raw key failed SEC1 validation');
  }

  if (localPubRaw && constantTimeEqualBytes(peerPubRaw, localPubRaw)) {
    peerPubRaw.fill(0);
    throw new Error('Peer ECDH public key reflection rejected');
  }

  return { peerKey, peerPubRaw };
}

async function computeHybridSecret(params: {
  subtle: SubtleCrypto;
  epoch: number;
  ecdhBytes: Uint8Array;
  mlkemSs: Uint8Array;
  hostPubRaw: Uint8Array;
  guestPubRaw: Uint8Array;
  mlkemEk: Uint8Array;
  mlkemCt: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  const input = concatBytes(
    encodeUtf8('pulso-kem-v2|'),
    params.ecdhBytes,
    params.mlkemSs,
    encodeUtf8(`pulso-pq-combiner-v2|${E2EE_SUITE_V2}`),
    uint32be(params.epoch),
    params.hostPubRaw,
    params.guestPubRaw,
    params.mlkemEk,
    params.mlkemCt,
  );
  try {
    const digest = await params.subtle.digest('SHA-384', input);
    return toNativeUint8Array(new Uint8Array(digest));
  } finally {
    input.fill(0);
  }
}

async function deriveEpochKeys(
  subtle: SubtleCrypto,
  hkdfMaster: CryptoKey,
  salt: Uint8Array<ArrayBuffer>,
  epoch: number,
  role: ParticipantRole,
): Promise<EpochKeys> {
  let mediaRootSeed: Uint8Array<ArrayBuffer> | null = null;
  try {
    const [
      kcKey,
      textHostToGuestKey,
      textGuestToHostKey,
      sigHostToGuestKey,
      sigGuestToHostKey,
      rekeyAuthKey,
      mediaRootBits,
    ] = await Promise.all([
      subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-384', salt, info: encodeUtf8(`pulso-v2|kc|epoch:${epoch}`) },
        hkdfMaster,
        { name: 'HMAC', hash: 'SHA-384', length: 384 },
        false,
        ['sign', 'verify'],
      ),
      subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-384',
          salt,
          info: encodeUtf8(`pulso-v2|text|host-to-guest|epoch:${epoch}`),
        },
        hkdfMaster,
        { name: 'AES-GCM', length: 256 },
        false,
        role === 'host' ? ['encrypt'] : ['decrypt'],
      ),
      subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-384',
          salt,
          info: encodeUtf8(`pulso-v2|text|guest-to-host|epoch:${epoch}`),
        },
        hkdfMaster,
        { name: 'AES-GCM', length: 256 },
        false,
        role === 'guest' ? ['encrypt'] : ['decrypt'],
      ),
      subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-384',
          salt,
          info: encodeUtf8(`pulso-v2|signal|host-to-guest|epoch:${epoch}`),
        },
        hkdfMaster,
        { name: 'AES-GCM', length: 256 },
        false,
        role === 'host' ? ['encrypt'] : ['decrypt'],
      ),
      subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-384',
          salt,
          info: encodeUtf8(`pulso-v2|signal|guest-to-host|epoch:${epoch}`),
        },
        hkdfMaster,
        { name: 'AES-GCM', length: 256 },
        false,
        role === 'guest' ? ['encrypt'] : ['decrypt'],
      ),
      subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-384',
          salt,
          info: encodeUtf8(`pulso-v2|rekey-auth|epoch:${epoch}`),
        },
        hkdfMaster,
        { name: 'HMAC', hash: 'SHA-384', length: 384 },
        false,
        ['sign', 'verify'],
      ),
      subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-384',
          salt,
          info: encodeUtf8(`pulso-v2|media-root|epoch:${epoch}`),
        },
        hkdfMaster,
        384,
      ),
    ]);

    mediaRootSeed = toNativeUint8Array(new Uint8Array(mediaRootBits));
    const mediaRootKey = await subtle.importKey('raw', mediaRootSeed, 'HKDF', false, [
      'deriveKey',
      'deriveBits',
    ]);

    return {
      kcKey,
      textHostToGuestKey,
      textGuestToHostKey,
      sigHostToGuestKey,
      sigGuestToHostKey,
      rekeyAuthKey,
      mediaRootKey,
    };
  } finally {
    mediaRootSeed?.fill(0);
  }
}

async function computeKeyConfirmMac(
  subtle: SubtleCrypto,
  kcKey: CryptoKey,
  signerRole: ParticipantRole,
  epoch: number,
  transcriptHash: Uint8Array,
): Promise<string> {
  const macData = concatBytes(
    encodeUtf8(`pulso-v2|kc|${directionLabel(signerRole)}|epoch:${epoch}|`),
    transcriptHash,
  );
  let macBytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    const mac = await subtle.sign('HMAC', kcKey, macData);
    macBytes = new Uint8Array(mac);
    return encodeBase64Url(macBytes);
  } finally {
    macData.fill(0);
    macBytes?.fill(0);
  }
}

async function verifyKeyConfirmMac(
  subtle: SubtleCrypto,
  kcKey: CryptoKey,
  peerRole: ParticipantRole,
  epoch: number,
  transcriptHash: Uint8Array,
  macTag: string,
): Promise<boolean> {
  const tagBytes = decodeBase64UrlStrict(macTag, HMAC_SHA384_TAG_BYTES);
  if (!tagBytes) return false;
  const macData = concatBytes(
    encodeUtf8(`pulso-v2|kc|${directionLabel(peerRole)}|epoch:${epoch}|`),
    transcriptHash,
  );
  try {
    return await subtle.verify('HMAC', kcKey, tagBytes, macData);
  } finally {
    tagBytes.fill(0);
    macData.fill(0);
  }
}

function buildSasConfirmPayload(
  signerRole: ParticipantRole,
  signerId: string,
  transcriptHash: Uint8Array,
  sasCode: string,
): Uint8Array<ArrayBuffer> {
  return concatBytes(
    encodeUtf8('pulso-v2|sas-confirmed|'),
    u16str(signerRole),
    u16str(signerId),
    transcriptHash,
    encodeUtf8(sasCode),
  );
}

function buildSasRejectPayload(
  signerRole: ParticipantRole,
  signerId: string,
  transcriptHash: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return concatBytes(
    encodeUtf8('pulso-v2|sas-rejected|'),
    u16str(signerRole),
    u16str(signerId),
    transcriptHash,
  );
}

function buildRekeyMsgPayload(
  epoch: number,
  signerRole: ParticipantRole,
  signerId: string,
  transcriptHash: Uint8Array,
  pubRaw: Uint8Array,
  nonceBytes: Uint8Array,
  mlkemBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return concatBytes(
    encodeUtf8('pulso-v2|rekey-msg|'),
    encodeUtf8(E2EE_SUITE_V2),
    uint32be(epoch),
    u16str(signerRole),
    u16str(signerId),
    transcriptHash,
    pubRaw,
    nonceBytes,
    mlkemBytes,
  );
}

function buildRekeySaltInput(
  transcriptHash: Uint8Array,
  epoch: number,
  hostPubRaw: Uint8Array,
  guestPubRaw: Uint8Array,
  hostNonce: Uint8Array,
  guestNonce: Uint8Array,
  mlkemEk: Uint8Array,
  mlkemCt: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return concatBytes(
    transcriptHash,
    uint32be(epoch),
    hostPubRaw,
    guestPubRaw,
    hostNonce,
    guestNonce,
    mlkemEk,
    mlkemCt,
  );
}

async function deriveRekeyEpochMaterial(params: {
  subtle: SubtleCrypto;
  role: ParticipantRole;
  nextEpoch: number;
  transcriptHash: Uint8Array;
  currentRekeyAuthKey: CryptoKey;
  ecdhBytes: Uint8Array;
  mlkemSs: Uint8Array;
  hostPubRaw: Uint8Array;
  guestPubRaw: Uint8Array;
  hostNonce: Uint8Array;
  guestNonce: Uint8Array;
  mlkemEk: Uint8Array;
  mlkemCt: Uint8Array;
}): Promise<{ nextKeys: EpochKeys; keyConfirmMacTag: string }> {
  let ssHybrid: Uint8Array<ArrayBuffer> | null = null;
  let rekeySaltInput: Uint8Array<ArrayBuffer> | null = null;
  let rekeySalt: Uint8Array<ArrayBuffer> | null = null;
  let rekeyChainProof: Uint8Array<ArrayBuffer> | null = null;
  let newIkm: Uint8Array<ArrayBuffer> | null = null;

  try {
    ssHybrid = await computeHybridSecret({
      subtle: params.subtle,
      epoch: params.nextEpoch,
      ecdhBytes: params.ecdhBytes,
      mlkemSs: params.mlkemSs,
      hostPubRaw: params.hostPubRaw,
      guestPubRaw: params.guestPubRaw,
      mlkemEk: params.mlkemEk,
      mlkemCt: params.mlkemCt,
    });

    rekeySaltInput = buildRekeySaltInput(
      params.transcriptHash,
      params.nextEpoch,
      params.hostPubRaw,
      params.guestPubRaw,
      params.hostNonce,
      params.guestNonce,
      params.mlkemEk,
      params.mlkemCt,
    );
    rekeySalt = toNativeUint8Array(
      new Uint8Array(await params.subtle.digest('SHA-384', rekeySaltInput)),
    );
    rekeyChainProof = toNativeUint8Array(
      new Uint8Array(await params.subtle.sign('HMAC', params.currentRekeyAuthKey, rekeySalt)),
    );
    newIkm = concatBytes(ssHybrid, rekeyChainProof);
    const hkdfMaster = await params.subtle.importKey('raw', newIkm, 'HKDF', false, [
      'deriveKey',
      'deriveBits',
    ]);
    const nextKeys = await deriveEpochKeys(
      params.subtle,
      hkdfMaster,
      rekeySalt,
      params.nextEpoch,
      params.role,
    );
    const keyConfirmMacTag = await computeKeyConfirmMac(
      params.subtle,
      nextKeys.kcKey,
      params.role,
      params.nextEpoch,
      params.transcriptHash,
    );
    return { nextKeys, keyConfirmMacTag };
  } finally {
    ssHybrid?.fill(0);
    rekeySaltInput?.fill(0);
    rekeySalt?.fill(0);
    rekeyChainProof?.fill(0);
    newIkm?.fill(0);
  }
}

/**
 * Client-side E2EE v2 session:
 * Hybrid PQ/T ECDH P-256 + ML-KEM-1024 (FIPS 203, pure TS) + SHA-384/HKDF-SHA384/HMAC-SHA384 + AES-256-GCM.
 */
export function createE2eeSession(options: CreateE2eeSessionOptions): E2eeSession {
  if (!isValidRoomCode(options.roomCode)) {
    throw new Error('Invalid roomCode');
  }
  if (typeof options.roomSessionId !== 'string' || options.roomSessionId.length === 0) {
    throw new Error('Invalid roomSessionId');
  }
  if (typeof options.localParticipantId !== 'string' || options.localParticipantId.length === 0) {
    throw new Error('Invalid localParticipantId');
  }
  const maxMessagesPerEpoch = options.maxMessagesPerEpoch ?? MAX_MESSAGES_PER_EPOCH;
  if (
    !Number.isInteger(maxMessagesPerEpoch) ||
    maxMessagesPerEpoch < 1 ||
    maxMessagesPerEpoch > MAX_MESSAGES_PER_EPOCH
  ) {
    throw new Error('Invalid maxMessagesPerEpoch');
  }

  const { role, roomSessionId, localParticipantId } = options;
  const peerRole: ParticipantRole = role === 'host' ? 'guest' : 'host';
  const roomCode = formatRoomCode(options.roomCode);
  let secretKeyBytes: Uint8Array<ArrayBuffer> | null = copyValidatedSecretKey(options.secretKey);

  let keyPair: CryptoKeyPair | null = null;
  let localPublicKeyRaw: Uint8Array<ArrayBuffer> | null = null;
  let localPublicKeyJwk: JsonWebKey | null = null;
  let mlkemEk: Uint8Array | null = null;
  let mlkemDk: Uint8Array | null = null;

  let handshakeStarted = false;
  let handshakeCompleted = false;
  let kcVerified = false;
  let localSasConfirmed = false;
  let peerSasConfirmed = false;
  let destroyed = false;

  let peerParticipantId: string | null = null;
  let transcriptHash: Uint8Array<ArrayBuffer> | null = null;
  let sasCode: string | null = null;
  let sasAuthKey: CryptoKey | null = null;
  let currentEpoch = 0;
  let activeEpochKeys: EpochKeys | null = null;

  let pendingHostRekey: PendingHostRekey | null = null;
  let pendingEpoch: PendingEpoch | null = null;
  const seenRekeyNonces = new Set<string>();

  let textOutgoingSeq = 0;
  let textLastSeenIncomingSeq = 0;
  let sigOutgoingSeq = 0;
  let sigLastSeenIncomingSeq = 0;

  function ensureAlive(): void {
    if (destroyed) {
      throw new Error('E2EE session has been destroyed');
    }
  }

  function clearPendingHostRekey(): void {
    if (!pendingHostRekey) return;
    pendingHostRekey.pubRaw.fill(0);
    pendingHostRekey.nonce.fill(0);
    pendingHostRekey.mlkemEk.fill(0);
    pendingHostRekey.mlkemDk.fill(0);
    pendingHostRekey = null;
  }

  function destroy(): void {
    destroyed = true;
    if (secretKeyBytes) {
      secretKeyBytes.fill(0);
      secretKeyBytes = null;
    }
    if (localPublicKeyRaw) {
      localPublicKeyRaw.fill(0);
      localPublicKeyRaw = null;
    }
    if (mlkemDk) {
      mlkemDk.fill(0);
      mlkemDk = null;
    }
    if (mlkemEk) {
      mlkemEk.fill(0);
      mlkemEk = null;
    }
    if (transcriptHash) {
      transcriptHash.fill(0);
      transcriptHash = null;
    }
    clearPendingHostRekey();
    pendingEpoch = null;
    seenRekeyNonces.clear();
    keyPair = null;
    localPublicKeyJwk = null;
    activeEpochKeys = null;
    sasAuthKey = null;
    sasCode = null;
    peerParticipantId = null;
    kcVerified = false;
    localSasConfirmed = false;
    peerSasConfirmed = false;
    currentEpoch = 0;
    textOutgoingSeq = 0;
    textLastSeenIncomingSeq = 0;
    sigOutgoingSeq = 0;
    sigLastSeenIncomingSeq = 0;
  }

  function isApplicationReadyInternal(): boolean {
    return (
      !destroyed &&
      kcVerified &&
      localSasConfirmed &&
      peerSasConfirmed &&
      activeEpochKeys !== null
    );
  }

  function getChannelKeys(channel: ChannelKind): { encryptKey: CryptoKey; decryptKey: CryptoKey } {
    const keys = activeEpochKeys!;
    if (channel === 'text') {
      return role === 'host'
        ? { encryptKey: keys.textHostToGuestKey, decryptKey: keys.textGuestToHostKey }
        : { encryptKey: keys.textGuestToHostKey, decryptKey: keys.textHostToGuestKey };
    }
    return role === 'host'
      ? { encryptKey: keys.sigHostToGuestKey, decryptKey: keys.sigGuestToHostKey }
      : { encryptKey: keys.sigGuestToHostKey, decryptKey: keys.sigHostToGuestKey };
  }

  async function encryptChannel(
    channel: ChannelKind,
    plaintext: string,
    context: E2eeEncryptContext,
  ): Promise<EncryptedEnvelope> {
    ensureAlive();
    if (!isApplicationReadyInternal()) {
      throw new Error('E2EE session is not ready (SAS verification required)');
    }
    if (
      context.roomCode !== roomCode ||
      context.senderRole !== role ||
      context.senderId !== localParticipantId
    ) {
      throw new Error('Envelope context mismatch');
    }

    const currentSeq = channel === 'text' ? textOutgoingSeq : sigOutgoingSeq;
    if (!Number.isSafeInteger(currentSeq) || currentSeq < 0) {
      destroy();
      throw new Error('E2EE sequence counter integrity violation');
    }
    if (currentSeq >= maxMessagesPerEpoch) {
      throw new E2eeCounterExhaustedError();
    }

    const seq = currentSeq + 1;
    if (channel === 'text') {
      textOutgoingSeq = seq;
    } else {
      sigOutgoingSeq = seq;
    }

    const { encryptKey } = getChannelKeys(channel);
    const iv = buildDeterministicIv(directionId(role), seq);
    const aad = buildAad(channel, roomCode, roomSessionId, currentEpoch, role, context.senderId, seq);
    const plaintextBytes = encodeUtf8(plaintext);
    let cipherBytes: Uint8Array<ArrayBuffer> | null = null;

    try {
      const subtle = getSubtleCrypto();
      const cipherBuf = await subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
        encryptKey,
        plaintextBytes,
      );
      cipherBytes = toNativeUint8Array(new Uint8Array(cipherBuf));
      return {
        version: E2EE_PROTOCOL_VERSION,
        roomCode,
        senderId: context.senderId,
        senderRole: role,
        seq,
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(cipherBytes),
        sentAt: Date.now(),
      };
    } finally {
      plaintextBytes.fill(0);
      cipherBytes?.fill(0);
      iv.fill(0);
      aad.fill(0);
    }
  }

  async function decryptChannel(channel: ChannelKind, envelope: EncryptedEnvelope): Promise<string> {
    ensureAlive();
    if (!isApplicationReadyInternal()) {
      throw new Error('E2EE session is not ready (SAS verification required)');
    }
    if (envelope.version !== E2EE_PROTOCOL_VERSION) {
      throw new Error('Unsupported envelope version');
    }
    if (envelope.roomCode !== roomCode) {
      throw new Error('Room code mismatch');
    }
    if (envelope.senderRole !== peerRole) {
      throw new Error('Invalid sender role for incoming envelope');
    }
    if (!peerParticipantId || envelope.senderId !== peerParticipantId) {
      throw new Error('Envelope senderId mismatch');
    }
    if (
      !Number.isSafeInteger(envelope.seq) ||
      envelope.seq < 1 ||
      envelope.seq > maxMessagesPerEpoch
    ) {
      throw new Error('Invalid envelope sequence number');
    }

    const lastSeen = channel === 'text' ? textLastSeenIncomingSeq : sigLastSeenIncomingSeq;
    if (envelope.seq <= lastSeen) {
      throw new Error('Replay or out-of-order envelope rejected');
    }

    const expectedIv = buildDeterministicIv(directionId(peerRole), envelope.seq);
    if (envelope.iv !== bytesToBase64(expectedIv)) {
      expectedIv.fill(0);
      throw new Error('Envelope IV mismatch');
    }

    const aad = buildAad(
      channel,
      envelope.roomCode,
      roomSessionId,
      currentEpoch,
      peerRole,
      envelope.senderId,
      envelope.seq,
    );
    let cipherBytes: Uint8Array<ArrayBuffer> | null = null;
    let plainBytes: Uint8Array<ArrayBuffer> | null = null;

    try {
      cipherBytes = base64ToBytes(envelope.ciphertext);
      const { decryptKey } = getChannelKeys(channel);
      const subtle = getSubtleCrypto();
      const plainBuf = await subtle.decrypt(
        { name: 'AES-GCM', iv: expectedIv, additionalData: aad, tagLength: 128 },
        decryptKey,
        cipherBytes,
      );
      plainBytes = toNativeUint8Array(new Uint8Array(plainBuf));

      if (channel === 'text') {
        textLastSeenIncomingSeq = envelope.seq;
      } else {
        sigLastSeenIncomingSeq = envelope.seq;
      }

      return decoder.decode(plainBytes);
    } finally {
      cipherBytes?.fill(0);
      plainBytes?.fill(0);
      expectedIv.fill(0);
      aad.fill(0);
    }
  }

  function verifyPeerSasTag(
    buildPayload: (signerRole: ParticipantRole, signerId: string, th: Uint8Array) => Uint8Array<ArrayBuffer>,
    macTag: string,
    senderId?: string,
  ): Promise<boolean> {
    if (destroyed || !kcVerified || !sasAuthKey || !transcriptHash || !peerParticipantId) {
      return Promise.resolve(false);
    }
    if (senderId !== undefined && senderId !== peerParticipantId) {
      return Promise.resolve(false);
    }
    const tagBytes = decodeBase64UrlStrict(macTag, HMAC_SHA384_TAG_BYTES);
    if (!tagBytes) {
      return Promise.resolve(false);
    }
    const payload = buildPayload(peerRole, peerParticipantId, transcriptHash);
    return getSubtleCrypto()
      .verify('HMAC', sasAuthKey, tagBytes, payload)
      .finally(() => {
        tagBytes.fill(0);
        payload.fill(0);
      });
  }

  return {
    async init(): Promise<E2eeInitResult> {
      ensureAlive();
      const subtle = getSubtleCrypto();

      if (!keyPair || !localPublicKeyJwk || !localPublicKeyRaw) {
        const generated = await subtle.generateKey(ECDH_PARAMS, false, ['deriveBits']);
        if (destroyed) {
          throw new Error('E2EE session has been destroyed');
        }
        const rawBuf = await subtle.exportKey('raw', generated.publicKey);
        const exportedJwk = await subtle.exportKey('jwk', generated.publicKey);
        if (destroyed) {
          throw new Error('E2EE session has been destroyed');
        }
        keyPair = generated;
        localPublicKeyRaw = toNativeUint8Array(new Uint8Array(rawBuf));
        localPublicKeyJwk = sanitizePublicJwk(exportedJwk);

        if (role === 'host') {
          const kemPair = generateMlkem1024Keypair();
          mlkemEk = kemPair.publicKey;
          mlkemDk = kemPair.secretKey;
        }
      }

      if (role === 'host') {
        if (!mlkemEk) {
          throw new Error('ML-KEM encapsulation key missing on host');
        }
        return {
          version: E2EE_PROTOCOL_VERSION,
          suite: E2EE_SUITE_V2,
          publicKeyJwk: localPublicKeyJwk,
          mlkemEncapsulationKey: encodeBase64Url(mlkemEk),
        };
      }

      return {
        version: E2EE_PROTOCOL_VERSION,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: localPublicKeyJwk,
      };
    },

    async completeKeyExchange(peer) {
      ensureAlive();
      if (handshakeStarted || handshakeCompleted) {
        throw new Error('Key exchange already started or completed on this E2eeSession');
      }
      handshakeStarted = true;

      let mlkemEncapRand: Uint8Array<ArrayBuffer> | null = null;
      let mlkemSs: Uint8Array | null = null;
      let ecdhBytes: Uint8Array<ArrayBuffer> | null = null;
      let ssHybrid: Uint8Array<ArrayBuffer> | null = null;
      let ikm: Uint8Array<ArrayBuffer> | null = null;
      let salt: Uint8Array<ArrayBuffer> | null = null;
      let sasBits: Uint8Array<ArrayBuffer> | null = null;
      let transcriptV2: Uint8Array<ArrayBuffer> | null = null;
      let peerPubRaw: Uint8Array<ArrayBuffer> | null = null;
      let guestEkBytes: Uint8Array<ArrayBuffer> | null = null;
      let mlkemCtBytes: Uint8Array | null = null;

      try {
        if (peer.suite !== E2EE_SUITE_V2) {
          throw new Error(`Unsupported E2EE suite: ${String(peer.suite)}`);
        }
        if (
          typeof peer.peerParticipantId !== 'string' ||
          peer.peerParticipantId.length === 0 ||
          peer.peerParticipantId === localParticipantId
        ) {
          throw new Error('Invalid peerParticipantId');
        }
        if (!secretKeyBytes) {
          throw new Error('Invite secret missing or already wiped');
        }

        if (!keyPair || !localPublicKeyRaw || !localPublicKeyJwk) {
          await this.init();
        }
        ensureAlive();

        const subtle = getSubtleCrypto();
        const validatedPeer = await validateAndImportPeerP256Key(
          subtle,
          peer.publicKeyJwk,
          localPublicKeyRaw!,
        );
        peerPubRaw = validatedPeer.peerPubRaw;

        let activeMlkemEk: Uint8Array;
        let activeMlkemCt: Uint8Array;

        if (role === 'guest') {
          if (peer.mlkemCiphertext !== undefined || !peer.mlkemEncapsulationKey) {
            throw new Error('Guest requires host mlkemEncapsulationKey');
          }
          guestEkBytes = decodeBase64UrlStrict(peer.mlkemEncapsulationKey, MLKEM1024_EK_BYTES);
          if (!guestEkBytes) {
            throw new Error('Invalid ML-KEM-1024 encapsulation key');
          }
          mlkemEncapRand = new Uint8Array(MLKEM_MSG_RAND_BYTES);
          globalThis.crypto.getRandomValues(mlkemEncapRand);
          const encap = ml_kem1024.encapsulate(guestEkBytes, mlkemEncapRand);
          if (encap.cipherText.length !== MLKEM1024_CT_BYTES || encap.sharedSecret.length !== 32) {
            throw new Error('Invalid ML-KEM-1024 encapsulation output');
          }
          activeMlkemEk = guestEkBytes;
          activeMlkemCt = encap.cipherText;
          mlkemCtBytes = encap.cipherText;
          mlkemSs = encap.sharedSecret;
        } else {
          if (peer.mlkemEncapsulationKey !== undefined || !peer.mlkemCiphertext) {
            throw new Error('Host requires guest mlkemCiphertext');
          }
          if (!mlkemEk || !mlkemDk) {
            throw new Error('Host ML-KEM keypair not initialized');
          }
          const decodedCt = decodeBase64UrlStrict(peer.mlkemCiphertext, MLKEM1024_CT_BYTES);
          if (!decodedCt) {
            throw new Error('Invalid ML-KEM-1024 ciphertext');
          }
          mlkemCtBytes = decodedCt;
          mlkemSs = ml_kem1024.decapsulate(decodedCt, mlkemDk);
          if (mlkemSs.length !== 32) {
            throw new Error('Invalid ML-KEM-1024 shared secret');
          }
          activeMlkemEk = mlkemEk;
          activeMlkemCt = decodedCt;
        }

        const ecdhBuf = await subtle.deriveBits(
          { name: 'ECDH', public: validatedPeer.peerKey },
          keyPair!.privateKey,
          256,
        );
        ecdhBytes = toNativeUint8Array(new Uint8Array(ecdhBuf));
        if (ecdhBytes.length !== 32 || isAllZeroBytes(ecdhBytes)) {
          throw new Error('Derived ECDH shared secret is invalid (all-zero)');
        }

        const hostPubRaw = role === 'host' ? localPublicKeyRaw! : peerPubRaw;
        const guestPubRaw = role === 'guest' ? localPublicKeyRaw! : peerPubRaw;
        const hostParticipantId = role === 'host' ? localParticipantId : peer.peerParticipantId;
        const guestParticipantId = role === 'guest' ? localParticipantId : peer.peerParticipantId;

        ssHybrid = await computeHybridSecret({
          subtle,
          epoch: 0,
          ecdhBytes,
          mlkemSs,
          hostPubRaw,
          guestPubRaw,
          mlkemEk: activeMlkemEk,
          mlkemCt: activeMlkemCt,
        });

        transcriptV2 = concatBytes(
          encodeUtf8('pulso-e2ee-v2'),
          uint16be(E2EE_PROTOCOL_VERSION),
          encodeUtf8(E2EE_SUITE_V2),
          u16str(roomCode),
          u16str(roomSessionId),
          u16str(hostParticipantId),
          u16str(guestParticipantId),
          hostPubRaw,
          guestPubRaw,
          activeMlkemEk,
          activeMlkemCt,
        );
        const transcriptDigest = await subtle.digest('SHA-384', transcriptV2);
        salt = toNativeUint8Array(new Uint8Array(transcriptDigest));
        transcriptHash = new Uint8Array(salt);

        ikm = concatBytes(ssHybrid, secretKeyBytes);
        const hkdfMaster = await subtle.importKey('raw', ikm, 'HKDF', false, [
          'deriveKey',
          'deriveBits',
        ]);

        const [epoch0Keys, derivedSasAuthKey, derivedSasBits] = await Promise.all([
          deriveEpochKeys(subtle, hkdfMaster, salt, 0, role),
          subtle.deriveKey(
            { name: 'HKDF', hash: 'SHA-384', salt, info: encodeUtf8('pulso-v2|sas-auth') },
            hkdfMaster,
            { name: 'HMAC', hash: 'SHA-384', length: 384 },
            false,
            ['sign', 'verify'],
          ),
          subtle.deriveBits(
            { name: 'HKDF', hash: 'SHA-384', salt, info: encodeUtf8('pulso-v2|sas') },
            hkdfMaster,
            48,
          ),
        ]);

        sasBits = toNativeUint8Array(new Uint8Array(derivedSasBits));
        ensureAlive();

        const formattedSas = formatSasCode(sasBits);
        const keyConfirmMacTag = await computeKeyConfirmMac(
          subtle,
          epoch0Keys.kcKey,
          role,
          0,
          transcriptHash,
        );

        activeEpochKeys = epoch0Keys;
        sasAuthKey = derivedSasAuthKey;
        sasCode = formattedSas;
        peerParticipantId = peer.peerParticipantId;
        currentEpoch = 0;
        handshakeCompleted = true;

        if (role === 'guest') {
          return {
            epoch: 0,
            keyConfirmMacTag,
            responseKeyExchange: {
              version: E2EE_PROTOCOL_VERSION,
              suite: E2EE_SUITE_V2,
              publicKeyJwk: localPublicKeyJwk!,
              mlkemCiphertext: encodeBase64Url(activeMlkemCt),
            },
          };
        }

        return {
          epoch: 0,
          keyConfirmMacTag,
        };
      } catch (err) {
        destroy();
        throw err;
      } finally {
        mlkemEncapRand?.fill(0);
        mlkemSs?.fill(0);
        ecdhBytes?.fill(0);
        ssHybrid?.fill(0);
        ikm?.fill(0);
        salt?.fill(0);
        sasBits?.fill(0);
        transcriptV2?.fill(0);
        peerPubRaw?.fill(0);
        guestEkBytes?.fill(0);
        mlkemCtBytes?.fill(0);
        if (mlkemDk) {
          mlkemDk.fill(0);
          mlkemDk = null;
        }
        if (mlkemEk) {
          mlkemEk.fill(0);
          mlkemEk = null;
        }
        if (secretKeyBytes) {
          secretKeyBytes.fill(0);
          secretKeyBytes = null;
        }
      }
    },

    async verifyKeyConfirm(epoch, macTag) {
      ensureAlive();
      const subtle = getSubtleCrypto();

      if (epoch === 0) {
        if (!handshakeCompleted || kcVerified || !activeEpochKeys || !transcriptHash || !sasCode) {
          destroy();
          throw new Error('Key confirmation state invalid');
        }
        const ok = await verifyKeyConfirmMac(
          subtle,
          activeEpochKeys.kcKey,
          peerRole,
          0,
          transcriptHash,
          macTag,
        );
        if (!ok || destroyed) {
          destroy();
          throw new Error('Key confirmation verification failed');
        }
        kcVerified = true;
        return sasCode;
      }

      if (
        !kcVerified ||
        !localSasConfirmed ||
        !peerSasConfirmed ||
        !pendingEpoch ||
        pendingEpoch.epoch !== epoch ||
        !transcriptHash ||
        !sasCode
      ) {
        destroy();
        throw new Error('Rekey key confirmation state invalid');
      }

      const ok = await verifyKeyConfirmMac(
        subtle,
        pendingEpoch.keys.kcKey,
        peerRole,
        epoch,
        transcriptHash,
        macTag,
      );
      if (!ok || destroyed) {
        destroy();
        throw new Error('Rekey key confirmation verification failed');
      }

      currentEpoch = pendingEpoch.epoch;
      activeEpochKeys = pendingEpoch.keys;
      pendingEpoch = null;
      clearPendingHostRekey();
      seenRekeyNonces.clear();
      textOutgoingSeq = 0;
      textLastSeenIncomingSeq = 0;
      sigOutgoingSeq = 0;
      sigLastSeenIncomingSeq = 0;
      return sasCode;
    },

    async confirmLocalSas(): Promise<string> {
      ensureAlive();
      if (!kcVerified || !sasAuthKey || !transcriptHash || !sasCode) {
        throw new Error('Key confirmation must complete before SAS confirmation');
      }
      const subtle = getSubtleCrypto();
      const payload = buildSasConfirmPayload(role, localParticipantId, transcriptHash, sasCode);
      let macBytes: Uint8Array<ArrayBuffer> | null = null;
      try {
        const mac = await subtle.sign('HMAC', sasAuthKey, payload);
        macBytes = new Uint8Array(mac);
        if (destroyed) {
          throw new Error('E2EE session has been destroyed');
        }
        localSasConfirmed = true;
        return encodeBase64Url(macBytes);
      } finally {
        payload.fill(0);
        macBytes?.fill(0);
      }
    },

    async verifyPeerSasConfirm(macTag: string, senderId?: string): Promise<boolean> {
      if (!sasCode) {
        return false;
      }
      const expectedSas = sasCode;
      const valid = await verifyPeerSasTag(
        (signerRole, signerId, th) => buildSasConfirmPayload(signerRole, signerId, th, expectedSas),
        macTag,
        senderId,
      );
      if (valid && !destroyed) {
        peerSasConfirmed = true;
      }
      return valid && !destroyed;
    },

    async rejectLocalSas(): Promise<string | undefined> {
      if (destroyed || !sasAuthKey || !transcriptHash) {
        destroy();
        return undefined;
      }
      const payload = buildSasRejectPayload(role, localParticipantId, transcriptHash);
      let macBytes: Uint8Array<ArrayBuffer> | null = null;
      try {
        const mac = await getSubtleCrypto().sign('HMAC', sasAuthKey, payload);
        macBytes = new Uint8Array(mac);
        return encodeBase64Url(macBytes);
      } catch {
        return undefined;
      } finally {
        payload.fill(0);
        macBytes?.fill(0);
        destroy();
      }
    },

    async verifyPeerSasReject(macTag: string, senderId?: string): Promise<boolean> {
      return verifyPeerSasTag(buildSasRejectPayload, macTag, senderId);
    },

    async initiateRekey(): Promise<RekeyExchangeMessage> {
      ensureAlive();
      if (role !== 'host') {
        throw new Error('Only host can initiate re-key exchange');
      }
      if (!isApplicationReadyInternal() || !transcriptHash || !activeEpochKeys) {
        throw new Error('Cannot re-key before SAS verification');
      }

      clearPendingHostRekey();
      const nextEpoch = currentEpoch + 1;
      const subtle = getSubtleCrypto();

      const ecdhKeyPair = await subtle.generateKey(ECDH_PARAMS, false, ['deriveBits']);
      ensureAlive();
      const rawBuf = await subtle.exportKey('raw', ecdhKeyPair.publicKey);
      const jwk = await subtle.exportKey('jwk', ecdhKeyPair.publicKey);
      ensureAlive();

      const pubRaw = toNativeUint8Array(new Uint8Array(rawBuf));
      const publicKeyJwk = sanitizePublicJwk(jwk);
      const nonce = new Uint8Array(REKEY_NONCE_BYTES);
      globalThis.crypto.getRandomValues(nonce);

      const kemPair = generateMlkem1024Keypair();
      const kemEk = kemPair.publicKey;
      const kemDk = kemPair.secretKey;

      const authPayload = buildRekeyMsgPayload(
        nextEpoch,
        'host',
        localParticipantId,
        transcriptHash,
        pubRaw,
        nonce,
        kemEk,
      );
      let macBytes: Uint8Array<ArrayBuffer> | null = null;
      try {
        const mac = await subtle.sign('HMAC', activeEpochKeys.rekeyAuthKey, authPayload);
        macBytes = new Uint8Array(mac);
        const authTag = encodeBase64Url(macBytes);

        pendingHostRekey = {
          epoch: nextEpoch,
          ecdhKeyPair,
          pubRaw,
          nonce,
          mlkemEk: kemEk,
          mlkemDk: kemDk,
        };

        return {
          version: E2EE_PROTOCOL_VERSION,
          suite: E2EE_SUITE_V2,
          epoch: nextEpoch,
          rekeyNonce: encodeBase64Url(nonce),
          publicKeyJwk,
          mlkemEncapsulationKey: encodeBase64Url(kemEk),
          authTag,
        };
      } catch (err) {
        pubRaw.fill(0);
        nonce.fill(0);
        kemEk.fill(0);
        kemDk.fill(0);
        throw err;
      } finally {
        authPayload.fill(0);
        macBytes?.fill(0);
      }
    },

    async respondToRekey(peerRekey: PeerRekeyExchangeInput): Promise<RekeyResponseResult> {
      ensureAlive();
      if (role !== 'guest') {
        throw new Error('Only guest responds to host re-key initiation');
      }
      if (!isApplicationReadyInternal() || !transcriptHash || !activeEpochKeys || !peerParticipantId) {
        destroy();
        throw new Error('Cannot respond to re-key without verified session');
      }

      const nextEpoch = currentEpoch + 1;
      let hostPubRaw: Uint8Array<ArrayBuffer> | null = null;
      let guestPubRaw: Uint8Array<ArrayBuffer> | null = null;
      let hostNonceBytes: Uint8Array<ArrayBuffer> | null = null;
      let guestNonceBytes: Uint8Array<ArrayBuffer> | null = null;
      let hostMlkemEk: Uint8Array<ArrayBuffer> | null = null;
      let mlkemEncapRand: Uint8Array<ArrayBuffer> | null = null;
      let mlkemSs: Uint8Array | null = null;
      let mlkemCt: Uint8Array | null = null;
      let ecdhBytes: Uint8Array<ArrayBuffer> | null = null;
      let authPayload: Uint8Array<ArrayBuffer> | null = null;
      let guestAuthPayload: Uint8Array<ArrayBuffer> | null = null;
      let authTagBytes: Uint8Array<ArrayBuffer> | null = null;
      let guestMacBytes: Uint8Array<ArrayBuffer> | null = null;

      try {
        if (peerRekey.suite !== E2EE_SUITE_V2 || peerRekey.epoch !== nextEpoch) {
          throw new Error('Invalid re-key suite or epoch');
        }
        if (peerRekey.senderId !== undefined && peerRekey.senderId !== peerParticipantId) {
          throw new Error('Re-key senderId mismatch');
        }
        if (peerRekey.mlkemCiphertext !== undefined || !peerRekey.mlkemEncapsulationKey) {
          throw new Error('Guest re-key requires host mlkemEncapsulationKey');
        }
        if (seenRekeyNonces.has(peerRekey.rekeyNonce)) {
          throw new Error('Replayed rekeyNonce rejected');
        }

        hostNonceBytes = decodeBase64UrlStrict(peerRekey.rekeyNonce, REKEY_NONCE_BYTES);
        hostMlkemEk = decodeBase64UrlStrict(peerRekey.mlkemEncapsulationKey, MLKEM1024_EK_BYTES);
        authTagBytes = decodeBase64UrlStrict(peerRekey.authTag, HMAC_SHA384_TAG_BYTES);
        if (!hostNonceBytes || !hostMlkemEk || !authTagBytes) {
          throw new Error('Malformed re-key fields');
        }

        const subtle = getSubtleCrypto();
        const validatedHostKey = await validateAndImportPeerP256Key(
          subtle,
          peerRekey.publicKeyJwk,
        );
        hostPubRaw = validatedHostKey.peerPubRaw;

        authPayload = buildRekeyMsgPayload(
          nextEpoch,
          'host',
          peerParticipantId,
          transcriptHash,
          hostPubRaw,
          hostNonceBytes,
          hostMlkemEk,
        );
        const authOk = await subtle.verify(
          'HMAC',
          activeEpochKeys.rekeyAuthKey,
          authTagBytes,
          authPayload,
        );
        if (!authOk) {
          throw new Error('Re-key authentication tag invalid');
        }
        seenRekeyNonces.add(peerRekey.rekeyNonce);

        const guestKeyPair = await subtle.generateKey(ECDH_PARAMS, false, ['deriveBits']);
        ensureAlive();
        const guestRawBuf = await subtle.exportKey('raw', guestKeyPair.publicKey);
        const guestJwk = await subtle.exportKey('jwk', guestKeyPair.publicKey);
        guestPubRaw = toNativeUint8Array(new Uint8Array(guestRawBuf));

        if (constantTimeEqualBytes(guestPubRaw, hostPubRaw)) {
          throw new Error('Re-key ECDH key reflection rejected');
        }

        const guestPublicKeyJwk = sanitizePublicJwk(guestJwk);

        guestNonceBytes = new Uint8Array(REKEY_NONCE_BYTES);
        globalThis.crypto.getRandomValues(guestNonceBytes);

        mlkemEncapRand = new Uint8Array(MLKEM_MSG_RAND_BYTES);
        globalThis.crypto.getRandomValues(mlkemEncapRand);
        const encap = ml_kem1024.encapsulate(hostMlkemEk, mlkemEncapRand);
        if (encap.cipherText.length !== MLKEM1024_CT_BYTES || encap.sharedSecret.length !== 32) {
          throw new Error('Invalid ML-KEM-1024 re-key encapsulation output');
        }
        mlkemCt = encap.cipherText;
        mlkemSs = encap.sharedSecret;

        const ecdhBuf = await subtle.deriveBits(
          { name: 'ECDH', public: validatedHostKey.peerKey },
          guestKeyPair.privateKey,
          256,
        );
        ecdhBytes = toNativeUint8Array(new Uint8Array(ecdhBuf));
        if (ecdhBytes.length !== 32 || isAllZeroBytes(ecdhBytes)) {
          throw new Error('Derived re-key ECDH secret is invalid');
        }

        const { nextKeys, keyConfirmMacTag } = await deriveRekeyEpochMaterial({
          subtle,
          role,
          nextEpoch,
          transcriptHash,
          currentRekeyAuthKey: activeEpochKeys.rekeyAuthKey,
          ecdhBytes,
          mlkemSs,
          hostPubRaw,
          guestPubRaw,
          hostNonce: hostNonceBytes,
          guestNonce: guestNonceBytes,
          mlkemEk: hostMlkemEk,
          mlkemCt,
        });

        guestAuthPayload = buildRekeyMsgPayload(
          nextEpoch,
          'guest',
          localParticipantId,
          transcriptHash,
          guestPubRaw,
          guestNonceBytes,
          mlkemCt,
        );
        guestMacBytes = toNativeUint8Array(
          new Uint8Array(await subtle.sign('HMAC', activeEpochKeys.rekeyAuthKey, guestAuthPayload)),
        );
        ensureAlive();

        pendingEpoch = { epoch: nextEpoch, keys: nextKeys };

        return {
          epoch: nextEpoch,
          keyConfirmMacTag,
          responseRekeyExchange: {
            version: E2EE_PROTOCOL_VERSION,
            suite: E2EE_SUITE_V2,
            epoch: nextEpoch,
            rekeyNonce: encodeBase64Url(guestNonceBytes),
            publicKeyJwk: guestPublicKeyJwk,
            mlkemCiphertext: encodeBase64Url(mlkemCt),
            authTag: encodeBase64Url(guestMacBytes),
          },
        };
      } catch (err) {
        destroy();
        throw err;
      } finally {
        hostPubRaw?.fill(0);
        guestPubRaw?.fill(0);
        hostNonceBytes?.fill(0);
        guestNonceBytes?.fill(0);
        hostMlkemEk?.fill(0);
        mlkemEncapRand?.fill(0);
        mlkemSs?.fill(0);
        mlkemCt?.fill(0);
        ecdhBytes?.fill(0);
        authPayload?.fill(0);
        guestAuthPayload?.fill(0);
        authTagBytes?.fill(0);
        guestMacBytes?.fill(0);
      }
    },

    async completeRekey(peerRekey: PeerRekeyExchangeInput): Promise<RekeyCompletionResult> {
      ensureAlive();
      if (role !== 'host') {
        throw new Error('Only host completes re-key');
      }
      if (
        !isApplicationReadyInternal() ||
        !pendingHostRekey ||
        !transcriptHash ||
        !activeEpochKeys ||
        !peerParticipantId
      ) {
        destroy();
        throw new Error('Host has no pending re-key state');
      }

      const activePending = pendingHostRekey;
      const nextEpoch = activePending.epoch;

      let guestPubRaw: Uint8Array<ArrayBuffer> | null = null;
      let guestNonceBytes: Uint8Array<ArrayBuffer> | null = null;
      let guestCtBytes: Uint8Array<ArrayBuffer> | null = null;
      let authTagBytes: Uint8Array<ArrayBuffer> | null = null;
      let authPayload: Uint8Array<ArrayBuffer> | null = null;
      let mlkemSs: Uint8Array | null = null;
      let ecdhBytes: Uint8Array<ArrayBuffer> | null = null;

      try {
        if (peerRekey.suite !== E2EE_SUITE_V2 || peerRekey.epoch !== nextEpoch) {
          throw new Error('Invalid re-key suite or epoch');
        }
        if (peerRekey.senderId !== undefined && peerRekey.senderId !== peerParticipantId) {
          throw new Error('Re-key senderId mismatch');
        }
        if (peerRekey.mlkemEncapsulationKey !== undefined || !peerRekey.mlkemCiphertext) {
          throw new Error('Host re-key requires guest mlkemCiphertext');
        }
        if (seenRekeyNonces.has(peerRekey.rekeyNonce)) {
          throw new Error('Replayed rekeyNonce rejected');
        }

        guestNonceBytes = decodeBase64UrlStrict(peerRekey.rekeyNonce, REKEY_NONCE_BYTES);
        guestCtBytes = decodeBase64UrlStrict(peerRekey.mlkemCiphertext, MLKEM1024_CT_BYTES);
        authTagBytes = decodeBase64UrlStrict(peerRekey.authTag, HMAC_SHA384_TAG_BYTES);
        if (!guestNonceBytes || !guestCtBytes || !authTagBytes) {
          throw new Error('Malformed guest re-key fields');
        }

        const subtle = getSubtleCrypto();
        const validatedGuestKey = await validateAndImportPeerP256Key(
          subtle,
          peerRekey.publicKeyJwk,
          activePending.pubRaw,
        );
        guestPubRaw = validatedGuestKey.peerPubRaw;

        authPayload = buildRekeyMsgPayload(
          nextEpoch,
          'guest',
          peerParticipantId,
          transcriptHash,
          guestPubRaw,
          guestNonceBytes,
          guestCtBytes,
        );
        const authOk = await subtle.verify(
          'HMAC',
          activeEpochKeys.rekeyAuthKey,
          authTagBytes,
          authPayload,
        );
        if (!authOk) {
          throw new Error('Guest re-key authentication tag invalid');
        }
        seenRekeyNonces.add(peerRekey.rekeyNonce);

        mlkemSs = ml_kem1024.decapsulate(guestCtBytes, activePending.mlkemDk);
        if (mlkemSs.length !== 32) {
          throw new Error('Invalid ML-KEM-1024 decapsulated secret');
        }

        const ecdhBuf = await subtle.deriveBits(
          { name: 'ECDH', public: validatedGuestKey.peerKey },
          activePending.ecdhKeyPair.privateKey,
          256,
        );
        ecdhBytes = toNativeUint8Array(new Uint8Array(ecdhBuf));
        if (ecdhBytes.length !== 32 || isAllZeroBytes(ecdhBytes)) {
          throw new Error('Derived re-key ECDH secret is invalid');
        }

        const { nextKeys, keyConfirmMacTag } = await deriveRekeyEpochMaterial({
          subtle,
          role,
          nextEpoch,
          transcriptHash,
          currentRekeyAuthKey: activeEpochKeys.rekeyAuthKey,
          ecdhBytes,
          mlkemSs,
          hostPubRaw: activePending.pubRaw,
          guestPubRaw,
          hostNonce: activePending.nonce,
          guestNonce: guestNonceBytes,
          mlkemEk: activePending.mlkemEk,
          mlkemCt: guestCtBytes,
        });
        ensureAlive();

        pendingEpoch = { epoch: nextEpoch, keys: nextKeys };

        return {
          epoch: nextEpoch,
          keyConfirmMacTag,
        };
      } catch (err) {
        destroy();
        throw err;
      } finally {
        clearPendingHostRekey();
        guestPubRaw?.fill(0);
        guestNonceBytes?.fill(0);
        guestCtBytes?.fill(0);
        authTagBytes?.fill(0);
        authPayload?.fill(0);
        mlkemSs?.fill(0);
        ecdhBytes?.fill(0);
      }
    },

    isKeyConfirmed(): boolean {
      return !destroyed && kcVerified;
    },

    isSasVerified(): boolean {
      return !destroyed && kcVerified && localSasConfirmed && peerSasConfirmed;
    },

    isApplicationReady(): boolean {
      return isApplicationReadyInternal();
    },

    isReady(): boolean {
      return isApplicationReadyInternal();
    },

    isRekeyPending(): boolean {
      return !destroyed && (pendingHostRekey !== null || pendingEpoch !== null);
    },

    needsRekey(): boolean {
      return (
        !destroyed &&
        isApplicationReadyInternal() &&
        (textOutgoingSeq >= maxMessagesPerEpoch || sigOutgoingSeq >= maxMessagesPerEpoch)
      );
    },

    getEpoch(): number {
      return currentEpoch;
    },

    getSuite() {
      return E2EE_SUITE_V2;
    },

    getSasCode(): string | null {
      return !destroyed && kcVerified ? sasCode : null;
    },

    getPeerParticipantId(): string | null {
      return destroyed ? null : peerParticipantId;
    },

    getMediaRootKey(): CryptoKey | null {
      return isApplicationReadyInternal() && activeEpochKeys
        ? activeEpochKeys.mediaRootKey
        : null;
    },

    encrypt(plaintext: string, context: E2eeEncryptContext): Promise<EncryptedEnvelope> {
      return encryptChannel('text', plaintext, context);
    },

    decrypt(envelope: EncryptedEnvelope): Promise<string> {
      return decryptChannel('text', envelope);
    },

    encryptSignal(plaintext: string, context: E2eeEncryptContext): Promise<EncryptedEnvelope> {
      return encryptChannel('signal', plaintext, context);
    },

    decryptSignal(envelope: EncryptedEnvelope): Promise<string> {
      return decryptChannel('signal', envelope);
    },

    destroy,
  };
}
