import type {
  CallSignal,
  E2eeSuite,
  EncryptedEnvelope,
  RoomMode,
  TransportEvent,
} from '../domain/types';

export interface CreateRoomParams {
  roomCode: string;
  displayName: string;
  mode: RoomMode;
  secretKey?: string;
  joinAuthKey?: string;
  onionAddress?: string;
  inactivityDurationMs?: number;
}

export interface JoinRoomParams {
  roomCode: string;
  displayName: string;
  secretKey?: string;
  joinAuthKey?: string;
}

export interface SendKeyExchangeOptions {
  suite?: E2eeSuite;
  mlkemEncapsulationKey?: string;
  mlkemCiphertext?: string;
}

export interface RoomTransport {
  createRoom(params: CreateRoomParams): Promise<void>;
  joinRoom(params: JoinRoomParams): Promise<void>;
  leaveRoom(): Promise<void>;
  expireRoom?(): Promise<void>;
  sendEncryptedMessage(envelope: EncryptedEnvelope): Promise<void>;
  sendKeyExchange(publicKeyJwk: JsonWebKey, options?: SendKeyExchangeOptions): Promise<void>;
  sendKeyConfirm?(params: { epoch: number; macTag: string }): Promise<void>;
  sendSasConfirm?(params: { macTag: string }): Promise<void>;
  sendSasReject?(params?: { macTag?: string }): Promise<void>;
  sendRekeyExchange?(params: {
    suite?: E2eeSuite;
    epoch: number;
    rekeyNonce: string;
    publicKeyJwk: JsonWebKey;
    mlkemEncapsulationKey?: string;
    mlkemCiphertext?: string;
    authTag: string;
  }): Promise<void>;
  setTyping(isTyping: boolean): Promise<void>;
  sendCallSignal(signal: CallSignal): Promise<void>;
  notifyActivity(): Promise<void>;
  subscribe(listener: (event: TransportEvent) => void): () => void;
  dispose(): void;
}
