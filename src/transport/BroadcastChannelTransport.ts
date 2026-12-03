import {
  CHALLENGE_NONCE_BYTES,
  JOIN_AUTH_KEY_BYTES,
  JOIN_PROOF_BYTES,
  ROOM_SESSION_ID_BYTES,
  computeJoinProof,
  constantTimeEqualBase64Url,
  createRandomBase64Url,
  decodeBase64UrlStrict,
  resolveJoinAuthKey,
} from '../../shared/joinAuth';
import { E2EE_SUITE_V2 } from '../../shared/protocol';
import { formatRoomCode, isValidRoomCode } from '../domain/roomCode';
import type {
  E2eeSuite,
  EncryptedEnvelope,
  Participant,
  RoomMode,
  TransportEvent,
} from '../domain/types';
import type {
  CreateRoomParams,
  JoinRoomParams,
  RoomTransport,
  SendKeyExchangeOptions,
} from './RoomTransport';

const DEFAULT_INACTIVITY_MS = 60 * 60 * 1000;
const DEFAULT_JOIN_TIMEOUT_MS = 2000;
const JOIN_CHALLENGE_TTL_MS = 15_000;

export interface BroadcastChannelLike {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
}

export interface BroadcastChannelTransportOptions {
  channelFactory?: (name: string) => BroadcastChannelLike;
  joinTimeoutMs?: number;
}

interface PendingChallenge {
  roomSessionId: string;
  challengeNonce: string;
  expiresAt: number;
}

interface PendingClientJoin {
  roomCode: string;
  displayName: string;
  joinAuthKey: string;
  suppressRetryWhileAnswering: boolean;
}

type WireMessage =
  | { kind: 'join_init'; requesterId: string }
  | {
      kind: 'join_challenge';
      targetId: string;
      roomCode: string;
      roomSessionId: string;
      challengeNonce: string;
      expiresAt: number;
    }
  | {
      kind: 'join_request';
      requesterId: string;
      roomSessionId: string;
      displayName: string;
      joinProof: string;
    }
  | {
      kind: 'join_accepted';
      targetId: string;
      roomCode: string;
      roomSessionId: string;
      participant: Participant;
      participants: Participant[];
      mode: RoomMode;
      onionAddress?: string;
      expiresAt: number;
      inactivityDurationMs: number;
    }
  | {
      kind: 'join_rejected';
      targetId: string;
      code: 'room_full' | 'room_expired' | 'invalid_invite';
    }
  | { kind: 'participant_left'; senderId: string }
  | { kind: 'room_expired'; senderId: string }
  | { kind: 'encrypted_message'; senderId: string; envelope: EncryptedEnvelope }
  | {
      kind: 'key_exchange';
      senderId: string;
      suite: E2eeSuite;
      publicKeyJwk: JsonWebKey;
      mlkemEncapsulationKey?: string;
      mlkemCiphertext?: string;
    }
  | { kind: 'key_confirm'; senderId: string; epoch: number; macTag: string }
  | { kind: 'sas_confirm'; senderId: string; macTag: string }
  | { kind: 'sas_reject'; senderId: string; macTag?: string }
  | {
      kind: 'rekey_exchange';
      senderId: string;
      suite: E2eeSuite;
      epoch: number;
      rekeyNonce: string;
      publicKeyJwk: JsonWebKey;
      mlkemEncapsulationKey?: string;
      mlkemCiphertext?: string;
      authTag: string;
    }
  | { kind: 'typing'; senderId: string; isTyping: boolean }
  | { kind: 'call_signal'; senderId: string; envelope: EncryptedEnvelope }
  | { kind: 'activity_reset'; senderId: string; expiresAt: number };

function createVolatileId(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Multi-tab RoomTransport backed by BroadcastChannel with challenge-response invite proof.
 * The Host tab acts as the volatile in-memory 1:1 authority for the room.
 */
export class BroadcastChannelTransport implements RoomTransport {
  private readonly channelFactory: (name: string) => BroadcastChannelLike;
  private readonly joinTimeoutMs: number;
  private readonly listeners = new Set<(event: TransportEvent) => void>();
  private readonly clientId = createVolatileId();

  private channel: BroadcastChannelLike | null = null;
  private roomCode: string | null = null;
  private roomSessionId: string | null = null;
  private hostJoinAuthKey: string | null = null;
  private hostJoinAuthKeyBytes: Uint8Array | null = null;
  private pendingChallenges = new Map<string, PendingChallenge>();
  private pendingClientJoin: PendingClientJoin | null = null;
  private localParticipant: Participant | null = null;
  private hostParticipant: Participant | null = null;
  private guestParticipant: Participant | null = null;
  private mode: RoomMode = 'normal';
  private onionAddress?: string;
  private inactivityDurationMs = DEFAULT_INACTIVITY_MS;
  private expiresAt = 0;
  private pendingJoinTimeout: ReturnType<typeof setTimeout> | null = null;
  private pendingJoinRetryInterval: ReturnType<typeof setInterval> | null = null;
  private pendingJoinResolve: (() => void) | null = null;
  private disposed = false;

  constructor(options: BroadcastChannelTransportOptions = {}) {
    this.channelFactory =
      options.channelFactory ?? ((name: string) => new BroadcastChannel(name));
    this.joinTimeoutMs = options.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: TransportEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private getParticipants(): Participant[] {
    const list: Participant[] = [];
    if (this.hostParticipant) list.push(this.hostParticipant);
    if (this.guestParticipant) list.push(this.guestParticipant);
    return list;
  }

  private resetRoomState(): void {
    this.settlePendingJoin();
    if (this.channel) {
      this.channel.onmessage = null;
      this.channel.close();
      this.channel = null;
    }
    this.hostJoinAuthKeyBytes?.fill(0);
    this.hostJoinAuthKeyBytes = null;
    this.hostJoinAuthKey = null;
    this.roomSessionId = null;
    this.pendingChallenges.clear();
    this.pendingClientJoin = null;
    this.roomCode = null;
    this.localParticipant = null;
    this.hostParticipant = null;
    this.guestParticipant = null;
  }

  private openChannel(formattedCode: string): BroadcastChannelLike {
    const ch = this.channelFactory(`pulso:room:${formattedCode}`);
    ch.onmessage = (event: MessageEvent) => {
      this.handleWireMessage(event.data as WireMessage);
    };
    this.channel = ch;
    return ch;
  }

  async createRoom(params: CreateRoomParams): Promise<void> {
    if (this.disposed) return;
    if (!isValidRoomCode(params.roomCode)) {
      this.emit({ type: 'room_error', code: 'invalid_code' });
      return;
    }

    const formattedCode = formatRoomCode(params.roomCode);
    const joinAuthKey = await resolveJoinAuthKey({
      roomCode: formattedCode,
      secretKey: params.secretKey,
      joinAuthKey: params.joinAuthKey,
    });
    if (this.disposed) return;
    const keyBytes = joinAuthKey ? decodeBase64UrlStrict(joinAuthKey, JOIN_AUTH_KEY_BYTES) : null;
    if (!joinAuthKey || !keyBytes) {
      this.emit({ type: 'room_error', code: 'invalid_invite' });
      return;
    }

    this.resetRoomState();
    this.roomCode = formattedCode;
    this.roomSessionId = createRandomBase64Url(ROOM_SESSION_ID_BYTES);
    this.hostJoinAuthKey = joinAuthKey;
    this.hostJoinAuthKeyBytes = keyBytes;
    this.mode = params.mode;
    this.onionAddress = params.onionAddress;
    this.inactivityDurationMs = params.inactivityDurationMs ?? DEFAULT_INACTIVITY_MS;
    this.expiresAt = Date.now() + this.inactivityDurationMs;

    const host: Participant = {
      id: this.clientId,
      displayName: params.displayName,
      role: 'host',
      online: true,
    };

    this.localParticipant = host;
    this.hostParticipant = host;
    this.guestParticipant = null;

    this.openChannel(formattedCode);

    this.emit({
      type: 'room_joined',
      roomCode: formattedCode,
      roomSessionId: this.roomSessionId,
      participant: host,
      participants: this.getParticipants(),
      mode: this.mode,
      onionAddress: this.onionAddress,
      expiresAt: this.expiresAt,
    });
  }

  async joinRoom(params: JoinRoomParams): Promise<void> {
    if (this.disposed) return;
    if (!isValidRoomCode(params.roomCode)) {
      this.emit({ type: 'room_error', code: 'invalid_code' });
      return;
    }

    const formattedCode = formatRoomCode(params.roomCode);
    const joinAuthKey = await resolveJoinAuthKey({
      roomCode: formattedCode,
      secretKey: params.secretKey,
      joinAuthKey: params.joinAuthKey,
    });
    if (this.disposed) return;
    if (!joinAuthKey) {
      this.emit({ type: 'room_error', code: 'invalid_invite' });
      return;
    }

    this.resetRoomState();
    this.roomCode = formattedCode;
    this.pendingClientJoin = {
      roomCode: formattedCode,
      displayName: params.displayName,
      joinAuthKey,
      suppressRetryWhileAnswering: false,
    };
    const ch = this.openChannel(formattedCode);

    return new Promise<void>((resolve) => {
      this.pendingJoinResolve = resolve;
      const sendJoinInit = () => {
        if (
          !this.pendingJoinResolve ||
          this.channel !== ch ||
          this.pendingClientJoin?.suppressRetryWhileAnswering
        ) {
          return;
        }
        ch.postMessage({
          kind: 'join_init',
          requesterId: this.clientId,
        } satisfies WireMessage);
      };

      const retryIntervalMs = Math.min(350, Math.max(25, Math.floor(this.joinTimeoutMs / 3)));
      this.pendingJoinRetryInterval = setInterval(sendJoinInit, retryIntervalMs);

      this.pendingJoinTimeout = setTimeout(() => {
        if (this.pendingJoinResolve) {
          this.resetRoomState();
          this.emit({ type: 'room_error', code: 'room_not_found' });
        }
      }, this.joinTimeoutMs);

      sendJoinInit();
    });
  }

  private settlePendingJoin(): void {
    if (this.pendingJoinTimeout) {
      clearTimeout(this.pendingJoinTimeout);
      this.pendingJoinTimeout = null;
    }
    if (this.pendingJoinRetryInterval) {
      clearInterval(this.pendingJoinRetryInterval);
      this.pendingJoinRetryInterval = null;
    }
    const resolve = this.pendingJoinResolve;
    this.pendingJoinResolve = null;
    resolve?.();
  }

  private isAuthorizedPeer(senderId: string): boolean {
    if (senderId === this.clientId) return false;
    return (
      senderId === this.hostParticipant?.id || senderId === this.guestParticipant?.id
    );
  }

  private async verifyAndAcceptGuest(
    ch: BroadcastChannelLike,
    msg: Extract<WireMessage, { kind: 'join_request' }>,
  ): Promise<void> {
    if (
      this.localParticipant?.role !== 'host' ||
      !this.roomCode ||
      !this.roomSessionId ||
      !this.hostJoinAuthKey ||
      this.channel !== ch
    ) {
      return;
    }

    const challenge = this.pendingChallenges.get(msg.requesterId);
    this.pendingChallenges.delete(msg.requesterId);

    if (Date.now() >= this.expiresAt) {
      ch.postMessage({
        kind: 'join_rejected',
        targetId: msg.requesterId,
        code: 'room_expired',
      } satisfies WireMessage);
      return;
    }

    if (this.guestParticipant !== null && this.guestParticipant.id !== msg.requesterId) {
      ch.postMessage({
        kind: 'join_rejected',
        targetId: msg.requesterId,
        code: 'room_full',
      } satisfies WireMessage);
      return;
    }

    if (
      !challenge ||
      Date.now() > challenge.expiresAt ||
      challenge.roomSessionId !== this.roomSessionId ||
      msg.roomSessionId !== this.roomSessionId
    ) {
      ch.postMessage({
        kind: 'join_rejected',
        targetId: msg.requesterId,
        code: 'invalid_invite',
      } satisfies WireMessage);
      return;
    }

    const expectedProof = await computeJoinProof(this.hostJoinAuthKey, {
      roomCode: this.roomCode,
      roomSessionId: this.roomSessionId,
      challengeNonce: challenge.challengeNonce,
    });
    if (this.channel !== ch || this.localParticipant?.role !== 'host') {
      return;
    }

    const valid = constantTimeEqualBase64Url(
      msg.joinProof,
      expectedProof,
      JOIN_PROOF_BYTES,
    );

    if (!valid) {
      ch.postMessage({
        kind: 'join_rejected',
        targetId: msg.requesterId,
        code: 'invalid_invite',
      } satisfies WireMessage);
      return;
    }

    if (this.guestParticipant !== null && this.guestParticipant.id !== msg.requesterId) {
      ch.postMessage({
        kind: 'join_rejected',
        targetId: msg.requesterId,
        code: 'room_full',
      } satisfies WireMessage);
      return;
    }

    const guest: Participant = {
      id: msg.requesterId,
      displayName: msg.displayName,
      role: 'guest',
      online: true,
    };
    this.guestParticipant = guest;
    const participants = this.getParticipants();

    ch.postMessage({
      kind: 'join_accepted',
      targetId: msg.requesterId,
      roomCode: this.roomCode,
      roomSessionId: this.roomSessionId,
      participant: guest,
      participants,
      mode: this.mode,
      onionAddress: this.onionAddress,
      expiresAt: this.expiresAt,
      inactivityDurationMs: this.inactivityDurationMs,
    } satisfies WireMessage);

    this.emit({
      type: 'participant_joined',
      participant: guest,
      participants,
    });
  }

  private handleWireMessage(msg: WireMessage): void {
    if (!msg || typeof msg !== 'object') return;

    if (msg.kind === 'join_init') {
      if (
        this.localParticipant?.role !== 'host' ||
        !this.roomCode ||
        !this.roomSessionId ||
        !this.channel
      ) {
        return;
      }

      if (Date.now() >= this.expiresAt) {
        this.channel.postMessage({
          kind: 'join_rejected',
          targetId: msg.requesterId,
          code: 'room_expired',
        } satisfies WireMessage);
        return;
      }

      if (this.guestParticipant !== null && this.guestParticipant.id !== msg.requesterId) {
        this.channel.postMessage({
          kind: 'join_rejected',
          targetId: msg.requesterId,
          code: 'room_full',
        } satisfies WireMessage);
        return;
      }

      const challengeNonce = createRandomBase64Url(CHALLENGE_NONCE_BYTES);
      const expiresAt = Date.now() + JOIN_CHALLENGE_TTL_MS;
      this.pendingChallenges.set(msg.requesterId, {
        roomSessionId: this.roomSessionId,
        challengeNonce,
        expiresAt,
      });

      this.channel.postMessage({
        kind: 'join_challenge',
        targetId: msg.requesterId,
        roomCode: this.roomCode,
        roomSessionId: this.roomSessionId,
        challengeNonce,
        expiresAt,
      } satisfies WireMessage);
      return;
    }

    if (msg.kind === 'join_challenge') {
      const pending = this.pendingClientJoin;
      const ch = this.channel;
      if (
        msg.targetId !== this.clientId ||
        !this.pendingJoinResolve ||
        !pending ||
        pending.suppressRetryWhileAnswering ||
        pending.roomCode !== msg.roomCode ||
        !ch
      ) {
        return;
      }
      pending.suppressRetryWhileAnswering = true;
      void computeJoinProof(pending.joinAuthKey, {
        roomCode: msg.roomCode,
        roomSessionId: msg.roomSessionId,
        challengeNonce: msg.challengeNonce,
      }).then((joinProof) => {
        if (this.channel !== ch || this.pendingClientJoin !== pending || !this.pendingJoinResolve) {
          return;
        }
        ch.postMessage({
          kind: 'join_request',
          requesterId: this.clientId,
          roomSessionId: msg.roomSessionId,
          displayName: pending.displayName,
          joinProof,
        } satisfies WireMessage);
      });
      return;
    }

    if (msg.kind === 'join_request') {
      if (this.channel) {
        void this.verifyAndAcceptGuest(this.channel, msg);
      }
      return;
    }

    if (msg.kind === 'join_accepted') {
      if (msg.targetId !== this.clientId || !this.pendingJoinResolve) return;
      this.pendingClientJoin = null;
      this.roomSessionId = msg.roomSessionId;
      this.localParticipant = msg.participant;
      this.hostParticipant = msg.participants.find((p) => p.role === 'host') ?? null;
      this.guestParticipant = msg.participants.find((p) => p.role === 'guest') ?? null;
      this.mode = msg.mode;
      this.onionAddress = msg.onionAddress;
      this.expiresAt = msg.expiresAt;
      this.inactivityDurationMs = msg.inactivityDurationMs;
      this.settlePendingJoin();

      this.emit({
        type: 'room_joined',
        roomCode: msg.roomCode,
        roomSessionId: msg.roomSessionId,
        participant: msg.participant,
        participants: msg.participants,
        mode: msg.mode,
        onionAddress: msg.onionAddress,
        expiresAt: msg.expiresAt,
      });
      return;
    }

    if (msg.kind === 'join_rejected') {
      if (msg.targetId !== this.clientId || !this.pendingJoinResolve) return;
      this.resetRoomState();
      this.emit({ type: 'room_error', code: msg.code });
      return;
    }

    // Ignore all subsequent room traffic unless sender is an authorized participant
    if (!this.localParticipant || !this.isAuthorizedPeer(msg.senderId)) {
      return;
    }

    switch (msg.kind) {
      case 'participant_left': {
        if (msg.senderId === this.hostParticipant?.id) {
          this.resetRoomState();
          this.emit({ type: 'room_expired' });
          return;
        }
        if (msg.senderId === this.guestParticipant?.id) {
          this.guestParticipant = null;
          this.emit({
            type: 'participant_left',
            participantId: msg.senderId,
            participants: this.getParticipants(),
          });
        }
        break;
      }
      case 'room_expired': {
        this.resetRoomState();
        this.emit({ type: 'room_expired' });
        break;
      }
      case 'encrypted_message': {
        this.emit({ type: 'encrypted_message', envelope: msg.envelope });
        break;
      }
      case 'key_exchange': {
        this.emit({
          type: 'key_exchange',
          senderId: msg.senderId,
          suite: msg.suite,
          publicKeyJwk: msg.publicKeyJwk,
          ...(msg.mlkemEncapsulationKey
            ? { mlkemEncapsulationKey: msg.mlkemEncapsulationKey }
            : {}),
          ...(msg.mlkemCiphertext ? { mlkemCiphertext: msg.mlkemCiphertext } : {}),
        });
        break;
      }
      case 'key_confirm': {
        this.emit({
          type: 'key_confirm',
          senderId: msg.senderId,
          epoch: msg.epoch,
          macTag: msg.macTag,
        });
        break;
      }
      case 'sas_confirm': {
        this.emit({
          type: 'sas_confirm',
          senderId: msg.senderId,
          macTag: msg.macTag,
        });
        break;
      }
      case 'sas_reject': {
        this.emit({
          type: 'sas_reject',
          senderId: msg.senderId,
          ...(msg.macTag !== undefined ? { macTag: msg.macTag } : {}),
        });
        break;
      }
      case 'rekey_exchange': {
        this.emit({
          type: 'rekey_exchange',
          senderId: msg.senderId,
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
      }
      case 'typing': {
        this.emit({
          type: 'typing',
          participantId: msg.senderId,
          isTyping: msg.isTyping,
        });
        break;
      }
      case 'call_signal': {
        if (this.mode === 'tor') return;
        this.emit({
          type: 'call_signal',
          envelope: { ...msg.envelope, senderId: msg.senderId },
        });
        break;
      }
      case 'activity_reset': {
        this.expiresAt = msg.expiresAt;
        this.emit({ type: 'activity_reset', expiresAt: msg.expiresAt });
        break;
      }
    }
  }

  async leaveRoom(): Promise<void> {
    if (this.channel && this.localParticipant) {
      this.channel.postMessage({
        kind: 'participant_left',
        senderId: this.localParticipant.id,
      } satisfies WireMessage);
    }
    this.resetRoomState();
  }

  async expireRoom(): Promise<void> {
    if (this.channel && this.localParticipant) {
      this.channel.postMessage({
        kind: 'room_expired',
        senderId: this.localParticipant.id,
      } satisfies WireMessage);
    }
    this.resetRoomState();
  }

  async sendEncryptedMessage(envelope: EncryptedEnvelope): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    this.channel.postMessage({
      kind: 'encrypted_message',
      senderId: this.localParticipant.id,
      envelope,
    } satisfies WireMessage);
  }

  async sendKeyExchange(
    publicKeyJwk: JsonWebKey,
    options?: SendKeyExchangeOptions,
  ): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    this.channel.postMessage({
      kind: 'key_exchange',
      senderId: this.localParticipant.id,
      suite: options?.suite ?? E2EE_SUITE_V2,
      publicKeyJwk,
      ...(options?.mlkemEncapsulationKey
        ? { mlkemEncapsulationKey: options.mlkemEncapsulationKey }
        : {}),
      ...(options?.mlkemCiphertext ? { mlkemCiphertext: options.mlkemCiphertext } : {}),
    } satisfies WireMessage);
  }

  async sendKeyConfirm(params: { epoch: number; macTag: string }): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    this.channel.postMessage({
      kind: 'key_confirm',
      senderId: this.localParticipant.id,
      epoch: params.epoch,
      macTag: params.macTag,
    } satisfies WireMessage);
  }

  async sendSasConfirm(params: { macTag: string }): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    this.channel.postMessage({
      kind: 'sas_confirm',
      senderId: this.localParticipant.id,
      macTag: params.macTag,
    } satisfies WireMessage);
  }

  async sendSasReject(params?: { macTag?: string }): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    this.channel.postMessage({
      kind: 'sas_reject',
      senderId: this.localParticipant.id,
      ...(params?.macTag !== undefined ? { macTag: params.macTag } : {}),
    } satisfies WireMessage);
  }

  async sendRekeyExchange(params: {
    suite?: E2eeSuite;
    epoch: number;
    rekeyNonce: string;
    publicKeyJwk: JsonWebKey;
    mlkemEncapsulationKey?: string;
    mlkemCiphertext?: string;
    authTag: string;
  }): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    this.channel.postMessage({
      kind: 'rekey_exchange',
      senderId: this.localParticipant.id,
      suite: params.suite ?? E2EE_SUITE_V2,
      epoch: params.epoch,
      rekeyNonce: params.rekeyNonce,
      publicKeyJwk: params.publicKeyJwk,
      ...(params.mlkemEncapsulationKey
        ? { mlkemEncapsulationKey: params.mlkemEncapsulationKey }
        : {}),
      ...(params.mlkemCiphertext ? { mlkemCiphertext: params.mlkemCiphertext } : {}),
      authTag: params.authTag,
    } satisfies WireMessage);
  }

  async setTyping(isTyping: boolean): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    this.channel.postMessage({
      kind: 'typing',
      senderId: this.localParticipant.id,
      isTyping,
    } satisfies WireMessage);
  }

  async sendCallSignal(envelope: EncryptedEnvelope): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    if (this.mode === 'tor') {
      this.emit({
        type: 'room_error',
        code: 'tor_video_blocked',
        message: 'Video calls are blocked in Tor mode',
      });
      return;
    }
    this.channel.postMessage({
      kind: 'call_signal',
      senderId: this.localParticipant.id,
      envelope,
    } satisfies WireMessage);
  }

  async notifyActivity(): Promise<void> {
    if (!this.channel || !this.localParticipant) return;
    this.expiresAt = Date.now() + this.inactivityDurationMs;
    this.channel.postMessage({
      kind: 'activity_reset',
      senderId: this.localParticipant.id,
      expiresAt: this.expiresAt,
    } satisfies WireMessage);
    this.emit({ type: 'activity_reset', expiresAt: this.expiresAt });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    void this.leaveRoom();
    this.listeners.clear();
  }
}
