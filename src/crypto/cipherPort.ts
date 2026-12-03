import type { E2eeSuite, EncryptedEnvelope, ParticipantRole } from '../domain/types';

export const E2EE_PROTOCOL_VERSION = 2 as const;
export const MAX_MESSAGES_PER_EPOCH = 2_147_483_647;

export class E2eeCounterExhaustedError extends Error {
  readonly code = 'E2EE_COUNTER_EXHAUSTED' as const;

  constructor(message = 'AES-GCM per-epoch message counter ceiling reached; re-key required') {
    super(message);
    this.name = 'E2eeCounterExhaustedError';
  }
}

export interface E2eeEncryptContext {
  roomCode: string;
  senderId: string;
  senderRole: ParticipantRole;
}

export interface CreateE2eeSessionOptions {
  role: ParticipantRole;
  roomCode: string;
  roomSessionId: string;
  localParticipantId: string;
  secretKey: string | Uint8Array;
  maxMessagesPerEpoch?: number;
}

export interface E2eeInitResult {
  version: typeof E2EE_PROTOCOL_VERSION;
  suite: E2eeSuite;
  publicKeyJwk: JsonWebKey;
  mlkemEncapsulationKey?: string;
}

export interface PeerKeyExchangeInput {
  peerParticipantId: string;
  suite: E2eeSuite;
  publicKeyJwk: JsonWebKey;
  mlkemEncapsulationKey?: string;
  mlkemCiphertext?: string;
}

export interface E2eeKeyExchangeResponse {
  version: typeof E2EE_PROTOCOL_VERSION;
  suite: E2eeSuite;
  publicKeyJwk: JsonWebKey;
  mlkemCiphertext: string;
}

export interface E2eeHandshakeResult {
  epoch: number;
  keyConfirmMacTag: string;
  responseKeyExchange?: E2eeKeyExchangeResponse;
}

export interface RekeyExchangeMessage {
  version: typeof E2EE_PROTOCOL_VERSION;
  suite: E2eeSuite;
  epoch: number;
  rekeyNonce: string;
  publicKeyJwk: JsonWebKey;
  mlkemEncapsulationKey?: string;
  mlkemCiphertext?: string;
  authTag: string;
}

export interface PeerRekeyExchangeInput {
  senderId?: string;
  suite: E2eeSuite;
  epoch: number;
  rekeyNonce: string;
  publicKeyJwk: JsonWebKey;
  mlkemEncapsulationKey?: string;
  mlkemCiphertext?: string;
  authTag: string;
}

export interface RekeyResponseResult {
  epoch: number;
  keyConfirmMacTag: string;
  responseRekeyExchange: RekeyExchangeMessage;
}

export interface RekeyCompletionResult {
  epoch: number;
  keyConfirmMacTag: string;
}

export interface E2eeSession {
  init(): Promise<E2eeInitResult>;
  completeKeyExchange(peer: PeerKeyExchangeInput): Promise<E2eeHandshakeResult>;
  verifyKeyConfirm(epoch: number, macTag: string): Promise<string>;
  confirmLocalSas(): Promise<string>;
  verifyPeerSasConfirm(macTag: string, senderId?: string): Promise<boolean>;
  rejectLocalSas(): Promise<string | undefined>;
  verifyPeerSasReject(macTag: string, senderId?: string): Promise<boolean>;
  initiateRekey(): Promise<RekeyExchangeMessage>;
  respondToRekey(peerRekey: PeerRekeyExchangeInput): Promise<RekeyResponseResult>;
  completeRekey(peerRekey: PeerRekeyExchangeInput): Promise<RekeyCompletionResult>;
  isKeyConfirmed(): boolean;
  isSasVerified(): boolean;
  isApplicationReady(): boolean;
  isReady(): boolean;
  isRekeyPending(): boolean;
  needsRekey(): boolean;
  getEpoch(): number;
  getSuite(): E2eeSuite;
  getSasCode(): string | null;
  getPeerParticipantId(): string | null;
  getMediaRootKey(): CryptoKey | null;
  encrypt(plaintext: string, context: E2eeEncryptContext): Promise<EncryptedEnvelope>;
  decrypt(envelope: EncryptedEnvelope): Promise<string>;
  encryptSignal(plaintext: string, context: E2eeEncryptContext): Promise<EncryptedEnvelope>;
  decryptSignal(envelope: EncryptedEnvelope): Promise<string>;
  destroy(): void;
}

export { computeJoinProof, deriveJoinAuthKey } from '../../shared/joinAuth';
export { createE2eeSession } from './e2eeSession';
