import type {
  CallSignal,
  CallSignalType,
  E2eeSuite,
  IceServerConfig,
  Participant,
  ParticipantRole,
  RoomErrorCode,
  RoomExpiryReason,
  RoomMode,
  RuntimeInfo,
  TurnProvider,
  WireEncryptedEnvelope,
} from '../../shared/protocol';

export type {
  CallSignal,
  CallSignalType,
  E2eeSuite,
  IceServerConfig,
  Participant,
  ParticipantRole,
  RoomErrorCode,
  RoomExpiryReason,
  RoomMode,
  RuntimeInfo,
  TurnProvider,
  WireEncryptedEnvelope,
};

export interface EphemeralMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderRole: ParticipantRole;
  text: string;
  createdAt: number;
}

export type EncryptedEnvelope = WireEncryptedEnvelope;

export type ConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'waiting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'expired'
  | 'error';

export type CallLayout = 'hybrid' | 'pip' | 'focus';

export type Locale = 'pt-br' | 'en' | 'es' | 'zh-CN';

export type Theme = 'light' | 'dark';

export type TransportEvent =
  | {
      type: 'room_joined';
      roomCode: string;
      roomSessionId?: string;
      participant: Participant;
      participants: Participant[];
      mode: RoomMode;
      onionAddress?: string;
      expiresAt: number;
      iceServers?: IceServerConfig[];
    }
  | {
      type: 'participant_joined';
      participant: Participant;
      participants: Participant[];
    }
  | {
      type: 'participant_left';
      participantId: string;
      participants: Participant[];
    }
  | {
      type: 'encrypted_message';
      envelope: EncryptedEnvelope;
    }
  | {
      type: 'key_exchange';
      senderId: string;
      suite?: E2eeSuite;
      publicKeyJwk: JsonWebKey;
      mlkemEncapsulationKey?: string;
      mlkemCiphertext?: string;
    }
  | {
      type: 'key_confirm';
      senderId: string;
      epoch: number;
      macTag: string;
    }
  | {
      type: 'sas_confirm';
      senderId: string;
      macTag: string;
    }
  | {
      type: 'sas_reject';
      senderId: string;
      macTag?: string;
    }
  | {
      type: 'rekey_exchange';
      senderId: string;
      suite: E2eeSuite;
      epoch: number;
      rekeyNonce: string;
      publicKeyJwk: JsonWebKey;
      mlkemEncapsulationKey?: string;
      mlkemCiphertext?: string;
      authTag: string;
    }
  | {
      type: 'typing';
      participantId: string;
      isTyping: boolean;
    }
  | {
      type: 'call_signal';
      envelope: EncryptedEnvelope;
    }
  | {
      type: 'activity_reset';
      expiresAt: number;
    }
  | {
      type: 'room_expired';
      reason?: RoomExpiryReason;
    }
  | {
      type: 'room_error';
      code: RoomErrorCode;
      message?: string;
    }
  | {
      type: 'reconnecting';
      participantId?: string;
    }
  | {
      type: 'reconnected';
      roomCode: string;
      roomSessionId?: string;
      participant: Participant;
      participants: Participant[];
      mode: RoomMode;
      onionAddress?: string;
      expiresAt: number;
      iceServers?: IceServerConfig[];
    }
  | {
      type: 'participant_reconnected';
      participant: Participant;
      participants: Participant[];
    };
