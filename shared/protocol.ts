import {
  CHALLENGE_NONCE_BYTES,
  HMAC_SHA384_TAG_BYTES,
  JOIN_AUTH_KEY_BYTES,
  JOIN_PROOF_BYTES,
  MLKEM1024_CT_BYTES,
  MLKEM1024_EK_BYTES,
  P256_COORD_BYTES,
  REKEY_NONCE_BYTES,
  ROOM_SESSION_ID_BYTES,
  SESSION_TOKEN_BYTES,
  isValidBase64UrlBytes,
} from './joinAuth';
import { normalizeOnionAddress } from './onionAddress';
import { formatRoomCode, isValidRoomCode } from './roomCode';

export const WS_PROTOCOL_VERSION = 2 as const;
export const E2EE_SUITE_V2 = 'P256-MLKEM1024' as const;
export type E2eeSuite = typeof E2EE_SUITE_V2;

const MAX_DISPLAY_NAME_INPUT_LENGTH = 64;
const MAX_ROOM_INACTIVITY_MS = 24 * 60 * 60 * 1000;
const MAX_EPOCH = 1_000_000;
const MAX_AES_GCM_SEQ = 2_147_483_647;
const MAX_ENVELOPE_CIPHERTEXT_LENGTH = 65_536;

export type RoomMode = 'normal' | 'tor';

export type ParticipantRole = 'host' | 'guest';

export interface Participant {
  id: string;
  displayName: string;
  role: ParticipantRole;
  online: boolean;
  videoEnabled?: boolean;
}

/**
 * Encrypted envelope transmitted over the WebSocket relay.
 * Intentionally omits plaintext displayName to minimize relay-observable metadata.
 */
export interface WireEncryptedEnvelope {
  version: number;
  roomCode: string;
  senderId: string;
  senderRole: ParticipantRole;
  seq: number;
  iv: string;
  ciphertext: string;
  sentAt: number;
}

export type RoomErrorCode =
  | 'invalid_code'
  | 'invalid_invite'
  | 'room_not_found'
  | 'room_full'
  | 'room_expired'
  | 'tor_video_blocked'
  | 'rate_limited'
  | 'payload_too_large'
  | 'server_at_capacity'
  | 'transport_error';

export type CallSignalType = 'offer' | 'answer' | 'ice' | 'media_state' | 'hangup';

export interface CallSignal {
  type: CallSignalType;
  fromId: string;
  callId?: string;
  dtlsFingerprints?: string[];
  payload?: unknown;
}

export type TurnProvider = 'cloudflare' | 'metered' | 'expressturn';

const TURN_PROVIDERS = new Set<TurnProvider>(['cloudflare', 'metered', 'expressturn']);

export interface RuntimeInfo {
  runtimeMode: 'normal' | 'tor';
  onionAddress?: string;
  torStatus?: 'bootstrapping' | 'ready' | 'error';
  publicOrigin?: string;
  tunnelActive?: boolean;
  tunnelProvider?: 'cloudflare';
  turnConfigured?: boolean;
  turnProvider?: TurnProvider;
}

/**
 * Validates and normalizes an HTTP/HTTPS origin string, returning `undefined` otherwise.
 */
export function sanitizeHttpOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin !== 'null'
    ) {
      return parsed.origin;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Normalizes an untrusted or partial runtime discovery payload into a safe RuntimeInfo object.
 */
export function sanitizeRuntimeInfo(info: unknown): RuntimeInfo {
  if (!info || typeof info !== 'object') {
    return { runtimeMode: 'normal' };
  }
  const obj = info as Record<string, unknown>;
  const sanitized: RuntimeInfo = {
    runtimeMode: obj.runtimeMode === 'tor' ? 'tor' : 'normal',
  };
  if (typeof obj.onionAddress === 'string') {
    const normalizedOnion = normalizeOnionAddress(obj.onionAddress);
    if (normalizedOnion) {
      sanitized.onionAddress = normalizedOnion;
    }
  }
  if (
    obj.torStatus === 'bootstrapping' ||
    obj.torStatus === 'ready' ||
    obj.torStatus === 'error'
  ) {
    sanitized.torStatus = obj.torStatus;
  }
  const publicOrigin = sanitizeHttpOrigin(obj.publicOrigin);
  if (publicOrigin) {
    sanitized.publicOrigin = publicOrigin;
  }
  if (typeof obj.tunnelActive === 'boolean') {
    sanitized.tunnelActive = obj.tunnelActive;
  }
  if (obj.tunnelProvider === 'cloudflare') {
    sanitized.tunnelProvider = 'cloudflare';
  }
  if (sanitized.runtimeMode === 'normal' && typeof obj.turnConfigured === 'boolean') {
    sanitized.turnConfigured = obj.turnConfigured;
  }
  if (
    sanitized.runtimeMode === 'normal' &&
    sanitized.turnConfigured === true &&
    typeof obj.turnProvider === 'string' &&
    TURN_PROVIDERS.has(obj.turnProvider as TurnProvider)
  ) {
    sanitized.turnProvider = obj.turnProvider as TurnProvider;
  }
  return sanitized;
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type RoomExpiryReason = 'inactivity' | 'hard_ttl' | 'host_left' | 'grace_timeout';

/**
 * Structural subset of Web Crypto JsonWebKey compatible with both Node and DOM TypeScript libs.
 */
export interface PublicKeyJwk {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  ext?: boolean;
  key_ops?: string[];
  alg?: string;
  use?: string;
}

export type ClientWsMessage =
  | {
      type: 'create_room';
      version: typeof WS_PROTOCOL_VERSION;
      roomCode: string;
      displayName: string;
      mode: RoomMode;
      joinAuthKey: string;
      onionAddress?: string;
      inactivityDurationMs?: number;
    }
  | {
      type: 'join_init';
      version: typeof WS_PROTOCOL_VERSION;
      roomCode: string;
    }
  | {
      type: 'join_room';
      version: typeof WS_PROTOCOL_VERSION;
      roomCode: string;
      roomSessionId: string;
      displayName: string;
      joinProof: string;
    }
  | {
      type: 'reconnect_room';
      version: typeof WS_PROTOCOL_VERSION;
      roomCode: string;
      sessionToken: string;
    }
  | {
      type: 'leave_room';
      version: typeof WS_PROTOCOL_VERSION;
    }
  | {
      type: 'encrypted_message';
      version: typeof WS_PROTOCOL_VERSION;
      envelope: WireEncryptedEnvelope;
    }
  | {
      type: 'key_exchange';
      version: typeof WS_PROTOCOL_VERSION;
      suite: E2eeSuite;
      publicKeyJwk: PublicKeyJwk;
      mlkemEncapsulationKey?: string;
      mlkemCiphertext?: string;
    }
  | {
      type: 'key_confirm';
      version: typeof WS_PROTOCOL_VERSION;
      epoch: number;
      macTag: string;
    }
  | {
      type: 'sas_confirm';
      version: typeof WS_PROTOCOL_VERSION;
      macTag: string;
    }
  | {
      type: 'sas_reject';
      version: typeof WS_PROTOCOL_VERSION;
      macTag?: string;
    }
  | {
      type: 'rekey_exchange';
      version: typeof WS_PROTOCOL_VERSION;
      suite: E2eeSuite;
      epoch: number;
      rekeyNonce: string;
      publicKeyJwk: PublicKeyJwk;
      mlkemEncapsulationKey?: string;
      mlkemCiphertext?: string;
      authTag: string;
    }
  | {
      type: 'typing';
      version: typeof WS_PROTOCOL_VERSION;
      isTyping: boolean;
    }
  | {
      type: 'call_signal';
      version: typeof WS_PROTOCOL_VERSION;
      envelope: WireEncryptedEnvelope;
    }
  | {
      type: 'notify_activity';
      version: typeof WS_PROTOCOL_VERSION;
    };

export type ServerWsMessage =
  | {
      type: 'join_challenge';
      version: typeof WS_PROTOCOL_VERSION;
      roomCode: string;
      roomSessionId: string;
      challengeNonce: string;
      expiresAt: number;
    }
  | {
      type: 'room_joined';
      version: typeof WS_PROTOCOL_VERSION;
      roomCode: string;
      roomSessionId: string;
      participant: Participant;
      participants: Participant[];
      mode: RoomMode;
      onionAddress?: string;
      expiresAt: number;
      sessionToken?: string;
      iceServers?: IceServerConfig[];
    }
  | {
      type: 'participant_joined';
      version: typeof WS_PROTOCOL_VERSION;
      participant: Participant;
      participants: Participant[];
    }
  | {
      type: 'participant_left';
      version: typeof WS_PROTOCOL_VERSION;
      participantId: string;
      participants: Participant[];
    }
  | {
      type: 'encrypted_message';
      version: typeof WS_PROTOCOL_VERSION;
      envelope: WireEncryptedEnvelope;
    }
  | {
      type: 'key_exchange';
      version: typeof WS_PROTOCOL_VERSION;
      senderId: string;
      suite: E2eeSuite;
      publicKeyJwk: PublicKeyJwk;
      mlkemEncapsulationKey?: string;
      mlkemCiphertext?: string;
    }
  | {
      type: 'key_confirm';
      version: typeof WS_PROTOCOL_VERSION;
      senderId: string;
      epoch: number;
      macTag: string;
    }
  | {
      type: 'sas_confirm';
      version: typeof WS_PROTOCOL_VERSION;
      senderId: string;
      macTag: string;
    }
  | {
      type: 'sas_reject';
      version: typeof WS_PROTOCOL_VERSION;
      senderId: string;
      macTag?: string;
    }
  | {
      type: 'rekey_exchange';
      version: typeof WS_PROTOCOL_VERSION;
      senderId: string;
      suite: E2eeSuite;
      epoch: number;
      rekeyNonce: string;
      publicKeyJwk: PublicKeyJwk;
      mlkemEncapsulationKey?: string;
      mlkemCiphertext?: string;
      authTag: string;
    }
  | {
      type: 'typing';
      version: typeof WS_PROTOCOL_VERSION;
      participantId: string;
      isTyping: boolean;
    }
  | {
      type: 'call_signal';
      version: typeof WS_PROTOCOL_VERSION;
      envelope: WireEncryptedEnvelope;
    }
  | {
      type: 'activity_reset';
      version: typeof WS_PROTOCOL_VERSION;
      expiresAt: number;
    }
  | {
      type: 'room_expired';
      version: typeof WS_PROTOCOL_VERSION;
      reason?: RoomExpiryReason;
    }
  | {
      type: 'room_error';
      version: typeof WS_PROTOCOL_VERSION;
      code: RoomErrorCode;
      message?: string;
    }
  | {
      type: 'reconnecting';
      version: typeof WS_PROTOCOL_VERSION;
      participantId?: string;
    }
  | {
      type: 'reconnected';
      version: typeof WS_PROTOCOL_VERSION;
      roomCode: string;
      roomSessionId: string;
      participant: Participant;
      participants: Participant[];
      mode: RoomMode;
      onionAddress?: string;
      expiresAt: number;
      sessionToken: string;
      iceServers?: IceServerConfig[];
    }
  | {
      type: 'participant_reconnected';
      version: typeof WS_PROTOCOL_VERSION;
      participant: Participant;
      participants: Participant[];
    };

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const JWK_KEYS = new Set(['kty', 'crv', 'x', 'y', 'ext', 'key_ops', 'alg', 'use']);
const ENVELOPE_KEYS = new Set([
  'version',
  'roomCode',
  'senderId',
  'senderRole',
  'seq',
  'iv',
  'ciphertext',
  'sentAt',
]);
const PARTICIPANT_KEYS = new Set(['id', 'displayName', 'role', 'online', 'videoEnabled']);
const ICE_SERVER_KEYS = new Set(['urls', 'username', 'credential']);

const CLIENT_KEYS = {
  create_room: new Set([
    'type',
    'version',
    'roomCode',
    'displayName',
    'mode',
    'joinAuthKey',
    'onionAddress',
    'inactivityDurationMs',
  ]),
  join_init: new Set(['type', 'version', 'roomCode']),
  join_room: new Set([
    'type',
    'version',
    'roomCode',
    'roomSessionId',
    'displayName',
    'joinProof',
  ]),
  reconnect_room: new Set(['type', 'version', 'roomCode', 'sessionToken']),
  leave_room: new Set(['type', 'version']),
  encrypted_message: new Set(['type', 'version', 'envelope']),
  key_exchange: new Set([
    'type',
    'version',
    'suite',
    'publicKeyJwk',
    'mlkemEncapsulationKey',
    'mlkemCiphertext',
  ]),
  key_confirm: new Set(['type', 'version', 'epoch', 'macTag']),
  sas_confirm: new Set(['type', 'version', 'macTag']),
  sas_reject: new Set(['type', 'version', 'macTag']),
  rekey_exchange: new Set([
    'type',
    'version',
    'suite',
    'epoch',
    'rekeyNonce',
    'publicKeyJwk',
    'mlkemEncapsulationKey',
    'mlkemCiphertext',
    'authTag',
  ]),
  typing: new Set(['type', 'version', 'isTyping']),
  call_signal: new Set(['type', 'version', 'envelope']),
  notify_activity: new Set(['type', 'version']),
} as const;

const SERVER_KEYS = {
  join_challenge: new Set([
    'type',
    'version',
    'roomCode',
    'roomSessionId',
    'challengeNonce',
    'expiresAt',
  ]),
  room_joined: new Set([
    'type',
    'version',
    'roomCode',
    'roomSessionId',
    'participant',
    'participants',
    'mode',
    'onionAddress',
    'expiresAt',
    'sessionToken',
    'iceServers',
  ]),
  participant_joined: new Set(['type', 'version', 'participant', 'participants']),
  participant_left: new Set(['type', 'version', 'participantId', 'participants']),
  encrypted_message: new Set(['type', 'version', 'envelope']),
  key_exchange: new Set([
    'type',
    'version',
    'senderId',
    'suite',
    'publicKeyJwk',
    'mlkemEncapsulationKey',
    'mlkemCiphertext',
  ]),
  key_confirm: new Set(['type', 'version', 'senderId', 'epoch', 'macTag']),
  sas_confirm: new Set(['type', 'version', 'senderId', 'macTag']),
  sas_reject: new Set(['type', 'version', 'senderId', 'macTag']),
  rekey_exchange: new Set([
    'type',
    'version',
    'senderId',
    'suite',
    'epoch',
    'rekeyNonce',
    'publicKeyJwk',
    'mlkemEncapsulationKey',
    'mlkemCiphertext',
    'authTag',
  ]),
  typing: new Set(['type', 'version', 'participantId', 'isTyping']),
  call_signal: new Set(['type', 'version', 'envelope']),
  activity_reset: new Set(['type', 'version', 'expiresAt']),
  room_expired: new Set(['type', 'version', 'reason']),
  room_error: new Set(['type', 'version', 'code', 'message']),
  reconnecting: new Set(['type', 'version', 'participantId']),
  reconnected: new Set([
    'type',
    'version',
    'roomCode',
    'roomSessionId',
    'participant',
    'participants',
    'mode',
    'onionAddress',
    'expiresAt',
    'sessionToken',
    'iceServers',
  ]),
  participant_reconnected: new Set(['type', 'version', 'participant', 'participants']),
} as const;

const ROOM_ERROR_CODES = new Set<RoomErrorCode>([
  'invalid_code',
  'invalid_invite',
  'room_not_found',
  'room_full',
  'room_expired',
  'tor_video_blocked',
  'rate_limited',
  'payload_too_large',
  'server_at_capacity',
  'transport_error',
]);

const ROOM_EXPIRY_REASONS = new Set<RoomExpiryReason>([
  'inactivity',
  'hard_ttl',
  'host_left',
  'grace_timeout',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) {
      return false;
    }
  }
  return true;
}

function isBoundedString(value: unknown, minLen: number, maxLen: number): value is string {
  return typeof value === 'string' && value.length >= minLen && value.length <= maxLen;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function parsePublicKeyJwk(raw: unknown): PublicKeyJwk | null {
  if (!isPlainObject(raw) || !hasOnlyAllowedKeys(raw, JWK_KEYS)) {
    return null;
  }
  if (raw.kty !== 'EC' || raw.crv !== 'P-256') {
    return null;
  }
  if (
    !isValidBase64UrlBytes(raw.x, P256_COORD_BYTES) ||
    !isValidBase64UrlBytes(raw.y, P256_COORD_BYTES)
  ) {
    return null;
  }

  const jwk: PublicKeyJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: raw.x,
    y: raw.y,
  };

  if (raw.ext !== undefined) {
    if (typeof raw.ext !== 'boolean') return null;
    jwk.ext = raw.ext;
  }
  if (raw.key_ops !== undefined) {
    if (
      !Array.isArray(raw.key_ops) ||
      raw.key_ops.length > 4 ||
      !raw.key_ops.every((op) => isBoundedString(op, 1, 32))
    ) {
      return null;
    }
    jwk.key_ops = [...raw.key_ops];
  }
  if (raw.alg !== undefined) {
    if (!isBoundedString(raw.alg, 1, 32)) return null;
    jwk.alg = raw.alg;
  }
  if (raw.use !== undefined) {
    if (!isBoundedString(raw.use, 1, 32)) return null;
    jwk.use = raw.use;
  }

  return jwk;
}

function parseWireEncryptedEnvelope(raw: unknown): WireEncryptedEnvelope | null {
  if (!isPlainObject(raw) || !hasOnlyAllowedKeys(raw, ENVELOPE_KEYS)) {
    return null;
  }
  if (raw.version !== 1 && raw.version !== 2) return null;
  if (typeof raw.roomCode !== 'string' || !isValidRoomCode(raw.roomCode)) return null;
  if (!isBoundedString(raw.senderId, 1, 128)) return null;
  if (raw.senderRole !== 'host' && raw.senderRole !== 'guest') return null;
  if (!isNonNegInteger(raw.seq, 1, MAX_AES_GCM_SEQ)) return null;
  if (!isBoundedString(raw.iv, 1, 64)) return null;
  if (!isBoundedString(raw.ciphertext, 1, MAX_ENVELOPE_CIPHERTEXT_LENGTH)) return null;
  if (!isPositiveFiniteNumber(raw.sentAt)) return null;

  return {
    version: raw.version,
    roomCode: formatRoomCode(raw.roomCode),
    senderId: raw.senderId,
    senderRole: raw.senderRole,
    seq: raw.seq,
    iv: raw.iv,
    ciphertext: raw.ciphertext,
    sentAt: raw.sentAt,
  };
}

function parseParticipant(raw: unknown): Participant | null {
  if (!isPlainObject(raw) || !hasOnlyAllowedKeys(raw, PARTICIPANT_KEYS)) {
    return null;
  }
  if (!isBoundedString(raw.id, 1, 128)) return null;
  if (!isBoundedString(raw.displayName, 1, MAX_DISPLAY_NAME_INPUT_LENGTH)) return null;
  if (raw.role !== 'host' && raw.role !== 'guest') return null;
  if (typeof raw.online !== 'boolean') return null;
  if (raw.videoEnabled !== undefined && typeof raw.videoEnabled !== 'boolean') return null;

  return {
    id: raw.id,
    displayName: raw.displayName,
    role: raw.role,
    online: raw.online,
    ...(raw.videoEnabled !== undefined ? { videoEnabled: raw.videoEnabled } : {}),
  };
}

function parseParticipants(raw: unknown): Participant[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2) {
    return null;
  }
  const parsed: Participant[] = [];
  for (const item of raw) {
    const p = parseParticipant(item);
    if (!p) return null;
    parsed.push(p);
  }
  return parsed;
}

function parseIceServers(raw: unknown): IceServerConfig[] | null {
  if (!Array.isArray(raw) || raw.length > 16) {
    return null;
  }
  const result: IceServerConfig[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || !hasOnlyAllowedKeys(item, ICE_SERVER_KEYS)) {
      return null;
    }
    const validUrls =
      isBoundedString(item.urls, 1, 512) ||
      (Array.isArray(item.urls) &&
        item.urls.length > 0 &&
        item.urls.length <= 16 &&
        item.urls.every((u) => isBoundedString(u, 1, 512)));
    if (!validUrls) return null;
    if (item.username !== undefined && !isBoundedString(item.username, 0, 512)) return null;
    if (item.credential !== undefined && !isBoundedString(item.credential, 0, 512)) return null;

    result.push({
      urls: Array.isArray(item.urls) ? [...item.urls] : (item.urls as string),
      ...(item.username !== undefined ? { username: item.username as string } : {}),
      ...(item.credential !== undefined ? { credential: item.credential as string } : {}),
    });
  }
  return result;
}

function parseMlkemFields(obj: Record<string, unknown>): {
  mlkemEncapsulationKey?: string;
  mlkemCiphertext?: string;
} | null {
  const hasEk = obj.mlkemEncapsulationKey !== undefined;
  const hasCt = obj.mlkemCiphertext !== undefined;
  if (hasEk === hasCt) {
    return null;
  }
  if (hasEk) {
    if (!isValidBase64UrlBytes(obj.mlkemEncapsulationKey, MLKEM1024_EK_BYTES)) {
      return null;
    }
    return { mlkemEncapsulationKey: obj.mlkemEncapsulationKey };
  }
  if (!isValidBase64UrlBytes(obj.mlkemCiphertext, MLKEM1024_CT_BYTES)) {
    return null;
  }
  return { mlkemCiphertext: obj.mlkemCiphertext };
}

/**
 * Strictly parses and validates an untrusted client WebSocket payload against WS_PROTOCOL_VERSION = 2.
 * Rejects unknown properties, invalid types/lengths, `hasSecret`, and malformed `.onion` addresses.
 */
export function parseClientWsMessage(raw: unknown): ClientWsMessage | null {
  if (!isPlainObject(raw) || raw.version !== WS_PROTOCOL_VERSION || typeof raw.type !== 'string') {
    return null;
  }

  switch (raw.type) {
    case 'create_room': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.create_room)) return null;
      if (typeof raw.roomCode !== 'string' || !isValidRoomCode(raw.roomCode)) return null;
      if (!isBoundedString(raw.displayName, 0, MAX_DISPLAY_NAME_INPUT_LENGTH)) return null;
      if (raw.mode !== 'normal' && raw.mode !== 'tor') return null;
      if (!isValidBase64UrlBytes(raw.joinAuthKey, JOIN_AUTH_KEY_BYTES)) return null;

      let onionAddress: string | undefined;
      if (raw.onionAddress !== undefined) {
        if (raw.mode !== 'tor' || typeof raw.onionAddress !== 'string') return null;
        const normalized = normalizeOnionAddress(raw.onionAddress);
        if (!normalized) return null;
        onionAddress = normalized;
      }

      let inactivityDurationMs: number | undefined;
      if (raw.inactivityDurationMs !== undefined) {
        if (
          !isPositiveFiniteNumber(raw.inactivityDurationMs) ||
          raw.inactivityDurationMs > MAX_ROOM_INACTIVITY_MS
        ) {
          return null;
        }
        inactivityDurationMs = raw.inactivityDurationMs;
      }

      return {
        type: 'create_room',
        version: WS_PROTOCOL_VERSION,
        roomCode: formatRoomCode(raw.roomCode),
        displayName: raw.displayName,
        mode: raw.mode,
        joinAuthKey: raw.joinAuthKey,
        ...(onionAddress ? { onionAddress } : {}),
        ...(inactivityDurationMs !== undefined ? { inactivityDurationMs } : {}),
      };
    }

    case 'join_init': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.join_init)) return null;
      if (typeof raw.roomCode !== 'string' || !isValidRoomCode(raw.roomCode)) return null;
      return {
        type: 'join_init',
        version: WS_PROTOCOL_VERSION,
        roomCode: formatRoomCode(raw.roomCode),
      };
    }

    case 'join_room': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.join_room)) return null;
      if (typeof raw.roomCode !== 'string' || !isValidRoomCode(raw.roomCode)) return null;
      if (!isValidBase64UrlBytes(raw.roomSessionId, ROOM_SESSION_ID_BYTES)) return null;
      if (!isBoundedString(raw.displayName, 0, MAX_DISPLAY_NAME_INPUT_LENGTH)) return null;
      if (!isValidBase64UrlBytes(raw.joinProof, JOIN_PROOF_BYTES)) return null;
      return {
        type: 'join_room',
        version: WS_PROTOCOL_VERSION,
        roomCode: formatRoomCode(raw.roomCode),
        roomSessionId: raw.roomSessionId,
        displayName: raw.displayName,
        joinProof: raw.joinProof,
      };
    }

    case 'reconnect_room': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.reconnect_room)) return null;
      if (typeof raw.roomCode !== 'string' || !isValidRoomCode(raw.roomCode)) return null;
      if (!isValidBase64UrlBytes(raw.sessionToken, SESSION_TOKEN_BYTES)) return null;
      return {
        type: 'reconnect_room',
        version: WS_PROTOCOL_VERSION,
        roomCode: formatRoomCode(raw.roomCode),
        sessionToken: raw.sessionToken,
      };
    }

    case 'leave_room':
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.leave_room)) return null;
      return { type: 'leave_room', version: WS_PROTOCOL_VERSION };

    case 'encrypted_message': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.encrypted_message)) return null;
      const envelope = parseWireEncryptedEnvelope(raw.envelope);
      if (!envelope) return null;
      return {
        type: 'encrypted_message',
        version: WS_PROTOCOL_VERSION,
        envelope,
      };
    }

    case 'key_exchange': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.key_exchange)) return null;
      if (raw.suite !== E2EE_SUITE_V2) return null;
      const publicKeyJwk = parsePublicKeyJwk(raw.publicKeyJwk);
      const mlkem = parseMlkemFields(raw);
      if (!publicKeyJwk || !mlkem) return null;
      return {
        type: 'key_exchange',
        version: WS_PROTOCOL_VERSION,
        suite: E2EE_SUITE_V2,
        publicKeyJwk,
        ...mlkem,
      };
    }

    case 'key_confirm': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.key_confirm)) return null;
      if (!isNonNegInteger(raw.epoch, 0, MAX_EPOCH)) return null;
      if (!isValidBase64UrlBytes(raw.macTag, HMAC_SHA384_TAG_BYTES)) return null;
      return {
        type: 'key_confirm',
        version: WS_PROTOCOL_VERSION,
        epoch: raw.epoch,
        macTag: raw.macTag,
      };
    }

    case 'sas_confirm': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.sas_confirm)) return null;
      if (!isValidBase64UrlBytes(raw.macTag, HMAC_SHA384_TAG_BYTES)) return null;
      return {
        type: 'sas_confirm',
        version: WS_PROTOCOL_VERSION,
        macTag: raw.macTag,
      };
    }

    case 'sas_reject': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.sas_reject)) return null;
      if (raw.macTag !== undefined && !isValidBase64UrlBytes(raw.macTag, HMAC_SHA384_TAG_BYTES)) {
        return null;
      }
      return {
        type: 'sas_reject',
        version: WS_PROTOCOL_VERSION,
        ...(raw.macTag !== undefined ? { macTag: raw.macTag } : {}),
      };
    }

    case 'rekey_exchange': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.rekey_exchange)) return null;
      if (raw.suite !== E2EE_SUITE_V2) return null;
      if (!isNonNegInteger(raw.epoch, 1, MAX_EPOCH)) return null;
      if (!isValidBase64UrlBytes(raw.rekeyNonce, REKEY_NONCE_BYTES)) return null;
      const publicKeyJwk = parsePublicKeyJwk(raw.publicKeyJwk);
      const mlkem = parseMlkemFields(raw);
      if (!publicKeyJwk || !mlkem) return null;
      if (!isValidBase64UrlBytes(raw.authTag, HMAC_SHA384_TAG_BYTES)) return null;
      return {
        type: 'rekey_exchange',
        version: WS_PROTOCOL_VERSION,
        suite: E2EE_SUITE_V2,
        epoch: raw.epoch,
        rekeyNonce: raw.rekeyNonce,
        publicKeyJwk,
        ...mlkem,
        authTag: raw.authTag,
      };
    }

    case 'typing':
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.typing) || typeof raw.isTyping !== 'boolean') {
        return null;
      }
      return {
        type: 'typing',
        version: WS_PROTOCOL_VERSION,
        isTyping: raw.isTyping,
      };

    case 'call_signal': {
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.call_signal)) return null;
      const envelope = parseWireEncryptedEnvelope(raw.envelope);
      if (!envelope || envelope.version !== WS_PROTOCOL_VERSION) return null;
      return {
        type: 'call_signal',
        version: WS_PROTOCOL_VERSION,
        envelope,
      };
    }

    case 'notify_activity':
      if (!hasOnlyAllowedKeys(raw, CLIENT_KEYS.notify_activity)) return null;
      return { type: 'notify_activity', version: WS_PROTOCOL_VERSION };

    default:
      return null;
  }
}

/**
 * Strictly parses and validates an untrusted server WebSocket payload against WS_PROTOCOL_VERSION = 2.
 */
export function parseServerWsMessage(raw: unknown): ServerWsMessage | null {
  if (!isPlainObject(raw) || raw.version !== WS_PROTOCOL_VERSION || typeof raw.type !== 'string') {
    return null;
  }

  switch (raw.type) {
    case 'join_challenge': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.join_challenge)) return null;
      if (typeof raw.roomCode !== 'string' || !isValidRoomCode(raw.roomCode)) return null;
      if (!isValidBase64UrlBytes(raw.roomSessionId, ROOM_SESSION_ID_BYTES)) return null;
      if (!isValidBase64UrlBytes(raw.challengeNonce, CHALLENGE_NONCE_BYTES)) return null;
      if (!isPositiveFiniteNumber(raw.expiresAt)) return null;
      return {
        type: 'join_challenge',
        version: WS_PROTOCOL_VERSION,
        roomCode: formatRoomCode(raw.roomCode),
        roomSessionId: raw.roomSessionId,
        challengeNonce: raw.challengeNonce,
        expiresAt: raw.expiresAt,
      };
    }

    case 'room_joined': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.room_joined)) return null;
      if (typeof raw.roomCode !== 'string' || !isValidRoomCode(raw.roomCode)) return null;
      if (!isValidBase64UrlBytes(raw.roomSessionId, ROOM_SESSION_ID_BYTES)) return null;
      const participant = parseParticipant(raw.participant);
      const participants = parseParticipants(raw.participants);
      if (!participant || !participants) return null;
      if (raw.mode !== 'normal' && raw.mode !== 'tor') return null;
      if (!isPositiveFiniteNumber(raw.expiresAt)) return null;

      let onionAddress: string | undefined;
      if (raw.onionAddress !== undefined) {
        if (raw.mode !== 'tor' || typeof raw.onionAddress !== 'string') return null;
        const normalized = normalizeOnionAddress(raw.onionAddress);
        if (!normalized) return null;
        onionAddress = normalized;
      }

      if (
        raw.sessionToken !== undefined &&
        !isValidBase64UrlBytes(raw.sessionToken, SESSION_TOKEN_BYTES)
      ) {
        return null;
      }

      let iceServers: IceServerConfig[] | undefined;
      if (raw.iceServers !== undefined) {
        const parsedIce = parseIceServers(raw.iceServers);
        if (!parsedIce) return null;
        if (raw.mode === 'normal') {
          iceServers = parsedIce;
        }
      }

      return {
        type: 'room_joined',
        version: WS_PROTOCOL_VERSION,
        roomCode: formatRoomCode(raw.roomCode),
        roomSessionId: raw.roomSessionId,
        participant,
        participants,
        mode: raw.mode,
        ...(onionAddress ? { onionAddress } : {}),
        expiresAt: raw.expiresAt,
        ...(raw.sessionToken !== undefined ? { sessionToken: raw.sessionToken } : {}),
        ...(iceServers ? { iceServers } : {}),
      };
    }

    case 'participant_joined': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.participant_joined)) return null;
      const participant = parseParticipant(raw.participant);
      const participants = parseParticipants(raw.participants);
      if (!participant || !participants) return null;
      return {
        type: 'participant_joined',
        version: WS_PROTOCOL_VERSION,
        participant,
        participants,
      };
    }

    case 'participant_left': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.participant_left)) return null;
      if (!isBoundedString(raw.participantId, 1, 128)) return null;
      const participants = parseParticipants(raw.participants);
      if (!participants) return null;
      return {
        type: 'participant_left',
        version: WS_PROTOCOL_VERSION,
        participantId: raw.participantId,
        participants,
      };
    }

    case 'encrypted_message': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.encrypted_message)) return null;
      const envelope = parseWireEncryptedEnvelope(raw.envelope);
      if (!envelope) return null;
      return {
        type: 'encrypted_message',
        version: WS_PROTOCOL_VERSION,
        envelope,
      };
    }

    case 'key_exchange': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.key_exchange)) return null;
      if (!isBoundedString(raw.senderId, 1, 128)) return null;
      if (raw.suite !== E2EE_SUITE_V2) return null;
      const publicKeyJwk = parsePublicKeyJwk(raw.publicKeyJwk);
      const mlkem = parseMlkemFields(raw);
      if (!publicKeyJwk || !mlkem) return null;
      return {
        type: 'key_exchange',
        version: WS_PROTOCOL_VERSION,
        senderId: raw.senderId,
        suite: E2EE_SUITE_V2,
        publicKeyJwk,
        ...mlkem,
      };
    }

    case 'key_confirm': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.key_confirm)) return null;
      if (!isBoundedString(raw.senderId, 1, 128)) return null;
      if (!isNonNegInteger(raw.epoch, 0, MAX_EPOCH)) return null;
      if (!isValidBase64UrlBytes(raw.macTag, HMAC_SHA384_TAG_BYTES)) return null;
      return {
        type: 'key_confirm',
        version: WS_PROTOCOL_VERSION,
        senderId: raw.senderId,
        epoch: raw.epoch,
        macTag: raw.macTag,
      };
    }

    case 'sas_confirm': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.sas_confirm)) return null;
      if (!isBoundedString(raw.senderId, 1, 128)) return null;
      if (!isValidBase64UrlBytes(raw.macTag, HMAC_SHA384_TAG_BYTES)) return null;
      return {
        type: 'sas_confirm',
        version: WS_PROTOCOL_VERSION,
        senderId: raw.senderId,
        macTag: raw.macTag,
      };
    }

    case 'sas_reject': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.sas_reject)) return null;
      if (!isBoundedString(raw.senderId, 1, 128)) return null;
      if (raw.macTag !== undefined && !isValidBase64UrlBytes(raw.macTag, HMAC_SHA384_TAG_BYTES)) {
        return null;
      }
      return {
        type: 'sas_reject',
        version: WS_PROTOCOL_VERSION,
        senderId: raw.senderId,
        ...(raw.macTag !== undefined ? { macTag: raw.macTag } : {}),
      };
    }

    case 'rekey_exchange': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.rekey_exchange)) return null;
      if (!isBoundedString(raw.senderId, 1, 128)) return null;
      if (raw.suite !== E2EE_SUITE_V2) return null;
      if (!isNonNegInteger(raw.epoch, 1, MAX_EPOCH)) return null;
      if (!isValidBase64UrlBytes(raw.rekeyNonce, REKEY_NONCE_BYTES)) return null;
      const publicKeyJwk = parsePublicKeyJwk(raw.publicKeyJwk);
      const mlkem = parseMlkemFields(raw);
      if (!publicKeyJwk || !mlkem) return null;
      if (!isValidBase64UrlBytes(raw.authTag, HMAC_SHA384_TAG_BYTES)) return null;
      return {
        type: 'rekey_exchange',
        version: WS_PROTOCOL_VERSION,
        senderId: raw.senderId,
        suite: E2EE_SUITE_V2,
        epoch: raw.epoch,
        rekeyNonce: raw.rekeyNonce,
        publicKeyJwk,
        ...mlkem,
        authTag: raw.authTag,
      };
    }

    case 'typing':
      if (
        !hasOnlyAllowedKeys(raw, SERVER_KEYS.typing) ||
        !isBoundedString(raw.participantId, 1, 128) ||
        typeof raw.isTyping !== 'boolean'
      ) {
        return null;
      }
      return {
        type: 'typing',
        version: WS_PROTOCOL_VERSION,
        participantId: raw.participantId,
        isTyping: raw.isTyping,
      };

    case 'call_signal': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.call_signal)) return null;
      const envelope = parseWireEncryptedEnvelope(raw.envelope);
      if (!envelope || envelope.version !== WS_PROTOCOL_VERSION) return null;
      return {
        type: 'call_signal',
        version: WS_PROTOCOL_VERSION,
        envelope,
      };
    }

    case 'activity_reset':
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.activity_reset) || !isPositiveFiniteNumber(raw.expiresAt)) {
        return null;
      }
      return {
        type: 'activity_reset',
        version: WS_PROTOCOL_VERSION,
        expiresAt: raw.expiresAt,
      };

    case 'room_expired': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.room_expired)) return null;
      if (
        raw.reason !== undefined &&
        (typeof raw.reason !== 'string' || !ROOM_EXPIRY_REASONS.has(raw.reason as RoomExpiryReason))
      ) {
        return null;
      }
      return {
        type: 'room_expired',
        version: WS_PROTOCOL_VERSION,
        ...(raw.reason !== undefined ? { reason: raw.reason as RoomExpiryReason } : {}),
      };
    }

    case 'room_error': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.room_error)) return null;
      if (typeof raw.code !== 'string' || !ROOM_ERROR_CODES.has(raw.code as RoomErrorCode)) {
        return null;
      }
      if (raw.message !== undefined && !isBoundedString(raw.message, 0, 256)) {
        return null;
      }
      return {
        type: 'room_error',
        version: WS_PROTOCOL_VERSION,
        code: raw.code as RoomErrorCode,
        ...(raw.message !== undefined ? { message: raw.message } : {}),
      };
    }

    case 'reconnecting': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.reconnecting)) return null;
      if (raw.participantId !== undefined && !isBoundedString(raw.participantId, 1, 128)) {
        return null;
      }
      return {
        type: 'reconnecting',
        version: WS_PROTOCOL_VERSION,
        ...(raw.participantId !== undefined ? { participantId: raw.participantId } : {}),
      };
    }

    case 'reconnected': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.reconnected)) return null;
      if (typeof raw.roomCode !== 'string' || !isValidRoomCode(raw.roomCode)) return null;
      if (!isValidBase64UrlBytes(raw.roomSessionId, ROOM_SESSION_ID_BYTES)) return null;
      const participant = parseParticipant(raw.participant);
      const participants = parseParticipants(raw.participants);
      if (!participant || !participants) return null;
      if (raw.mode !== 'normal' && raw.mode !== 'tor') return null;
      if (!isPositiveFiniteNumber(raw.expiresAt)) return null;
      if (!isValidBase64UrlBytes(raw.sessionToken, SESSION_TOKEN_BYTES)) return null;

      let onionAddress: string | undefined;
      if (raw.onionAddress !== undefined) {
        if (raw.mode !== 'tor' || typeof raw.onionAddress !== 'string') return null;
        const normalized = normalizeOnionAddress(raw.onionAddress);
        if (!normalized) return null;
        onionAddress = normalized;
      }

      let iceServers: IceServerConfig[] | undefined;
      if (raw.iceServers !== undefined) {
        const parsedIce = parseIceServers(raw.iceServers);
        if (!parsedIce) return null;
        if (raw.mode === 'normal') {
          iceServers = parsedIce;
        }
      }

      return {
        type: 'reconnected',
        version: WS_PROTOCOL_VERSION,
        roomCode: formatRoomCode(raw.roomCode),
        roomSessionId: raw.roomSessionId,
        participant,
        participants,
        mode: raw.mode,
        ...(onionAddress ? { onionAddress } : {}),
        expiresAt: raw.expiresAt,
        sessionToken: raw.sessionToken,
        ...(iceServers ? { iceServers } : {}),
      };
    }

    case 'participant_reconnected': {
      if (!hasOnlyAllowedKeys(raw, SERVER_KEYS.participant_reconnected)) return null;
      const participant = parseParticipant(raw.participant);
      const participants = parseParticipants(raw.participants);
      if (!participant || !participants) return null;
      return {
        type: 'participant_reconnected',
        version: WS_PROTOCOL_VERSION,
        participant,
        participants,
      };
    }

    default:
      return null;
  }
}
