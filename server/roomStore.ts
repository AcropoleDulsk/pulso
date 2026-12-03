import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  CHALLENGE_NONCE_BYTES,
  JOIN_AUTH_KEY_BYTES,
  JOIN_PROOF_BYTES,
  ROOM_SESSION_ID_BYTES,
  SESSION_TOKEN_BYTES,
  buildJoinProofInput,
  decodeBase64UrlStrict,
  isValidBase64UrlBytes,
} from '../shared/joinAuth';
import { normalizeOnionAddress } from '../shared/onionAddress';
import {
  WS_PROTOCOL_VERSION,
  type ClientWsMessage,
  type IceServerConfig,
  type Participant,
  type ParticipantRole,
  type RoomExpiryReason,
  type RoomMode,
  type RuntimeInfo,
  type ServerWsMessage,
  type WireEncryptedEnvelope,
} from '../shared/protocol';
import { formatRoomCode, isValidRoomCode } from '../shared/roomCode';
import { systemClock, type Clock, type TimerHandle } from './clock';
import { buildIceServers } from './iceConfig';
import { DEFAULT_MAX_ROOMS, type SecurityManager } from './security';

export const DEFAULT_INACTIVITY_MS = 60 * 60 * 1000;
export const DEFAULT_HARD_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_GRACE_WINDOW_MS = 30 * 1000;
export const DEFAULT_JOIN_CHALLENGE_TTL_MS = 15 * 1000;
export const DEFAULT_NOTIFY_ACTIVITY_DEBOUNCE_MS = 5 * 1000;
const MAX_DISPLAY_NAME_LENGTH = 48;

export interface RoomStoreOptions {
  clock?: Clock;
  inactivityDurationMs?: number;
  hardTtlMs?: number;
  graceWindowMs?: number;
  joinChallengeTtlMs?: number;
  notifyActivityDebounceMs?: number;
  maxRooms?: number;
  security?: SecurityManager;
  getRuntimeInfo?: () => RuntimeInfo;
  iceServersProvider?: () => IceServerConfig[];
  onAllRoomsClosed?: () => void;
}

export interface ClientSession {
  send(message: ServerWsMessage): void;
  close?: (code?: number, reason?: string) => void;
  originHash?: string;
  previousOriginHash?: string;
  onAuthenticated?: () => void;
  onAuthFailure?: () => void;
}

interface RoomMember {
  session: ClientSession | null;
  participant: Participant;
  sessionToken: string | null;
  graceTimer: TimerHandle | null;
}

interface RoomRecord {
  roomCode: string;
  roomSessionId: string;
  joinAuthKeyBytes: Buffer;
  mode: RoomMode;
  onionAddress?: string;
  createdAt: number;
  hardExpiresAt: number;
  inactivityDurationMs: number;
  expiresAt: number;
  lastNotifyActivityAt: number;
  expiryTimer: TimerHandle | null;
  host: RoomMember;
  guest: RoomMember | null;
}

interface PendingJoinChallenge {
  roomCode: string;
  roomSessionId: string;
  challengeNonce: string;
  expiresAt: number;
}

interface Membership {
  roomCode: string;
  participantId: string;
  role: ParticipantRole;
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function resolveEnvPositiveMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveOptionMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function sanitizeDisplayName(raw: string, fallback: string): string {
  const trimmed = raw.trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
  return trimmed || fallback;
}

function createSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
}

function createRoomSessionId(): string {
  return randomBytes(ROOM_SESSION_ID_BYTES).toString('base64url');
}

function buildParticipantsList(room: RoomRecord): Participant[] {
  const list: Participant[] = [room.host.participant];
  if (room.guest) {
    list.push(room.guest.participant);
  }
  return list;
}

/**
 * Ephemeral in-RAM 1:1 room coordinator.
 * Never persists rooms, participants, keys, or envelopes outside process memory.
 */
export class RoomStore {
  private readonly clock: Clock;
  private readonly defaultInactivityMs: number;
  private readonly hardTtlMs: number;
  private readonly graceWindowMs: number;
  private readonly joinChallengeTtlMs: number;
  private readonly notifyActivityDebounceMs: number;
  private readonly maxRooms: number;
  private readonly security?: SecurityManager;
  private readonly getRuntimeInfo?: () => RuntimeInfo;
  private readonly iceServersProvider: () => IceServerConfig[];
  private readonly onAllRoomsClosed?: () => void;
  private readonly rooms = new Map<string, RoomRecord>();
  private readonly memberships = new Map<ClientSession, Membership>();
  private readonly pendingJoinChallenges = new WeakMap<ClientSession, PendingJoinChallenge>();

  constructor(
    clockOrOptions: Clock | RoomStoreOptions = systemClock,
    options: Omit<RoomStoreOptions, 'clock'> = {},
  ) {
    let resolvedOptions: Omit<RoomStoreOptions, 'clock'>;
    if ('now' in clockOrOptions && typeof clockOrOptions.now === 'function') {
      this.clock = clockOrOptions;
      resolvedOptions = options;
    } else {
      const storeOptions = clockOrOptions as RoomStoreOptions;
      this.clock = storeOptions.clock ?? systemClock;
      resolvedOptions = { ...storeOptions, ...options };
    }

    this.defaultInactivityMs = resolveOptionMs(
      resolvedOptions.inactivityDurationMs,
      resolveEnvPositiveMs('PULSO_INACTIVITY_MS', DEFAULT_INACTIVITY_MS),
    );
    this.hardTtlMs = resolveOptionMs(resolvedOptions.hardTtlMs, DEFAULT_HARD_TTL_MS);
    this.graceWindowMs = resolveOptionMs(
      resolvedOptions.graceWindowMs,
      resolveEnvPositiveMs('PULSO_GRACE_WINDOW_MS', DEFAULT_GRACE_WINDOW_MS),
    );
    this.joinChallengeTtlMs = resolveOptionMs(
      resolvedOptions.joinChallengeTtlMs,
      DEFAULT_JOIN_CHALLENGE_TTL_MS,
    );
    this.notifyActivityDebounceMs = resolveOptionMs(
      resolvedOptions.notifyActivityDebounceMs,
      DEFAULT_NOTIFY_ACTIVITY_DEBOUNCE_MS,
    );
    this.maxRooms = resolveOptionMs(
      resolvedOptions.maxRooms,
      resolveEnvPositiveMs('PULSO_MAX_ROOMS', DEFAULT_MAX_ROOMS),
    );
    this.security = resolvedOptions.security;
    this.getRuntimeInfo = resolvedOptions.getRuntimeInfo;
    this.iceServersProvider =
      resolvedOptions.iceServersProvider ?? (() => buildIceServers(process.env));
    this.onAllRoomsClosed = resolvedOptions.onAllRoomsClosed;
  }

  handleMessage(client: ClientSession, message: ClientWsMessage): void {
    if (!message || typeof message !== 'object') return;
    if (message.version !== WS_PROTOCOL_VERSION) {
      client.onAuthFailure?.();
      client.send({
        type: 'room_error',
        version: WS_PROTOCOL_VERSION,
        code: 'transport_error',
        message: 'Unsupported protocol version',
      });
      return;
    }

    switch (message.type) {
      case 'create_room':
        this.createRoom(client, message);
        break;
      case 'join_init':
        this.joinInit(client, message);
        break;
      case 'join_room':
        this.joinRoom(client, message);
        break;
      case 'reconnect_room':
        this.reconnectRoom(client, message);
        break;
      case 'leave_room':
        this.handleExplicitLeave(client);
        break;
      case 'key_exchange':
      case 'key_confirm':
      case 'sas_confirm':
      case 'sas_reject':
      case 'rekey_exchange':
      case 'encrypted_message':
      case 'typing':
      case 'call_signal':
      case 'notify_activity':
        this.handleRoomTraffic(client, message);
        break;
    }
  }

  handleExplicitLeave(client: ClientSession): void {
    this.pendingJoinChallenges.delete(client);
    const membership = this.memberships.get(client);
    if (!membership) return;
    this.memberships.delete(client);

    const room = this.rooms.get(membership.roomCode);
    if (!room) return;

    if (membership.role === 'host') {
      this.purgeRoom(room, 'host_left', client);
      return;
    }

    if (room.guest?.session === client) {
      this.clearGraceTimer(room.guest);
      room.guest.sessionToken = null;
      room.guest.session = null;
      room.guest = null;
      room.host.session?.send({
        type: 'participant_left',
        version: WS_PROTOCOL_VERSION,
        participantId: membership.participantId,
        participants: buildParticipantsList(room),
      });
    }
  }

  handleDisconnect(client: ClientSession): void {
    this.pendingJoinChallenges.delete(client);
    const membership = this.memberships.get(client);
    if (!membership) return;
    this.memberships.delete(client);

    const room = this.rooms.get(membership.roomCode);
    if (!room) return;

    const member = membership.role === 'host' ? room.host : room.guest;
    if (!member || member.session !== client) return;

    member.session = null;
    member.participant.online = false;
    this.scheduleGraceExpiry(room, membership.role, member);

    const peer = membership.role === 'host' ? room.guest : room.host;
    peer?.session?.send({
      type: 'reconnecting',
      version: WS_PROTOCOL_VERSION,
      participantId: member.participant.id,
    });
  }

  private isTorRuntime(): boolean {
    return this.getRuntimeInfo?.().runtimeMode === 'tor';
  }

  private createRoom(
    client: ClientSession,
    msg: Extract<ClientWsMessage, { type: 'create_room' }>,
  ): void {
    if (
      !this.isTorRuntime() &&
      this.security &&
      client.originHash &&
      !this.security.allowCreateRoom(client.originHash, client.previousOriginHash)
    ) {
      this.sendError(client, 'rate_limited');
      return;
    }

    if (!isValidRoomCode(msg.roomCode)) {
      client.onAuthFailure?.();
      this.sendError(client, 'invalid_code');
      return;
    }

    const decodedAuthKey = decodeBase64UrlStrict(msg.joinAuthKey, JOIN_AUTH_KEY_BYTES);
    if (!decodedAuthKey) {
      client.onAuthFailure?.();
      this.sendError(client, 'invalid_invite');
      return;
    }

    const runtimeInfo = this.getRuntimeInfo?.();
    const mode: RoomMode =
      runtimeInfo?.runtimeMode === 'tor'
        ? 'tor'
        : msg.mode === 'tor'
          ? 'tor'
          : 'normal';

    let validatedOnion: string | undefined;
    if (msg.onionAddress !== undefined) {
      if (mode !== 'tor') {
        decodedAuthKey.fill(0);
        client.onAuthFailure?.();
        this.sendError(client, 'transport_error');
        return;
      }
      const normalized = normalizeOnionAddress(msg.onionAddress);
      if (!normalized) {
        decodedAuthKey.fill(0);
        client.onAuthFailure?.();
        this.sendError(client, 'transport_error');
        return;
      }
      validatedOnion = normalized;
    }

    const code = formatRoomCode(msg.roomCode);
    const existing = this.rooms.get(code);
    if (existing) {
      if (this.clock.now() < existing.expiresAt) {
        decodedAuthKey.fill(0);
        client.onAuthFailure?.();
        // Generic error without revealing collision oracle
        this.sendError(client, 'transport_error');
        return;
      }
      this.purgeRoom(existing);
    }

    this.handleExplicitLeave(client);

    if (this.rooms.size >= this.maxRooms) {
      this.pruneExpiredRooms();
      if (this.rooms.size >= this.maxRooms) {
        decodedAuthKey.fill(0);
        this.sendError(client, 'server_at_capacity');
        return;
      }
    }

    const requestedDurationMs = resolveOptionMs(
      msg.inactivityDurationMs,
      this.defaultInactivityMs,
    );
    const durationMs = Math.min(requestedDurationMs, this.defaultInactivityMs);
    const createdAt = this.clock.now();
    const hardExpiresAt = createdAt + this.hardTtlMs;
    const expiresAt = Math.min(createdAt + durationMs, hardExpiresAt);
    const participant: Participant = {
      id: randomUUID(),
      displayName: sanitizeDisplayName(msg.displayName, 'Anfitrião'),
      role: 'host',
      online: true,
    };
    const sessionToken = createSessionToken();
    const roomSessionId = createRoomSessionId();
    const joinAuthKeyBytes = Buffer.from(decodedAuthKey);
    decodedAuthKey.fill(0);

    const runtimeOnion =
      mode === 'tor' && runtimeInfo?.onionAddress
        ? (normalizeOnionAddress(runtimeInfo.onionAddress) ?? undefined)
        : undefined;

    const room: RoomRecord = {
      roomCode: code,
      roomSessionId,
      joinAuthKeyBytes,
      mode,
      onionAddress: mode === 'tor' ? (validatedOnion ?? runtimeOnion) : undefined,
      createdAt,
      hardExpiresAt,
      inactivityDurationMs: durationMs,
      expiresAt,
      lastNotifyActivityAt: -Infinity,
      expiryTimer: null,
      host: { session: client, participant, sessionToken, graceTimer: null },
      guest: null,
    };

    this.rooms.set(code, room);
    this.memberships.set(client, {
      roomCode: code,
      participantId: participant.id,
      role: 'host',
    });
    this.scheduleRoomExpiry(room);
    client.onAuthenticated?.();

    this.emitRoomJoinedOrReconnected(
      client,
      'room_joined',
      room,
      participant,
      [participant],
      sessionToken,
    );
  }

  private resolveExistingRoom(client: ClientSession, rawCode: string): RoomRecord | null {
    if (this.isJoinRateLimited(client)) {
      this.sendError(client, 'rate_limited');
      return null;
    }

    if (!isValidRoomCode(rawCode)) {
      this.recordFailedJoin(client);
      client.onAuthFailure?.();
      this.sendError(client, 'invalid_code');
      return null;
    }

    const code = formatRoomCode(rawCode);
    if (this.security?.isRoomFailedJoinRateLimited(code)) {
      this.sendError(client, 'rate_limited');
      return null;
    }

    const room = this.rooms.get(code);
    if (!room) {
      this.recordFailedJoin(client, code);
      client.onAuthFailure?.();
      this.sendError(client, 'room_not_found');
      return null;
    }

    if (this.clock.now() >= room.expiresAt) {
      this.recordFailedJoin(client, code);
      this.purgeRoom(room, this.resolveExpiryReason(room));
      this.sendError(client, 'room_expired');
      return null;
    }

    return room;
  }

  private emitRoomJoinedOrReconnected(
    client: ClientSession,
    type: 'room_joined' | 'reconnected',
    room: RoomRecord,
    participant: Participant,
    participants: Participant[],
    sessionToken: string,
  ): void {
    const payload = {
      version: WS_PROTOCOL_VERSION,
      roomCode: room.roomCode,
      roomSessionId: room.roomSessionId,
      participant,
      participants,
      mode: room.mode,
      ...(room.onionAddress ? { onionAddress: room.onionAddress } : {}),
      expiresAt: room.expiresAt,
      sessionToken,
      ...(room.mode === 'normal' ? { iceServers: this.iceServersProvider() } : {}),
    };
    if (type === 'room_joined') {
      client.send({ type: 'room_joined', ...payload });
      return;
    }
    client.send({ type: 'reconnected', ...payload });
  }

  private joinInit(
    client: ClientSession,
    msg: Extract<ClientWsMessage, { type: 'join_init' }>,
  ): void {
    const room = this.resolveExistingRoom(client, msg.roomCode);
    if (!room) return;

    if (room.guest !== null) {
      // Strict 1:1 limit: reject without exposing room state or notifying participants
      this.sendError(client, 'room_full');
      return;
    }

    const challengeNonce = randomBytes(CHALLENGE_NONCE_BYTES).toString('base64url');
    const expiresAt = this.clock.now() + this.joinChallengeTtlMs;

    this.pendingJoinChallenges.set(client, {
      roomCode: room.roomCode,
      roomSessionId: room.roomSessionId,
      challengeNonce,
      expiresAt,
    });

    client.send({
      type: 'join_challenge',
      version: WS_PROTOCOL_VERSION,
      roomCode: room.roomCode,
      roomSessionId: room.roomSessionId,
      challengeNonce,
      expiresAt,
    });
  }

  private verifyJoinProof(
    room: RoomRecord,
    challenge: PendingJoinChallenge | undefined,
    msg: Extract<ClientWsMessage, { type: 'join_room' }>,
  ): boolean {
    if (!challenge) return false;
    if (this.clock.now() > challenge.expiresAt) return false;
    if (challenge.roomCode !== room.roomCode) return false;
    if (challenge.roomSessionId !== room.roomSessionId) return false;
    if (msg.roomSessionId !== room.roomSessionId) return false;

    const proofBytes = decodeBase64UrlStrict(msg.joinProof, JOIN_PROOF_BYTES);
    if (!proofBytes) return false;

    const proofBuf = Buffer.from(proofBytes);
    const expected = createHmac('sha256', room.joinAuthKeyBytes)
      .update(buildJoinProofInput(room.roomCode, room.roomSessionId, challenge.challengeNonce), 'utf8')
      .digest();

    try {
      return proofBuf.length === expected.length && timingSafeEqual(proofBuf, expected);
    } finally {
      proofBytes.fill(0);
      proofBuf.fill(0);
      expected.fill(0);
    }
  }

  private joinRoom(
    client: ClientSession,
    msg: Extract<ClientWsMessage, { type: 'join_room' }>,
  ): void {
    const challenge = this.pendingJoinChallenges.get(client);
    // Single-use challenge: consume immediately regardless of outcome
    this.pendingJoinChallenges.delete(client);

    const room = this.resolveExistingRoom(client, msg.roomCode);
    if (!room) return;

    if (room.guest !== null) {
      this.sendError(client, 'room_full');
      return;
    }

    if (!this.verifyJoinProof(room, challenge, msg)) {
      this.recordFailedJoin(client, room.roomCode);
      client.onAuthFailure?.();
      this.sendError(client, 'invalid_invite');
      return;
    }

    this.handleExplicitLeave(client);

    const guestParticipant: Participant = {
      id: randomUUID(),
      displayName: sanitizeDisplayName(msg.displayName, 'Visitante'),
      role: 'guest',
      online: true,
    };
    const sessionToken = createSessionToken();

    room.guest = { session: client, participant: guestParticipant, sessionToken, graceTimer: null };
    room.expiresAt = Math.min(this.clock.now() + room.inactivityDurationMs, room.hardExpiresAt);
    this.scheduleRoomExpiry(room);

    this.memberships.set(client, {
      roomCode: room.roomCode,
      participantId: guestParticipant.id,
      role: 'guest',
    });
    client.onAuthenticated?.();

    const participants = buildParticipantsList(room);
    this.emitRoomJoinedOrReconnected(
      client,
      'room_joined',
      room,
      guestParticipant,
      participants,
      sessionToken,
    );

    room.host.session?.send({
      type: 'participant_joined',
      version: WS_PROTOCOL_VERSION,
      participant: guestParticipant,
      participants,
    });

    room.host.session?.send({
      type: 'activity_reset',
      version: WS_PROTOCOL_VERSION,
      expiresAt: room.expiresAt,
    });
  }

  private reconnectRoom(
    client: ClientSession,
    msg: Extract<ClientWsMessage, { type: 'reconnect_room' }>,
  ): void {
    const room = this.resolveExistingRoom(client, msg.roomCode);
    if (!room) return;

    if (!isValidBase64UrlBytes(msg.sessionToken, SESSION_TOKEN_BYTES)) {
      this.recordFailedJoin(client, room.roomCode);
      client.onAuthFailure?.();
      this.sendError(client, 'room_not_found');
      return;
    }

    let role: ParticipantRole | null = null;
    let member: RoomMember | null = null;

    if (room.host.sessionToken && tokensEqual(msg.sessionToken, room.host.sessionToken)) {
      role = 'host';
      member = room.host;
    } else if (
      room.guest?.sessionToken &&
      tokensEqual(msg.sessionToken, room.guest.sessionToken)
    ) {
      role = 'guest';
      member = room.guest;
    }

    if (!role || !member) {
      this.recordFailedJoin(client, room.roomCode);
      client.onAuthFailure?.();
      this.sendError(client, 'room_not_found');
      return;
    }

    // Rotate single-use token atomically before closing previous socket or emitting response
    const nextSessionToken = createSessionToken();
    member.sessionToken = nextSessionToken;

    // Detach previousSession from memberships BEFORE close() so its close handler never
    // triggers handleDisconnect / grace timer on the newly attached session.
    const previousSession =
      member.session && member.session !== client ? member.session : null;
    if (previousSession) {
      this.memberships.delete(previousSession);
    }

    this.clearGraceTimer(member);
    member.session = client;
    member.participant.online = true;
    this.pendingJoinChallenges.delete(client);

    this.memberships.set(client, {
      roomCode: room.roomCode,
      participantId: member.participant.id,
      role,
    });

    previousSession?.close?.(1000, 'Replaced by reconnection');
    client.onAuthenticated?.();

    const participants = buildParticipantsList(room);
    this.emitRoomJoinedOrReconnected(
      client,
      'reconnected',
      room,
      member.participant,
      participants,
      nextSessionToken,
    );

    const peer = role === 'host' ? room.guest : room.host;
    peer?.session?.send({
      type: 'participant_reconnected',
      version: WS_PROTOCOL_VERSION,
      participant: member.participant,
      participants,
    });
  }

  private hasValidMlkemRoleField(
    role: ParticipantRole,
    msg: { mlkemEncapsulationKey?: string; mlkemCiphertext?: string },
  ): boolean {
    if (role === 'host') {
      return msg.mlkemEncapsulationKey !== undefined && msg.mlkemCiphertext === undefined;
    }
    return msg.mlkemCiphertext !== undefined && msg.mlkemEncapsulationKey === undefined;
  }

  private handleRoomTraffic(
    client: ClientSession,
    msg: Extract<
      ClientWsMessage,
      {
        type:
          | 'key_exchange'
          | 'key_confirm'
          | 'sas_confirm'
          | 'sas_reject'
          | 'rekey_exchange'
          | 'encrypted_message'
          | 'typing'
          | 'call_signal'
          | 'notify_activity';
      }
    >,
  ): void {
    const membership = this.memberships.get(client);
    if (!membership) return;

    const room = this.rooms.get(membership.roomCode);
    if (!room) {
      this.memberships.delete(client);
      return;
    }

    if (this.clock.now() >= room.expiresAt) {
      this.purgeRoom(room, this.resolveExpiryReason(room));
      return;
    }

    const peer = membership.role === 'host' ? room.guest : room.host;

    switch (msg.type) {
      case 'key_exchange':
        if (!this.hasValidMlkemRoleField(membership.role, msg)) {
          this.sendError(client, 'transport_error', 'Invalid ML-KEM field for participant role');
          return;
        }
        peer?.session?.send({
          type: 'key_exchange',
          version: WS_PROTOCOL_VERSION,
          senderId: membership.participantId,
          suite: msg.suite,
          publicKeyJwk: msg.publicKeyJwk,
          ...(msg.mlkemEncapsulationKey
            ? { mlkemEncapsulationKey: msg.mlkemEncapsulationKey }
            : {}),
          ...(msg.mlkemCiphertext ? { mlkemCiphertext: msg.mlkemCiphertext } : {}),
        });
        break;

      case 'key_confirm':
        peer?.session?.send({
          type: 'key_confirm',
          version: WS_PROTOCOL_VERSION,
          senderId: membership.participantId,
          epoch: msg.epoch,
          macTag: msg.macTag,
        });
        break;

      case 'sas_confirm':
        peer?.session?.send({
          type: 'sas_confirm',
          version: WS_PROTOCOL_VERSION,
          senderId: membership.participantId,
          macTag: msg.macTag,
        });
        break;

      case 'sas_reject':
        peer?.session?.send({
          type: 'sas_reject',
          version: WS_PROTOCOL_VERSION,
          senderId: membership.participantId,
          ...(msg.macTag !== undefined ? { macTag: msg.macTag } : {}),
        });
        break;

      case 'rekey_exchange':
        if (!this.hasValidMlkemRoleField(membership.role, msg)) {
          this.sendError(client, 'transport_error', 'Invalid ML-KEM field for participant role');
          return;
        }
        peer?.session?.send({
          type: 'rekey_exchange',
          version: WS_PROTOCOL_VERSION,
          senderId: membership.participantId,
          suite: msg.suite,
          epoch: msg.epoch,
          rekeyNonce: msg.rekeyNonce,
          publicKeyJwk: msg.publicKeyJwk,
          ...(msg.mlkemEncapsulationKey
            ? { mlkemEncapsulationKey: msg.mlkemEncapsulationKey }
            : {}),
          ...(msg.mlkemCiphertext ? { mlkemCiphertext: msg.mlkemCiphertext } : {}),
          authTag: msg.authTag,
        });
        break;

      case 'encrypted_message': {
        peer?.session?.send({
          type: 'encrypted_message',
          version: WS_PROTOCOL_VERSION,
          envelope: this.buildAuthoritativeEnvelope(room, membership, msg.envelope),
        });
        this.refreshRoomActivity(room);
        break;
      }

      case 'typing':
        peer?.session?.send({
          type: 'typing',
          version: WS_PROTOCOL_VERSION,
          participantId: membership.participantId,
          isTyping: Boolean(msg.isTyping),
        });
        break;

      case 'call_signal':
        if (room.mode === 'tor') {
          this.sendError(client, 'tor_video_blocked', 'Video calls are blocked in Tor mode');
          return;
        }
        peer?.session?.send({
          type: 'call_signal',
          version: WS_PROTOCOL_VERSION,
          envelope: this.buildAuthoritativeEnvelope(room, membership, msg.envelope),
        });
        this.refreshRoomActivity(room);
        break;

      case 'notify_activity': {
        const now = this.clock.now();
        if (now - room.lastNotifyActivityAt < this.notifyActivityDebounceMs) {
          return;
        }
        room.lastNotifyActivityAt = now;
        this.refreshRoomActivity(room);
        break;
      }
    }
  }

  // Reconstruct envelope explicitly so relay never forwards plaintext senderName or spoofed identity
  private buildAuthoritativeEnvelope(
    room: RoomRecord,
    membership: Membership,
    envelope: WireEncryptedEnvelope,
  ): WireEncryptedEnvelope {
    return {
      version: envelope.version,
      roomCode: room.roomCode,
      senderId: membership.participantId,
      senderRole: membership.role,
      seq: envelope.seq,
      iv: envelope.iv,
      ciphertext: envelope.ciphertext,
      sentAt: envelope.sentAt,
    };
  }

  private resolveExpiryReason(room: RoomRecord): RoomExpiryReason {
    return this.clock.now() >= room.hardExpiresAt ? 'hard_ttl' : 'inactivity';
  }

  private pruneExpiredRooms(): void {
    const now = this.clock.now();
    for (const room of this.rooms.values()) {
      if (now >= room.expiresAt) {
        this.purgeRoom(room, this.resolveExpiryReason(room));
      }
    }
  }

  private clearGraceTimer(member: RoomMember): void {
    if (member.graceTimer !== null) {
      this.clock.clearTimeout(member.graceTimer);
      member.graceTimer = null;
    }
  }

  private scheduleGraceExpiry(
    room: RoomRecord,
    role: ParticipantRole,
    member: RoomMember,
  ): void {
    this.clearGraceTimer(member);
    const code = room.roomCode;
    member.graceTimer = this.clock.setTimeout(() => {
      member.graceTimer = null;
      this.onGraceTimeout(code, role, member);
    }, this.graceWindowMs);
  }

  private onGraceTimeout(roomCode: string, role: ParticipantRole, member: RoomMember): void {
    const room = this.rooms.get(roomCode);
    if (!room) return;

    if (role === 'host') {
      if (room.host !== member || room.host.participant.online) return;
      this.purgeRoom(room, 'grace_timeout');
      return;
    }

    if (room.guest !== member || room.guest.participant.online) return;
    const guestId = member.participant.id;
    member.sessionToken = null;
    room.guest = null;

    if (!room.host.participant.online && room.host.graceTimer === null) {
      this.purgeRoom(room, 'grace_timeout');
      return;
    }

    room.host.session?.send({
      type: 'participant_left',
      version: WS_PROTOCOL_VERSION,
      participantId: guestId,
      participants: buildParticipantsList(room),
    });
  }

  private scheduleRoomExpiry(room: RoomRecord): void {
    if (room.expiryTimer !== null) {
      this.clock.clearTimeout(room.expiryTimer);
      room.expiryTimer = null;
    }
    const delayMs = Math.max(0, room.expiresAt - this.clock.now());
    const code = room.roomCode;
    room.expiryTimer = this.clock.setTimeout(() => {
      const current = this.rooms.get(code);
      if (!current || current !== room) return;
      current.expiryTimer = null;
      this.purgeRoom(current, this.resolveExpiryReason(current));
    }, delayMs);
  }

  private broadcastActivityReset(room: RoomRecord): void {
    const resetMsg: ServerWsMessage = {
      type: 'activity_reset',
      version: WS_PROTOCOL_VERSION,
      expiresAt: room.expiresAt,
    };
    room.host.session?.send(resetMsg);
    room.guest?.session?.send(resetMsg);
  }

  private refreshRoomActivity(room: RoomRecord): void {
    room.expiresAt = Math.min(this.clock.now() + room.inactivityDurationMs, room.hardExpiresAt);
    this.scheduleRoomExpiry(room);
    this.broadcastActivityReset(room);
  }

  private purgeRoom(
    room: RoomRecord,
    reason?: RoomExpiryReason,
    excludeClient?: ClientSession,
  ): void {
    if (room.expiryTimer !== null) {
      this.clock.clearTimeout(room.expiryTimer);
      room.expiryTimer = null;
    }
    this.clearGraceTimer(room.host);
    if (room.guest) {
      this.clearGraceTimer(room.guest);
    }

    room.joinAuthKeyBytes.fill(0);
    const deleted = this.rooms.delete(room.roomCode);

    const members = room.guest ? [room.host, room.guest] : [room.host];
    for (const member of members) {
      member.sessionToken = null;
      const session = member.session;
      member.session = null;
      if (!session) continue;
      this.memberships.delete(session);
      this.pendingJoinChallenges.delete(session);
      if (reason && session !== excludeClient) {
        session.send({
          type: 'room_expired',
          version: WS_PROTOCOL_VERSION,
          reason,
        });
        session.close?.();
      }
    }
    room.guest = null;

    if (deleted && reason && this.rooms.size === 0) {
      this.onAllRoomsClosed?.();
    }
  }

  private isJoinRateLimited(client: ClientSession): boolean {
    if (!this.security || this.isTorRuntime() || !client.originHash) return false;
    return this.security.isFailedJoinRateLimited(client.originHash, client.previousOriginHash);
  }

  private recordFailedJoin(client: ClientSession, roomCode?: string): void {
    if (!this.security) return;
    if (!this.isTorRuntime() && client.originHash) {
      this.security.recordFailedJoin(client.originHash);
    }
    if (roomCode) {
      this.security.recordRoomFailedJoin(roomCode);
    }
  }

  private sendError(
    client: ClientSession,
    code: Extract<ServerWsMessage, { type: 'room_error' }>['code'],
    message?: string,
  ): void {
    client.send({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code,
      ...(message ? { message } : {}),
    });
  }
}
