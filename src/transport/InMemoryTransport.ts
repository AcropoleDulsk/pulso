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

interface InMemoryRoom {
  roomCode: string;
  roomSessionId: string;
  joinAuthKey: string;
  joinAuthKeyBytes: Uint8Array;
  mode: RoomMode;
  onionAddress?: string;
  inactivityDurationMs: number;
  expiresAt: number;
  host: InMemoryClient;
  guest: InMemoryClient | null;
}

/**
 * Deterministic in-memory hub producing paired or multi-client RoomTransport
 * instances for Vitest UI integration tests, enforcing the same server-blind invite proof contract.
 */
export class InMemoryTransportHub {
  private readonly rooms = new Map<string, InMemoryRoom>();
  private clientCounter = 0;

  createTransport(): RoomTransport {
    this.clientCounter += 1;
    const id = `mem-client-${this.clientCounter}`;
    return new InMemoryClient(this, id);
  }

  /** @internal */
  async _createRoom(client: InMemoryClient, params: CreateRoomParams): Promise<void> {
    if (!isValidRoomCode(params.roomCode)) {
      client._emit({ type: 'room_error', code: 'invalid_code' });
      return;
    }

    const code = formatRoomCode(params.roomCode);
    const joinAuthKey = await resolveJoinAuthKey({
      roomCode: code,
      secretKey: params.secretKey,
      joinAuthKey: params.joinAuthKey,
    });
    const joinAuthKeyBytes = joinAuthKey
      ? decodeBase64UrlStrict(joinAuthKey, JOIN_AUTH_KEY_BYTES)
      : null;
    if (!joinAuthKey || !joinAuthKeyBytes) {
      client._emit({ type: 'room_error', code: 'invalid_invite' });
      return;
    }

    const durationMs = params.inactivityDurationMs ?? DEFAULT_INACTIVITY_MS;
    const expiresAt = Date.now() + durationMs;
    const roomSessionId = createRandomBase64Url(ROOM_SESSION_ID_BYTES);

    const participant: Participant = {
      id: client.id,
      displayName: params.displayName,
      role: 'host',
      online: true,
    };

    const room: InMemoryRoom = {
      roomCode: code,
      roomSessionId,
      joinAuthKey,
      joinAuthKeyBytes,
      mode: params.mode,
      onionAddress: params.onionAddress,
      inactivityDurationMs: durationMs,
      expiresAt,
      host: client,
      guest: null,
    };

    this.rooms.set(code, room);
    client._setRoom(code, participant);
    client._emit({
      type: 'room_joined',
      roomCode: code,
      roomSessionId,
      participant,
      participants: [participant],
      mode: room.mode,
      onionAddress: room.onionAddress,
      expiresAt: room.expiresAt,
    });
  }

  /** @internal */
  async _joinRoom(client: InMemoryClient, params: JoinRoomParams): Promise<void> {
    if (!isValidRoomCode(params.roomCode)) {
      client._emit({ type: 'room_error', code: 'invalid_code' });
      return;
    }

    const code = formatRoomCode(params.roomCode);
    const joinAuthKey = await resolveJoinAuthKey({
      roomCode: code,
      secretKey: params.secretKey,
      joinAuthKey: params.joinAuthKey,
    });
    if (!joinAuthKey) {
      client._emit({ type: 'room_error', code: 'invalid_invite' });
      return;
    }

    const room = this.rooms.get(code);
    if (!room) {
      client._emit({ type: 'room_error', code: 'room_not_found' });
      return;
    }

    if (Date.now() >= room.expiresAt) {
      this._deleteRoom(code, room);
      client._emit({ type: 'room_error', code: 'room_expired' });
      return;
    }

    if (room.guest !== null && room.guest !== client) {
      // Strict 1:1 privacy: reject without leaking messages or participant metadata
      client._emit({ type: 'room_error', code: 'room_full' });
      return;
    }

    const challengeNonce = createRandomBase64Url(CHALLENGE_NONCE_BYTES);
    const presentedProof = await computeJoinProof(joinAuthKey, {
      roomCode: code,
      roomSessionId: room.roomSessionId,
      challengeNonce,
    });
    const expectedProof = await computeJoinProof(room.joinAuthKey, {
      roomCode: code,
      roomSessionId: room.roomSessionId,
      challengeNonce,
    });

    const valid = constantTimeEqualBase64Url(
      presentedProof,
      expectedProof,
      JOIN_PROOF_BYTES,
    );

    if (this.rooms.get(code) !== room || Date.now() >= room.expiresAt) {
      client._emit({ type: 'room_error', code: 'room_expired' });
      return;
    }

    if (room.guest !== null && room.guest !== client) {
      client._emit({ type: 'room_error', code: 'room_full' });
      return;
    }

    if (!valid) {
      client._emit({ type: 'room_error', code: 'invalid_invite' });
      return;
    }

    const guestParticipant: Participant = {
      id: client.id,
      displayName: params.displayName,
      role: 'guest',
      online: true,
    };

    room.guest = client;
    client._setRoom(code, guestParticipant);

    const participants = this._getParticipants(room);

    client._emit({
      type: 'room_joined',
      roomCode: code,
      roomSessionId: room.roomSessionId,
      participant: guestParticipant,
      participants,
      mode: room.mode,
      onionAddress: room.onionAddress,
      expiresAt: room.expiresAt,
    });

    room.host._emit({
      type: 'participant_joined',
      participant: guestParticipant,
      participants,
    });
  }

  /** @internal */
  _leaveRoom(client: InMemoryClient): void {
    const code = client.currentRoomCode;
    if (!code) return;
    const room = this.rooms.get(code);
    client._clearRoom();
    if (!room) return;

    if (room.host === client) {
      this._deleteRoom(code, room);
      if (room.guest) {
        room.guest._clearRoom();
        room.guest._emit({ type: 'room_expired' });
      }
      return;
    }

    if (room.guest === client) {
      room.guest = null;
      room.host._emit({
        type: 'participant_left',
        participantId: client.id,
        participants: this._getParticipants(room),
      });
    }
  }

  /** @internal */
  _expireRoom(client: InMemoryClient): void {
    const code = client.currentRoomCode;
    if (!code) return;
    const room = this.rooms.get(code);
    client._clearRoom();
    if (!room) return;

    this._deleteRoom(code, room);
    const peer = room.host === client ? room.guest : room.guest === client ? room.host : null;
    if (peer) {
      peer._clearRoom();
      peer._emit({ type: 'room_expired' });
    }
  }

  /** @internal */
  _forwardToPeer(sender: InMemoryClient, event: TransportEvent): void {
    const code = sender.currentRoomCode;
    if (!code) return;
    const room = this.rooms.get(code);
    if (!room) return;

    if (event.type === 'call_signal') {
      if (room.mode === 'tor') {
        sender._emit({
          type: 'room_error',
          code: 'tor_video_blocked',
          message: 'Video calls are blocked in Tor mode',
        });
        return;
      }
      const peer = room.host === sender ? room.guest : room.guest === sender ? room.host : null;
      if (!peer || !sender.participant) return;
      peer._emit({
        type: 'call_signal',
        envelope: {
          ...event.envelope,
          roomCode: room.roomCode,
          senderId: sender.participant.id,
          senderRole: sender.participant.role,
        },
      });
      return;
    }

    const peer = room.host === sender ? room.guest : room.guest === sender ? room.host : null;
    if (peer) {
      peer._emit(event);
    }
  }

  /** @internal */
  _notifyActivity(sender: InMemoryClient): void {
    const code = sender.currentRoomCode;
    if (!code) return;
    const room = this.rooms.get(code);
    if (!room) return;
    room.expiresAt = Date.now() + room.inactivityDurationMs;
    const event: TransportEvent = { type: 'activity_reset', expiresAt: room.expiresAt };
    room.host._emit(event);
    room.guest?._emit(event);
  }

  private _deleteRoom(code: string, room: InMemoryRoom): void {
    room.joinAuthKeyBytes.fill(0);
    this.rooms.delete(code);
  }

  private _getParticipants(room: InMemoryRoom): Participant[] {
    const list: Participant[] = [];
    if (room.host.participant) list.push(room.host.participant);
    if (room.guest?.participant) list.push(room.guest.participant);
    return list;
  }
}

class InMemoryClient implements RoomTransport {
  readonly id: string;
  currentRoomCode: string | null = null;
  participant: Participant | null = null;

  private readonly hub: InMemoryTransportHub;
  private readonly listeners = new Set<(event: TransportEvent) => void>();
  private disposed = false;

  constructor(hub: InMemoryTransportHub, id: string) {
    this.hub = hub;
    this.id = id;
  }

  /** @internal */
  _setRoom(roomCode: string, participant: Participant): void {
    this.currentRoomCode = roomCode;
    this.participant = participant;
  }

  /** @internal */
  _clearRoom(): void {
    this.currentRoomCode = null;
    this.participant = null;
  }

  /** @internal */
  _emit(event: TransportEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async createRoom(params: CreateRoomParams): Promise<void> {
    if (this.disposed) return;
    await this.hub._createRoom(this, params);
  }

  async joinRoom(params: JoinRoomParams): Promise<void> {
    if (this.disposed) return;
    await this.hub._joinRoom(this, params);
  }

  async leaveRoom(): Promise<void> {
    this.hub._leaveRoom(this);
  }

  async expireRoom(): Promise<void> {
    this.hub._expireRoom(this);
  }

  async sendEncryptedMessage(envelope: EncryptedEnvelope): Promise<void> {
    if (this.disposed) return;
    this.hub._forwardToPeer(this, { type: 'encrypted_message', envelope });
  }

  async sendKeyExchange(
    publicKeyJwk: JsonWebKey,
    options?: SendKeyExchangeOptions,
  ): Promise<void> {
    if (this.disposed || !this.participant) return;
    this.hub._forwardToPeer(this, {
      type: 'key_exchange',
      senderId: this.participant.id,
      suite: options?.suite ?? E2EE_SUITE_V2,
      publicKeyJwk,
      ...(options?.mlkemEncapsulationKey
        ? { mlkemEncapsulationKey: options.mlkemEncapsulationKey }
        : {}),
      ...(options?.mlkemCiphertext ? { mlkemCiphertext: options.mlkemCiphertext } : {}),
    });
  }

  async sendKeyConfirm(params: { epoch: number; macTag: string }): Promise<void> {
    if (this.disposed || !this.participant) return;
    this.hub._forwardToPeer(this, {
      type: 'key_confirm',
      senderId: this.participant.id,
      epoch: params.epoch,
      macTag: params.macTag,
    });
  }

  async sendSasConfirm(params: { macTag: string }): Promise<void> {
    if (this.disposed || !this.participant) return;
    this.hub._forwardToPeer(this, {
      type: 'sas_confirm',
      senderId: this.participant.id,
      macTag: params.macTag,
    });
  }

  async sendSasReject(params?: { macTag?: string }): Promise<void> {
    if (this.disposed || !this.participant) return;
    this.hub._forwardToPeer(this, {
      type: 'sas_reject',
      senderId: this.participant.id,
      ...(params?.macTag !== undefined ? { macTag: params.macTag } : {}),
    });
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
    if (this.disposed || !this.participant) return;
    this.hub._forwardToPeer(this, {
      type: 'rekey_exchange',
      senderId: this.participant.id,
      suite: params.suite ?? E2EE_SUITE_V2,
      epoch: params.epoch,
      rekeyNonce: params.rekeyNonce,
      publicKeyJwk: params.publicKeyJwk,
      ...(params.mlkemEncapsulationKey
        ? { mlkemEncapsulationKey: params.mlkemEncapsulationKey }
        : {}),
      ...(params.mlkemCiphertext ? { mlkemCiphertext: params.mlkemCiphertext } : {}),
      authTag: params.authTag,
    });
  }

  async setTyping(isTyping: boolean): Promise<void> {
    if (this.disposed || !this.participant) return;
    this.hub._forwardToPeer(this, {
      type: 'typing',
      participantId: this.participant.id,
      isTyping,
    });
  }

  async sendCallSignal(envelope: EncryptedEnvelope): Promise<void> {
    if (this.disposed) return;
    this.hub._forwardToPeer(this, { type: 'call_signal', envelope });
  }

  async notifyActivity(): Promise<void> {
    if (this.disposed) return;
    this.hub._notifyActivity(this);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.hub._leaveRoom(this);
    this.listeners.clear();
  }
}
