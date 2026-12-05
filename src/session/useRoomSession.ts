import { useCallback, useEffect, useRef, useState } from 'react';
import {
  INVITE_SECRET_BYTES,
  decodeBase64UrlStrict,
  deriveJoinAuthKey,
  encodeBase64Url,
} from '../../shared/joinAuth';
import { E2EE_SUITE_V2 } from '../../shared/protocol';
import {
  E2eeCounterExhaustedError,
  createE2eeSession,
  type E2eeInitResult,
  type E2eeSession,
} from '../crypto/cipherPort';
import { buildInviteUrl, parseInviteInput, parseInviteUrl } from '../domain/inviteLink';
import { normalizeOnionAddress } from '../domain/onionAddress';
import { generateRoomCode } from '../domain/roomCode';
import type {
  CallSignal,
  ConnectionStatus,
  E2eeSuite,
  EphemeralMessage,
  IceServerConfig,
  Locale,
  Participant,
  RoomErrorCode,
  RoomExpiryReason,
  RoomMode,
  RuntimeInfo,
  TransportEvent,
} from '../domain/types';
import {
  parseDecryptedCallSignalPayload,
  serializeCallSignalPayload,
} from '../media/callSignalCodec';
import { createDefaultTransport } from '../transport/createDefaultTransport';
import type { RoomTransport } from '../transport/RoomTransport';
import {
  computeRemainingMs,
  DEFAULT_INACTIVITY_DURATION_MS,
  getInactivityAlertLevel,
  type InactivityAlertLevel,
} from './inactivityTimer';

const DEFAULT_DISPLAY_NAME = 'Visitante';
const TYPING_IDLE_TIMEOUT_MS = 2500;
const REMOTE_TYPING_TIMEOUT_MS = 4000;

export type E2eeState =
  | 'waiting_peer'
  | 'handshaking'
  | 'awaiting_sas'
  | 'verified'
  | 'mitm_blocked';

export type MitmBlockReason =
  | 'key_confirm_failed'
  | 'unsupported_suite'
  | 'handshake_failed'
  | 'rekey_init_failed'
  | 'missing_session_secret'
  | 'session_init_failed'
  | 'reconnect_continuity_broken'
  | 'peer_sas_rejected'
  | 'rekey_unauthorized'
  | 'rekey_failed'
  | 'counter_exhausted'
  | 'local_sas_rejected';

function generateSecretKeyBytes(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(INVITE_SECRET_BYTES);
  crypto.getRandomValues(bytes);
  return bytes;
}

function createMessageId(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function clearBrowserRoomUrl(): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  const hasRoomParam = url.searchParams.has('room');
  const hasModeParam = url.searchParams.has('mode');
  const hasOnionParam = url.searchParams.has('onion');
  const hasKeyHash = url.hash.includes('k=');
  if (!hasRoomParam && !hasModeParam && !hasOnionParam && !hasKeyHash) return;

  url.searchParams.delete('room');
  url.searchParams.delete('mode');
  url.searchParams.delete('onion');
  if (hasKeyHash) {
    url.hash = '';
  }
  const nextRelativeUrl = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(null, '', nextRelativeUrl || '/');
}

export interface UseRoomSessionOptions {
  transport?: RoomTransport;
  initialUrl?: string;
  inactivityDurationMs?: number;
  initialLocale?: Locale;
  defaultDisplayName?: string;
  runtimeInfo?: RuntimeInfo;
}

export interface CreateRoomOptions {
  mode?: RoomMode;
  onionAddress?: string;
}

export interface RoomSessionState {
  transport: RoomTransport;
  status: ConnectionStatus;
  roomCode: string | null;
  roomMode: RoomMode;
  onionAddress: string | null;
  inviteUrl: string | null;
  iceServers: IceServerConfig[];
  localParticipant: Participant | null;
  participants: Participant[];
  messages: EphemeralMessage[];
  typingParticipantName: string | null;
  errorCode: RoomErrorCode | null;
  expiryReason: RoomExpiryReason | null;
  isHost: boolean;
  sasCode: string | null;
  e2eeReady: boolean;
  e2eeState: E2eeState;
  e2eeEpoch: number;
  mediaRootKey: CryptoKey | null;
  localSasConfirmed: boolean;
  peerSasConfirmed: boolean;
  hasLinkSecret: boolean;
  inactivityRemainingMs: number;
  inactivityAlertLevel: InactivityAlertLevel;
  inactivityDurationMs: number;
  createRoom: (displayName?: string, mode?: RoomMode, options?: CreateRoomOptions) => Promise<void>;
  joinRoom: (rawCode: string, displayName?: string, secretKey?: string) => Promise<void>;
  sendMessage: (text: string) => Promise<void>;
  sendCallSignal: (signal: CallSignal) => Promise<void>;
  subscribeCallSignals: (listener: (signal: CallSignal) => void) => () => void;
  confirmSas: () => Promise<void>;
  rejectSas: () => Promise<void>;
  setTyping: (isTyping: boolean) => void;
  renewActivity: () => Promise<void>;
  leaveRoom: () => Promise<void>;
  returnToEntry: () => void;
  clearError: () => void;
}

interface PendingKeyExchange {
  senderId: string;
  suite?: E2eeSuite;
  publicKeyJwk: JsonWebKey;
  mlkemEncapsulationKey?: string;
  mlkemCiphertext?: string;
}

interface PendingKeyConfirm {
  senderId: string;
  epoch: number;
  macTag: string;
}

interface PendingSasConfirm {
  senderId: string;
  macTag: string;
}

export function useRoomSession(options: UseRoomSessionOptions = {}): RoomSessionState {
  const transportRef = useRef<RoomTransport | null>(null);
  if (!transportRef.current) {
    transportRef.current = options.transport ?? createDefaultTransport();
  }
  const transport = transportRef.current;

  const e2eeRef = useRef<E2eeSession | null>(null);
  const sessionGenRef = useRef(0);
  const mountedRef = useRef(false);
  const effectEpochRef = useRef(0);
  const secretKeyBytesRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const pendingAutoJoinRef = useRef<{
    sourceUrl?: string;
    roomCode: string;
    secretKeyBytes: Uint8Array<ArrayBuffer>;
    mode: RoomMode;
    onionAddress: string | null;
  } | null>(null);
  const roomCodeRef = useRef<string | null>(null);
  const roomSessionIdRef = useRef<string | null>(null);
  const localParticipantRef = useRef<Participant | null>(null);
  const peerParticipantIdRef = useRef<string | null>(null);
  const participantsRef = useRef<Map<string, string>>(new Map());
  const defaultDisplayNameRef = useRef(options.defaultDisplayName ?? DEFAULT_DISPLAY_NAME);
  defaultDisplayNameRef.current = options.defaultDisplayName ?? DEFAULT_DISPLAY_NAME;
  const runtimeInfoRef = useRef<RuntimeInfo | undefined>(options.runtimeInfo);
  runtimeInfoRef.current = options.runtimeInfo;

  const localInitRef = useRef<E2eeInitResult | null>(null);
  const peerPresentRef = useRef(false);
  const sentLocalKeyRef = useRef(false);
  const pendingPeerKeyRef = useRef<PendingKeyExchange | null>(null);
  const pendingPeerKeyConfirmRef = useRef<PendingKeyConfirm | null>(null);
  const pendingPeerSasConfirmRef = useRef<PendingSasConfirm | null>(null);
  const cryptoChainRef = useRef<Promise<void>>(Promise.resolve());
  const callSignalListenersRef = useRef<Set<(signal: CallSignal) => void>>(new Set());
  const e2eeStateRef = useRef<E2eeState>('waiting_peer');
  const sasRejectInFlightRef = useRef(false);

  const autoJoinAttemptedRef = useRef(false);
  const initialInviteModeRef = useRef<RoomMode>('normal');
  const initialOnionRef = useRef<string | null>(null);
  const roomModeRef = useRef<RoomMode>('normal');
  const onionAddressRef = useRef<string | null>(null);
  const localIsTypingRef = useRef(false);
  const localTypingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remoteTypingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectiveDurationMs = options.inactivityDurationMs ?? DEFAULT_INACTIVITY_DURATION_MS;
  const [status, setStatus] = useState<ConnectionStatus>('idle');
  const [roomCode, setRoomCode] = useState<string | null>(null);
  const [roomMode, setRoomMode] = useState<RoomMode>('normal');
  const [onionAddress, setOnionAddress] = useState<string | null>(null);
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [iceServers, setIceServers] = useState<IceServerConfig[]>([]);
  const [localParticipant, setLocalParticipant] = useState<Participant | null>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [messages, setMessages] = useState<EphemeralMessage[]>([]);
  const [typingParticipantId, setTypingParticipantId] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<RoomErrorCode | null>(null);
  const [expiryReason, setExpiryReason] = useState<RoomExpiryReason | null>(null);
  const [sasCode, setSasCode] = useState<string | null>(null);
  const [e2eeReady, setE2eeReady] = useState(false);
  const [e2eeState, setE2eeState] = useState<E2eeState>('waiting_peer');
  const [e2eeEpoch, setE2eeEpoch] = useState(0);
  const [localSasConfirmed, setLocalSasConfirmed] = useState(false);
  const [peerSasConfirmed, setPeerSasConfirmed] = useState(false);
  const [hasLinkSecret, setHasLinkSecret] = useState(false);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [remainingMs, setRemainingMs] = useState<number>(effectiveDurationMs);
  const expiresAtRef = useRef<number | null>(null);

  const setE2eeStateSynced = useCallback((next: E2eeState) => {
    e2eeStateRef.current = next;
    setE2eeState(next);
  }, []);

  const clearSecretKeyBytes = useCallback(() => {
    if (secretKeyBytesRef.current) {
      secretKeyBytesRef.current.fill(0);
      secretKeyBytesRef.current = null;
    }
  }, []);

  const clearPendingAutoJoin = useCallback(() => {
    if (pendingAutoJoinRef.current) {
      pendingAutoJoinRef.current.secretKeyBytes.fill(0);
      pendingAutoJoinRef.current = null;
    }
  }, []);

  const clearTypingTimers = useCallback(() => {
    if (localTypingTimerRef.current) {
      clearTimeout(localTypingTimerRef.current);
      localTypingTimerRef.current = null;
    }
    if (remoteTypingTimerRef.current) {
      clearTimeout(remoteTypingTimerRef.current);
      remoteTypingTimerRef.current = null;
    }
    localIsTypingRef.current = false;
  }, []);

  const resetCryptoState = useCallback(() => {
    sessionGenRef.current += 1;
    sasRejectInFlightRef.current = false;
    localInitRef.current = null;
    peerPresentRef.current = false;
    sentLocalKeyRef.current = false;
    pendingPeerKeyRef.current = null;
    pendingPeerKeyConfirmRef.current = null;
    pendingPeerSasConfirmRef.current = null;
    e2eeRef.current?.destroy();
    e2eeRef.current = null;
    setSasCode(null);
    setE2eeReady(false);
    setE2eeEpoch(0);
    setLocalSasConfirmed(false);
    setPeerSasConfirmed(false);
    setE2eeStateSynced('waiting_peer');
  }, [setE2eeStateSynced]);

  const wipeVolatileState = useCallback(
    (
      nextStatus: ConnectionStatus,
      nextError: RoomErrorCode | null = null,
      nextExpiryReason: RoomExpiryReason | null = null,
    ) => {
      clearTypingTimers();
      resetCryptoState();
      clearSecretKeyBytes();
      clearPendingAutoJoin();
      roomCodeRef.current = null;
      roomSessionIdRef.current = null;
      localParticipantRef.current = null;
      peerParticipantIdRef.current = null;
      participantsRef.current.clear();
      initialInviteModeRef.current = 'normal';
      initialOnionRef.current = null;
      roomModeRef.current = 'normal';
      onionAddressRef.current = null;

      setHasLinkSecret(false);
      setRoomCode(null);
      setRoomMode('normal');
      setOnionAddress(null);
      setInviteUrl(null);
      setIceServers([]);
      setLocalParticipant(null);
      setParticipants([]);
      setMessages([]);
      setTypingParticipantId(null);
      expiresAtRef.current = null;
      setExpiresAt(null);
      setRemainingMs(0);
      setStatus(nextStatus);
      setErrorCode(nextError);
      setExpiryReason(nextExpiryReason);
    },
    [clearPendingAutoJoin, clearSecretKeyBytes, clearTypingTimers, resetCryptoState],
  );

  const triggerMitmBlocked = useCallback(
    (reason: MitmBlockReason) => {
      if (import.meta.env.DEV) {
        console.warn('[pulso:e2ee] mitm_blocked:', reason);
      }
      clearBrowserRoomUrl();
      wipeVolatileState('error', null, null);
      setE2eeStateSynced('mitm_blocked');
      void transport.leaveRoom();
    },
    [setE2eeStateSynced, transport, wipeVolatileState],
  );

  const buildHostInviteUrl = useCallback(
    (code: string, mode: RoomMode, onion: string | null): string | null => {
      if (!secretKeyBytesRef.current) return null;
      const origin =
        typeof window !== 'undefined' && window.location.origin !== 'null'
          ? window.location.origin
          : 'https://pulso.local';
      return buildInviteUrl({
        origin,
        roomCode: code,
        secretKey: encodeBase64Url(secretKeyBytesRef.current),
        mode,
        onionAddress: onion ?? undefined,
        publicOrigin: runtimeInfoRef.current?.publicOrigin,
        tunnelActive: runtimeInfoRef.current?.tunnelActive,
      });
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    effectEpochRef.current += 1;

    const enqueueCrypto = (fn: () => Promise<void>) => {
      cryptoChainRef.current = cryptoChainRef.current.then(fn).catch(() => {});
    };

    const applyPeerSasConfirm = async (
      session: E2eeSession,
      gen: number,
      pending: PendingSasConfirm,
    ) => {
      if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
      if (!session.isKeyConfirmed()) {
        pendingPeerSasConfirmRef.current = pending;
        return;
      }
      const ok = await session.verifyPeerSasConfirm(pending.macTag, pending.senderId);
      if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
      if (!ok) return;

      setPeerSasConfirmed(true);
      if (session.isApplicationReady()) {
        setE2eeStateSynced('verified');
        setE2eeReady(true);
      }
    };

    const applyKeyConfirm = async (
      session: E2eeSession,
      gen: number,
      pending: PendingKeyConfirm,
    ) => {
      if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
      if (peerParticipantIdRef.current && pending.senderId !== peerParticipantIdRef.current) {
        return;
      }
      if (pending.epoch === 0 && session.isKeyConfirmed()) {
        return;
      }
      if (pending.epoch === 0 && !session.getPeerParticipantId()) {
        pendingPeerKeyConfirmRef.current = pending;
        return;
      }
      if (pending.epoch > 0 && !session.isRekeyPending()) {
        pendingPeerKeyConfirmRef.current = pending;
        return;
      }

      try {
        const unlockedSas = await session.verifyKeyConfirm(pending.epoch, pending.macTag);
        if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;

        if (pending.epoch === 0) {
          setSasCode(unlockedSas);
          setE2eeEpoch(0);
          setE2eeStateSynced('awaiting_sas');

          if (pendingPeerSasConfirmRef.current) {
            const pendingSas = pendingPeerSasConfirmRef.current;
            pendingPeerSasConfirmRef.current = null;
            await applyPeerSasConfirm(session, gen, pendingSas);
          }
        } else {
          setE2eeEpoch(session.getEpoch());
          setE2eeStateSynced('verified');
          setE2eeReady(true);
        }
      } catch {
        if (sessionGenRef.current === gen && e2eeRef.current === session) {
          triggerMitmBlocked('key_confirm_failed');
        }
      }
    };

    const flushPendingKeyConfirm = async (
      session: E2eeSession,
      gen: number,
      expectedEpoch: number,
    ) => {
      if (pendingPeerKeyConfirmRef.current?.epoch === expectedEpoch) {
        const pendingKc = pendingPeerKeyConfirmRef.current;
        pendingPeerKeyConfirmRef.current = null;
        await applyKeyConfirm(session, gen, pendingKc);
      }
    };

    const finalizeHandshake = async (
      session: E2eeSession,
      gen: number,
      peerKey: PendingKeyExchange,
    ) => {
      if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
      if (peerKey.suite !== E2EE_SUITE_V2) {
        triggerMitmBlocked('unsupported_suite');
        return;
      }

      peerParticipantIdRef.current = peerKey.senderId;
      setE2eeStateSynced('handshaking');

      try {
        const result = await session.completeKeyExchange({
          peerParticipantId: peerKey.senderId,
          suite: peerKey.suite,
          publicKeyJwk: peerKey.publicKeyJwk,
          mlkemEncapsulationKey: peerKey.mlkemEncapsulationKey,
          mlkemCiphertext: peerKey.mlkemCiphertext,
        });
        if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;

        if (localParticipantRef.current?.role === 'guest') {
          clearSecretKeyBytes();
          setInviteUrl(null);
        }

        if (result.responseKeyExchange) {
          await transport.sendKeyExchange(result.responseKeyExchange.publicKeyJwk, {
            suite: result.responseKeyExchange.suite,
            mlkemCiphertext: result.responseKeyExchange.mlkemCiphertext,
          });
        }

        await transport.sendKeyConfirm?.({
          epoch: result.epoch,
          macTag: result.keyConfirmMacTag,
        });

        await flushPendingKeyConfirm(session, gen, 0);
      } catch {
        if (sessionGenRef.current === gen && e2eeRef.current === session) {
          triggerMitmBlocked('handshake_failed');
        }
      }
    };

    const triggerHostRekey = (session: E2eeSession, gen: number) => {
      enqueueCrypto(async () => {
        if (
          sessionGenRef.current !== gen ||
          e2eeRef.current !== session ||
          !session.isSasVerified() ||
          session.isRekeyPending() ||
          localParticipantRef.current?.role !== 'host'
        ) {
          return;
        }
        try {
          const rekeyMsg = await session.initiateRekey();
          if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
          await transport.sendRekeyExchange?.({
            suite: rekeyMsg.suite,
            epoch: rekeyMsg.epoch,
            rekeyNonce: rekeyMsg.rekeyNonce,
            publicKeyJwk: rekeyMsg.publicKeyJwk,
            mlkemEncapsulationKey: rekeyMsg.mlkemEncapsulationKey,
            authTag: rekeyMsg.authTag,
          });
        } catch {
          if (sessionGenRef.current === gen && e2eeRef.current === session) {
            triggerMitmBlocked('rekey_init_failed');
          }
        }
      });
    };

    const startE2eeSession = (
      code: string,
      roomSessionId: string | undefined,
      participant: Participant,
      peer: Participant | null,
    ) => {
      resetCryptoState();
      const secretBytes = secretKeyBytesRef.current;
      if (!roomSessionId || !secretBytes) {
        triggerMitmBlocked('missing_session_secret');
        return;
      }

      const gen = sessionGenRef.current;
      const session = createE2eeSession({
        role: participant.role,
        roomCode: code,
        roomSessionId,
        localParticipantId: participant.id,
        secretKey: secretBytes,
      });
      e2eeRef.current = session;
      peerPresentRef.current = peer !== null;
      peerParticipantIdRef.current = peer?.id ?? null;
      setHasLinkSecret(true);
      setE2eeStateSynced(peer ? 'handshaking' : 'waiting_peer');

      enqueueCrypto(async () => {
        if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
        try {
          const initRes = await session.init();
          if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
          localInitRef.current = initRes;

          if (participant.role === 'host' && peerPresentRef.current && !sentLocalKeyRef.current) {
            sentLocalKeyRef.current = true;
            await transport.sendKeyExchange(initRes.publicKeyJwk, {
              suite: initRes.suite,
              mlkemEncapsulationKey: initRes.mlkemEncapsulationKey,
            });
          }

          if (pendingPeerKeyRef.current) {
            const pending = pendingPeerKeyRef.current;
            pendingPeerKeyRef.current = null;
            await finalizeHandshake(session, gen, pending);
          }
        } catch {
          if (sessionGenRef.current === gen && e2eeRef.current === session) {
            triggerMitmBlocked('session_init_failed');
          }
        }
      });
    };

    const handleReconnectContinuity = (params: {
      peer: Participant | null;
      sameRoomSession: boolean;
      samePeer: boolean;
      code: string | null;
      roomSessionId: string | null;
      local: Participant | null;
    }) => {
      const existingSession = e2eeRef.current;
      const wasVerified = Boolean(existingSession?.isSasVerified());

      if (
        peerParticipantIdRef.current !== null &&
        (!params.sameRoomSession || !params.samePeer || !wasVerified)
      ) {
        if (
          params.sameRoomSession &&
          params.local?.role === 'host' &&
          params.peer &&
          params.code &&
          params.roomSessionId &&
          secretKeyBytesRef.current
        ) {
          setMessages([]);
          startE2eeSession(params.code, params.roomSessionId, params.local, params.peer);
        } else {
          triggerMitmBlocked('reconnect_continuity_broken');
        }
        return;
      }

      if (
        params.local?.role === 'host' &&
        params.peer?.online &&
        existingSession &&
        existingSession.isSasVerified() &&
        !existingSession.isRekeyPending()
      ) {
        triggerHostRekey(existingSession, sessionGenRef.current);
      }
    };

    const syncParticipantsMap = (
      list: Participant[],
      primary?: Participant,
      clearFirst = false,
    ) => {
      if (clearFirst) {
        participantsRef.current.clear();
      }
      if (primary) {
        participantsRef.current.set(primary.id, primary.displayName);
      }
      for (const p of list) {
        participantsRef.current.set(p.id, p.displayName);
      }
    };

    const unsubscribe = transport.subscribe((event: TransportEvent) => {
      switch (event.type) {
        case 'room_joined': {
          roomCodeRef.current = event.roomCode;
          roomSessionIdRef.current = event.roomSessionId ?? null;
          localParticipantRef.current = event.participant;
          syncParticipantsMap(event.participants, event.participant, true);

          const effectiveMode: RoomMode =
            event.mode === 'tor' || initialInviteModeRef.current === 'tor' ? 'tor' : 'normal';
          const effectiveOnion =
            effectiveMode === 'tor'
              ? (event.onionAddress ?? initialOnionRef.current ?? null)
              : null;
          const peer =
            event.participants.find((p) => p.id !== event.participant.id) ?? null;

          roomModeRef.current = effectiveMode;
          onionAddressRef.current = effectiveOnion;
          setRoomCode(event.roomCode);
          setRoomMode(effectiveMode);
          setOnionAddress(effectiveOnion);
          setIceServers(effectiveMode === 'tor' ? [] : (event.iceServers ?? []));
          setInviteUrl(
            event.participant.role === 'host' && event.participants.length < 2
              ? buildHostInviteUrl(event.roomCode, effectiveMode, effectiveOnion)
              : null,
          );
          setLocalParticipant(event.participant);
          setParticipants(event.participants);
          setMessages([]);
          setErrorCode(null);
          setExpiryReason(null);
          expiresAtRef.current = event.expiresAt;
          setExpiresAt(event.expiresAt);
          setRemainingMs(computeRemainingMs(event.expiresAt));
          setStatus(event.participants.length >= 2 ? 'connected' : 'waiting');

          startE2eeSession(event.roomCode, event.roomSessionId, event.participant, peer);
          break;
        }
        case 'participant_joined': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          syncParticipantsMap(event.participants, event.participant);
          setParticipants(event.participants);
          setStatus('connected');
          setInviteUrl(null);
          peerPresentRef.current = true;

          const peer =
            event.participant.id !== localParticipantRef.current?.id
              ? event.participant
              : (event.participants.find((p) => p.id !== localParticipantRef.current?.id) ?? null);
          if (peer) {
            peerParticipantIdRef.current = peer.id;
          }

          const session = e2eeRef.current;
          const gen = sessionGenRef.current;
          if (session && localParticipantRef.current?.role === 'host') {
            setE2eeStateSynced('handshaking');
            enqueueCrypto(async () => {
              if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
              if (localInitRef.current && !sentLocalKeyRef.current) {
                sentLocalKeyRef.current = true;
                await transport.sendKeyExchange(localInitRef.current.publicKeyJwk, {
                  suite: localInitRef.current.suite,
                  mlkemEncapsulationKey: localInitRef.current.mlkemEncapsulationKey,
                });
              }
            });
          }
          break;
        }
        case 'participant_left': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          if (remoteTypingTimerRef.current) {
            clearTimeout(remoteTypingTimerRef.current);
            remoteTypingTimerRef.current = null;
          }
          setTypingParticipantId((prev) => (prev === event.participantId ? null : prev));
          setParticipants(event.participants);
          setStatus(event.participants.length >= 2 ? 'connected' : 'waiting');

          const code = roomCodeRef.current;
          const sid = roomSessionIdRef.current;
          const local = localParticipantRef.current;
          if (event.participants.length < 2 && code && local) {
            const handleLeft = () => {
              if (e2eeStateRef.current === 'mitm_blocked') return;
              peerParticipantIdRef.current = null;
              if (local.role === 'host') {
                setInviteUrl(
                  buildHostInviteUrl(code, roomModeRef.current, onionAddressRef.current),
                );
              }
              startE2eeSession(code, sid ?? undefined, local, null);
            };
            if (sasRejectInFlightRef.current) {
              enqueueCrypto(async () => handleLeft());
            } else {
              handleLeft();
            }
          }
          break;
        }
        case 'key_exchange': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          if (event.senderId === localParticipantRef.current?.id) {
            return;
          }
          peerPresentRef.current = true;
          setInviteUrl(null);

          const session = e2eeRef.current;
          const gen = sessionGenRef.current;
          const payload: PendingKeyExchange = {
            senderId: event.senderId,
            suite: event.suite,
            publicKeyJwk: event.publicKeyJwk,
            mlkemEncapsulationKey: event.mlkemEncapsulationKey,
            mlkemCiphertext: event.mlkemCiphertext,
          };

          if (!session) {
            pendingPeerKeyRef.current = payload;
            return;
          }

          enqueueCrypto(async () => {
            if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
            await finalizeHandshake(session, gen, payload);
          });
          break;
        }
        case 'key_confirm': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          if (event.senderId === localParticipantRef.current?.id) return;
          const session = e2eeRef.current;
          const gen = sessionGenRef.current;
          if (!session) return;

          const pending: PendingKeyConfirm = {
            senderId: event.senderId,
            epoch: event.epoch,
            macTag: event.macTag,
          };
          enqueueCrypto(() => applyKeyConfirm(session, gen, pending));
          break;
        }
        case 'sas_confirm': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          if (event.senderId === localParticipantRef.current?.id) return;
          const session = e2eeRef.current;
          const gen = sessionGenRef.current;
          if (!session) return;

          enqueueCrypto(() =>
            applyPeerSasConfirm(session, gen, {
              senderId: event.senderId,
              macTag: event.macTag,
            }),
          );
          break;
        }
        case 'sas_reject': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          if (event.senderId === localParticipantRef.current?.id) return;
          if (
            peerParticipantIdRef.current &&
            event.senderId !== peerParticipantIdRef.current
          ) {
            return;
          }
          const session = e2eeRef.current;
          const gen = sessionGenRef.current;
          if (!session) return;

          sasRejectInFlightRef.current = true;
          enqueueCrypto(async () => {
            try {
              if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
              if (session.isKeyConfirmed()) {
                const verifiedReject =
                  typeof event.macTag === 'string' &&
                  (await session.verifyPeerSasReject(event.macTag, event.senderId));
                if (!verifiedReject) return;
              }
              if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
              triggerMitmBlocked('peer_sas_rejected');
            } finally {
              sasRejectInFlightRef.current = false;
            }
          });
          break;
        }
        case 'rekey_exchange': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          if (event.senderId === localParticipantRef.current?.id) return;
          const session = e2eeRef.current;
          const gen = sessionGenRef.current;
          if (!session) return;

          enqueueCrypto(async () => {
            if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
            if (
              !session.isSasVerified() ||
              (peerParticipantIdRef.current && event.senderId !== peerParticipantIdRef.current)
            ) {
              triggerMitmBlocked('rekey_unauthorized');
              return;
            }
            try {
              if (localParticipantRef.current?.role === 'guest') {
                const res = await session.respondToRekey({
                  senderId: event.senderId,
                  suite: event.suite,
                  epoch: event.epoch,
                  rekeyNonce: event.rekeyNonce,
                  publicKeyJwk: event.publicKeyJwk,
                  mlkemEncapsulationKey: event.mlkemEncapsulationKey,
                  mlkemCiphertext: event.mlkemCiphertext,
                  authTag: event.authTag,
                });
                if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
                await transport.sendRekeyExchange?.({
                  suite: res.responseRekeyExchange.suite,
                  epoch: res.responseRekeyExchange.epoch,
                  rekeyNonce: res.responseRekeyExchange.rekeyNonce,
                  publicKeyJwk: res.responseRekeyExchange.publicKeyJwk,
                  mlkemCiphertext: res.responseRekeyExchange.mlkemCiphertext,
                  authTag: res.responseRekeyExchange.authTag,
                });
                await transport.sendKeyConfirm?.({
                  epoch: res.epoch,
                  macTag: res.keyConfirmMacTag,
                });
                await flushPendingKeyConfirm(session, gen, res.epoch);
              } else {
                const res = await session.completeRekey({
                  senderId: event.senderId,
                  suite: event.suite,
                  epoch: event.epoch,
                  rekeyNonce: event.rekeyNonce,
                  publicKeyJwk: event.publicKeyJwk,
                  mlkemEncapsulationKey: event.mlkemEncapsulationKey,
                  mlkemCiphertext: event.mlkemCiphertext,
                  authTag: event.authTag,
                });
                if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
                await transport.sendKeyConfirm?.({
                  epoch: res.epoch,
                  macTag: res.keyConfirmMacTag,
                });
                await flushPendingKeyConfirm(session, gen, res.epoch);
              }
            } catch {
              if (sessionGenRef.current === gen && e2eeRef.current === session) {
                triggerMitmBlocked('rekey_failed');
              }
            }
          });
          break;
        }
        case 'typing': {
          if (remoteTypingTimerRef.current) {
            clearTimeout(remoteTypingTimerRef.current);
            remoteTypingTimerRef.current = null;
          }
          if (event.isTyping) {
            setTypingParticipantId(event.participantId);
            remoteTypingTimerRef.current = setTimeout(() => {
              setTypingParticipantId((prev) => (prev === event.participantId ? null : prev));
            }, REMOTE_TYPING_TIMEOUT_MS);
          } else {
            setTypingParticipantId((prev) => (prev === event.participantId ? null : prev));
          }
          break;
        }
        case 'encrypted_message': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          const session = e2eeRef.current;
          const gen = sessionGenRef.current;
          if (!session) return;

          enqueueCrypto(async () => {
            if (
              sessionGenRef.current !== gen ||
              e2eeRef.current !== session ||
              !session.isApplicationReady()
            ) {
              return;
            }

            try {
              const plaintext = await session.decrypt(event.envelope);
              if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
              const resolvedSenderName =
                participantsRef.current.get(event.envelope.senderId) ??
                defaultDisplayNameRef.current;
              const incoming: EphemeralMessage = {
                id: `${event.envelope.senderId}-${event.envelope.seq}-${event.envelope.sentAt}`,
                senderId: event.envelope.senderId,
                senderName: resolvedSenderName,
                senderRole: event.envelope.senderRole,
                text: plaintext,
                createdAt: event.envelope.sentAt,
              };
              setTypingParticipantId((prev) =>
                prev === event.envelope.senderId ? null : prev,
              );
              setMessages((prev) => [...prev, incoming]);
            } catch {
              // Drop envelopes that fail decryption, GCM auth, or anti-replay checks
            }
          });
          break;
        }
        case 'call_signal': {
          if (roomModeRef.current === 'tor' || e2eeStateRef.current !== 'verified') {
            return;
          }
          const session = e2eeRef.current;
          const gen = sessionGenRef.current;
          if (!session) return;

          enqueueCrypto(async () => {
            if (
              sessionGenRef.current !== gen ||
              e2eeRef.current !== session ||
              roomModeRef.current === 'tor' ||
              e2eeStateRef.current !== 'verified' ||
              !session.isApplicationReady()
            ) {
              return;
            }
            if (
              !peerParticipantIdRef.current ||
              event.envelope.senderId !== peerParticipantIdRef.current
            ) {
              return;
            }

            try {
              const plaintext = await session.decryptSignal(event.envelope);
              if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
              const parsedSignal = parseDecryptedCallSignalPayload(
                plaintext,
                event.envelope.senderId,
              );
              if (!parsedSignal) return;
              for (const listener of callSignalListenersRef.current) {
                listener(parsedSignal);
              }
            } catch {
              // Drop call_signal envelopes that fail decryption, GCM auth, or anti-replay checks
            }
          });
          break;
        }
        case 'activity_reset': {
          if (!roomCodeRef.current) return;
          expiresAtRef.current = event.expiresAt;
          setExpiresAt(event.expiresAt);
          setRemainingMs(computeRemainingMs(event.expiresAt));
          break;
        }
        case 'reconnecting': {
          if (!roomCodeRef.current) return;
          if (event.participantId && event.participantId !== localParticipantRef.current?.id) {
            setParticipants((prev) =>
              prev.map((p) => (p.id === event.participantId ? { ...p, online: false } : p)),
            );
            break;
          }
          setStatus('reconnecting');
          break;
        }
        case 'reconnected': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          const nextRoomSessionId = event.roomSessionId ?? null;
          const peer =
            event.participants.find((p) => p.id !== event.participant.id) ?? null;
          const sameRoomSession =
            roomSessionIdRef.current !== null && nextRoomSessionId === roomSessionIdRef.current;
          const samePeer = !peer || peer.id === peerParticipantIdRef.current;

          roomCodeRef.current = event.roomCode;
          localParticipantRef.current = event.participant;
          syncParticipantsMap(event.participants, event.participant);
          peerPresentRef.current = event.participants.length >= 2;
          setLocalParticipant(event.participant);
          setParticipants(event.participants);
          setErrorCode(null);
          setExpiryReason(null);
          expiresAtRef.current = event.expiresAt;
          setExpiresAt(event.expiresAt);
          setRemainingMs(computeRemainingMs(event.expiresAt));
          setStatus(event.participants.length >= 2 ? 'connected' : 'waiting');

          handleReconnectContinuity({
            peer,
            sameRoomSession,
            samePeer,
            code: event.roomCode,
            roomSessionId: nextRoomSessionId,
            local: event.participant,
          });
          break;
        }
        case 'participant_reconnected': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          syncParticipantsMap(event.participants);
          peerPresentRef.current = event.participants.length >= 2;
          setParticipants(event.participants);
          setStatus((prev) =>
            prev === 'reconnecting'
              ? prev
              : event.participants.length >= 2
                ? 'connected'
                : 'waiting',
          );

          const peer =
            event.participant.id !== localParticipantRef.current?.id
              ? event.participant
              : (event.participants.find((p) => p.id !== localParticipantRef.current?.id) ?? null);
          const samePeer = peer !== null && peer.id === peerParticipantIdRef.current;

          handleReconnectContinuity({
            peer,
            sameRoomSession: true,
            samePeer,
            code: roomCodeRef.current,
            roomSessionId: roomSessionIdRef.current,
            local: localParticipantRef.current,
          });
          break;
        }
        case 'room_expired': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          const handleExpired = () => {
            if (e2eeStateRef.current === 'mitm_blocked') return;
            clearBrowserRoomUrl();
            wipeVolatileState('expired', 'room_expired', event.reason ?? 'inactivity');
          };
          if (sasRejectInFlightRef.current) {
            enqueueCrypto(async () => handleExpired());
          } else {
            handleExpired();
          }
          break;
        }
        case 'room_error': {
          if (e2eeStateRef.current === 'mitm_blocked') return;
          const isNonFatalInRoom =
            Boolean(roomCodeRef.current && localParticipantRef.current) &&
            (event.code === 'rate_limited' ||
              event.code === 'payload_too_large' ||
              event.code === 'server_at_capacity' ||
              event.code === 'tor_video_blocked');
          if (isNonFatalInRoom) {
            setErrorCode(event.code);
            break;
          }
          clearBrowserRoomUrl();
          wipeVolatileState('error', event.code, null);
          break;
        }
      }
    });

    return () => {
      mountedRef.current = false;
      effectEpochRef.current += 1;
      unsubscribe();
      clearTypingTimers();
      resetCryptoState();
      clearSecretKeyBytes();
      roomCodeRef.current = null;
      roomSessionIdRef.current = null;
      localParticipantRef.current = null;
      peerParticipantIdRef.current = null;
      participantsRef.current.clear();
      void transport.leaveRoom();
      queueMicrotask(() => {
        if (!mountedRef.current) {
          clearPendingAutoJoin();
        }
      });
    };
  }, [
    buildHostInviteUrl,
    clearPendingAutoJoin,
    clearSecretKeyBytes,
    clearTypingTimers,
    resetCryptoState,
    setE2eeStateSynced,
    transport,
    triggerMitmBlocked,
    wipeVolatileState,
  ]);

  const createRoom = useCallback(
    async (displayName?: string, mode: RoomMode = 'normal', createOptions?: CreateRoomOptions) => {
      const opEpoch = effectEpochRef.current;
      clearPendingAutoJoin();
      clearBrowserRoomUrl();
      const effectiveMode = createOptions?.mode ?? mode;
      const fallbackName = options.defaultDisplayName ?? DEFAULT_DISPLAY_NAME;
      const cleanName = displayName?.trim() || fallbackName;
      const code = generateRoomCode();
      clearSecretKeyBytes();
      const secretBytes = generateSecretKeyBytes();
      secretKeyBytesRef.current = secretBytes;
      initialInviteModeRef.current = effectiveMode;
      setE2eeStateSynced('waiting_peer');

      let resolvedOnion: string | undefined;
      if (effectiveMode === 'tor') {
        const provided = createOptions?.onionAddress
          ? normalizeOnionAddress(createOptions.onionAddress)
          : null;
        const runtimeOnion = options.runtimeInfo?.onionAddress
          ? normalizeOnionAddress(options.runtimeInfo.onionAddress)
          : null;
        const browserOnion =
          typeof window !== 'undefined' && window.location.hostname.endsWith('.onion')
            ? normalizeOnionAddress(window.location.origin)
            : null;
        resolvedOnion = provided ?? runtimeOnion ?? browserOnion ?? undefined;
      }
      initialOnionRef.current = resolvedOnion ?? null;

      setRoomMode(effectiveMode);
      setOnionAddress(resolvedOnion ?? null);
      setErrorCode(null);
      setStatus('connecting');

      const joinAuthKey = await deriveJoinAuthKey(secretBytes, code);
      if (!mountedRef.current || effectEpochRef.current !== opEpoch) {
        return;
      }

      await transport.createRoom({
        roomCode: code,
        displayName: cleanName,
        mode: effectiveMode,
        joinAuthKey,
        onionAddress: resolvedOnion,
        inactivityDurationMs: options.inactivityDurationMs,
      });
    },
    [
      clearPendingAutoJoin,
      clearSecretKeyBytes,
      options.defaultDisplayName,
      options.inactivityDurationMs,
      options.runtimeInfo?.onionAddress,
      setE2eeStateSynced,
      transport,
    ],
  );

  const joinRoom = useCallback(
    async (rawInput: string, displayName?: string, secretKeyOverride?: string) => {
      const opEpoch = effectEpochRef.current;
      clearBrowserRoomUrl();
      const parsed = parseInviteInput(rawInput);
      if (!parsed) {
        clearPendingAutoJoin();
        clearSecretKeyBytes();
        setErrorCode('invalid_code');
        setStatus('error');
        return;
      }

      const candidateSecret = secretKeyOverride ?? parsed.secretKey;
      if (candidateSecret !== undefined) {
        const decoded = decodeBase64UrlStrict(candidateSecret, INVITE_SECRET_BYTES);
        if (!decoded) {
          clearPendingAutoJoin();
          clearSecretKeyBytes();
          setErrorCode('invalid_invite');
          setStatus('error');
          return;
        }
        clearSecretKeyBytes();
        secretKeyBytesRef.current = decoded;
        if (parsed.source === 'url') {
          initialInviteModeRef.current = parsed.mode;
          initialOnionRef.current = parsed.onionAddress ?? null;
          setRoomMode(parsed.mode);
          setOnionAddress(parsed.onionAddress ?? null);
        }
      } else if (!secretKeyBytesRef.current) {
        clearPendingAutoJoin();
        clearSecretKeyBytes();
        setErrorCode('invalid_invite');
        setStatus('error');
        return;
      }

      const fallbackName = options.defaultDisplayName ?? DEFAULT_DISPLAY_NAME;
      const cleanName = displayName?.trim() || fallbackName;
      setE2eeStateSynced('waiting_peer');
      setErrorCode(null);
      setStatus('connecting');

      const joinAuthKey = await deriveJoinAuthKey(secretKeyBytesRef.current, parsed.roomCode);
      if (!mountedRef.current || effectEpochRef.current !== opEpoch) {
        return;
      }
      clearPendingAutoJoin();

      await transport.joinRoom({
        roomCode: parsed.roomCode,
        displayName: cleanName,
        joinAuthKey,
      });
    },
    [
      clearPendingAutoJoin,
      clearSecretKeyBytes,
      options.defaultDisplayName,
      setE2eeStateSynced,
      transport,
    ],
  );

  const joinRoomRef = useRef(joinRoom);
  joinRoomRef.current = joinRoom;

  useEffect(() => {
    if (autoJoinAttemptedRef.current) return;
    autoJoinAttemptedRef.current = true;

    let pending = pendingAutoJoinRef.current;
    if (pending && pending.sourceUrl !== options.initialUrl) {
      clearPendingAutoJoin();
      pending = null;
    }

    if (!pending) {
      const urlToParse =
        options.initialUrl ??
        (typeof window !== 'undefined' ? window.location.href : undefined);

      if (!urlToParse) return;
      const parsed = parseInviteUrl(urlToParse);
      if (!parsed) return;

      clearBrowserRoomUrl();

      const decodedSecret = parsed.secretKey
        ? decodeBase64UrlStrict(parsed.secretKey, INVITE_SECRET_BYTES)
        : null;
      if (!decodedSecret) {
        clearSecretKeyBytes();
        setErrorCode('invalid_invite');
        setStatus('error');
        return;
      }

      pending = {
        sourceUrl: options.initialUrl,
        roomCode: parsed.roomCode,
        secretKeyBytes: decodedSecret,
        mode: parsed.mode,
        onionAddress: parsed.onionAddress ?? null,
      };
      pendingAutoJoinRef.current = pending;
    }

    clearSecretKeyBytes();
    secretKeyBytesRef.current = new Uint8Array(pending.secretKeyBytes);
    initialInviteModeRef.current = pending.mode;
    initialOnionRef.current = pending.onionAddress;
    setRoomMode(pending.mode);
    setOnionAddress(pending.onionAddress);
    void joinRoomRef.current(pending.roomCode);

    return () => {
      autoJoinAttemptedRef.current = false;
    };
  }, [clearPendingAutoJoin, clearSecretKeyBytes, options.initialUrl]);

  useEffect(() => {
    if (!roomCode) return;
    if (
      localParticipant?.role !== 'host' ||
      participants.length >= 2 ||
      e2eeState === 'mitm_blocked' ||
      !secretKeyBytesRef.current
    ) {
      setInviteUrl(null);
      return;
    }
    setInviteUrl(buildHostInviteUrl(roomCode, roomMode, onionAddress));
  }, [
    buildHostInviteUrl,
    e2eeState,
    localParticipant?.role,
    onionAddress,
    participants.length,
    roomCode,
    roomMode,
    options.runtimeInfo?.publicOrigin,
    options.runtimeInfo?.tunnelActive,
  ]);

  const setTyping = useCallback(
    (isTyping: boolean) => {
      if (!roomCodeRef.current || e2eeStateRef.current !== 'verified') return;

      if (localTypingTimerRef.current) {
        clearTimeout(localTypingTimerRef.current);
        localTypingTimerRef.current = null;
      }

      if (isTyping) {
        if (!localIsTypingRef.current) {
          localIsTypingRef.current = true;
          void transport.setTyping(true);
        }
        localTypingTimerRef.current = setTimeout(() => {
          localTypingTimerRef.current = null;
          if (localIsTypingRef.current) {
            localIsTypingRef.current = false;
            void transport.setTyping(false);
          }
        }, TYPING_IDLE_TIMEOUT_MS);
      } else if (localIsTypingRef.current) {
        localIsTypingRef.current = false;
        void transport.setTyping(false);
      }
    },
    [transport],
  );

  const handleCounterExhausted = useCallback(
    async (session: E2eeSession, sender: Participant) => {
      if (sender.role === 'host' && !session.isRekeyPending()) {
        try {
          const rekeyMsg = await session.initiateRekey();
          await transport.sendRekeyExchange?.({
            suite: rekeyMsg.suite,
            epoch: rekeyMsg.epoch,
            rekeyNonce: rekeyMsg.rekeyNonce,
            publicKeyJwk: rekeyMsg.publicKeyJwk,
            mlkemEncapsulationKey: rekeyMsg.mlkemEncapsulationKey,
            authTag: rekeyMsg.authTag,
          });
          return;
        } catch {
          // Fall through to fail-closed
        }
      }
      triggerMitmBlocked('counter_exhausted');
    },
    [transport, triggerMitmBlocked],
  );

  const runEncryptedAction = useCallback(
    async (
      blockInTorMode: boolean,
      action: (ctx: {
        session: E2eeSession;
        gen: number;
        roomCode: string;
        sender: Participant;
      }) => Promise<void>,
    ) => {
      if (blockInTorMode && (roomModeRef.current === 'tor' || e2eeStateRef.current !== 'verified')) {
        return;
      }
      const session = e2eeRef.current;
      const gen = sessionGenRef.current;
      const currentCode = roomCodeRef.current;
      const sender = localParticipantRef.current;

      if (!session || !currentCode || !sender || !session.isApplicationReady()) {
        return;
      }

      const task = cryptoChainRef.current.then(async () => {
        if (
          sessionGenRef.current !== gen ||
          e2eeRef.current !== session ||
          !session.isApplicationReady()
        ) {
          return;
        }
        if (
          blockInTorMode &&
          (roomModeRef.current === 'tor' || e2eeStateRef.current !== 'verified')
        ) {
          return;
        }

        try {
          await action({ session, gen, roomCode: currentCode, sender });
        } catch (err) {
          if (err instanceof E2eeCounterExhaustedError) {
            await handleCounterExhausted(session, sender);
          }
        }
      });

      cryptoChainRef.current = task.catch(() => {});
      await task;
    },
    [handleCounterExhausted],
  );

  const sendMessage = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;

      const session = e2eeRef.current;
      if (!session || !roomCodeRef.current || !localParticipantRef.current || !session.isApplicationReady()) {
        return;
      }

      setTyping(false);

      await runEncryptedAction(false, async ({ session: activeSession, gen, roomCode: code, sender }) => {
        const envelope = await activeSession.encrypt(text, {
          roomCode: code,
          senderId: sender.id,
          senderRole: sender.role,
        });
        if (sessionGenRef.current !== gen || e2eeRef.current !== activeSession) return;

        const localMsg: EphemeralMessage = {
          id: createMessageId(),
          senderId: sender.id,
          senderName: sender.displayName,
          senderRole: sender.role,
          text,
          createdAt: envelope.sentAt,
        };

        setMessages((prev) => [...prev, localMsg]);
        await transport.sendEncryptedMessage(envelope);
        await transport.notifyActivity();
      });
    },
    [runEncryptedAction, setTyping, transport],
  );

  const sendCallSignal = useCallback(
    async (signal: CallSignal) => {
      await runEncryptedAction(true, async ({ session, gen, roomCode: code, sender }) => {
        const plaintext = serializeCallSignalPayload(signal);
        const envelope = await session.encryptSignal(plaintext, {
          roomCode: code,
          senderId: sender.id,
          senderRole: sender.role,
        });
        if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
        await transport.sendCallSignal(envelope);
        await transport.notifyActivity();
      });
    },
    [runEncryptedAction, transport],
  );

  const subscribeCallSignals = useCallback(
    (listener: (signal: CallSignal) => void): (() => void) => {
      callSignalListenersRef.current.add(listener);
      return () => {
        callSignalListenersRef.current.delete(listener);
      };
    },
    [],
  );

  const confirmSas = useCallback(async () => {
    const session = e2eeRef.current;
    const gen = sessionGenRef.current;
    if (!session || !session.isKeyConfirmed()) return;

    const task = cryptoChainRef.current.then(async () => {
      if (
        sessionGenRef.current !== gen ||
        e2eeRef.current !== session ||
        !session.isKeyConfirmed()
      ) {
        return;
      }
      const macTag = await session.confirmLocalSas();
      if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
      setLocalSasConfirmed(true);
      await transport.sendSasConfirm?.({ macTag });
      if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
      if (session.isApplicationReady()) {
        setE2eeStateSynced('verified');
        setE2eeReady(true);
      }
    });

    cryptoChainRef.current = task.catch(() => {});
    await task;
  }, [setE2eeStateSynced, transport]);

  const rejectSas = useCallback(async () => {
    const session = e2eeRef.current;
    const gen = sessionGenRef.current;

    const task = cryptoChainRef.current.then(async () => {
      if (sessionGenRef.current !== gen || e2eeRef.current !== session) return;
      const macTag = session ? await session.rejectLocalSas() : undefined;
      await transport.sendSasReject?.(macTag ? { macTag } : undefined);
      triggerMitmBlocked('local_sas_rejected');
    });

    cryptoChainRef.current = task.catch(() => {});
    await task;
  }, [transport, triggerMitmBlocked]);

  const expireRoom = useCallback(async () => {
    if (!roomCodeRef.current) return;
    if (expiresAtRef.current !== null && Date.now() < expiresAtRef.current) {
      return;
    }
    clearBrowserRoomUrl();
    wipeVolatileState('expired', 'room_expired', 'inactivity');
    if (transport.expireRoom) {
      await transport.expireRoom();
    } else {
      await transport.leaveRoom();
    }
  }, [transport, wipeVolatileState]);

  useEffect(() => {
    const inRoom =
      status === 'waiting' || status === 'connected' || status === 'reconnecting';
    if (!inRoom || expiresAt === null) return;

    const hasServerAuthority = !transport.expireRoom;
    const initialRemaining = computeRemainingMs(expiresAtRef.current ?? expiresAt);
    setRemainingMs(initialRemaining);
    if (!hasServerAuthority && initialRemaining <= 0) {
      void expireRoom();
      return;
    }

    const expireTimeout = hasServerAuthority
      ? null
      : setTimeout(() => {
          void expireRoom();
        }, initialRemaining);

    let tickInterval: ReturnType<typeof setInterval> | null = null;
    const firstDelay = initialRemaining % 1000 || 1000;
    const alignTimeout = setTimeout(() => {
      const rem = computeRemainingMs(expiresAtRef.current);
      setRemainingMs(rem);
      if (!hasServerAuthority && rem <= 0) {
        void expireRoom();
        return;
      }
      tickInterval = setInterval(() => {
        const nextRem = computeRemainingMs(expiresAtRef.current);
        setRemainingMs(nextRem);
        if (!hasServerAuthority && nextRem <= 0) {
          void expireRoom();
        }
      }, 1000);
    }, firstDelay);

    return () => {
      if (expireTimeout) clearTimeout(expireTimeout);
      clearTimeout(alignTimeout);
      if (tickInterval) clearInterval(tickInterval);
    };
  }, [expireRoom, expiresAt, status, transport]);

  const renewActivity = useCallback(async () => {
    if (!roomCodeRef.current) return;
    await transport.notifyActivity();
  }, [transport]);

  const leaveRoom = useCallback(async () => {
    setTyping(false);
    await transport.leaveRoom();
    clearBrowserRoomUrl();
    wipeVolatileState('idle', null);
  }, [setTyping, transport, wipeVolatileState]);

  const returnToEntry = useCallback(() => {
    clearBrowserRoomUrl();
    setErrorCode(null);
    setExpiryReason(null);
    setE2eeStateSynced('waiting_peer');
    setStatus('idle');
  }, [setE2eeStateSynced]);

  const clearError = useCallback(() => {
    setErrorCode(null);
    setExpiryReason(null);
    setE2eeStateSynced('waiting_peer');
    setStatus((prev) => (prev === 'error' ? 'idle' : prev));
  }, [setE2eeStateSynced]);

  const typingParticipantName = typingParticipantId
    ? (participants.find((p) => p.id === typingParticipantId)?.displayName ?? null)
    : null;

  return {
    transport,
    status,
    roomCode,
    roomMode,
    onionAddress,
    inviteUrl,
    iceServers,
    localParticipant,
    participants,
    messages,
    typingParticipantName,
    errorCode,
    expiryReason,
    isHost: localParticipant?.role === 'host',
    sasCode,
    e2eeReady,
    e2eeState,
    e2eeEpoch,
    mediaRootKey: e2eeState === 'verified' ? (e2eeRef.current?.getMediaRootKey() ?? null) : null,
    localSasConfirmed,
    peerSasConfirmed,
    hasLinkSecret,
    inactivityRemainingMs: remainingMs,
    inactivityAlertLevel: getInactivityAlertLevel(remainingMs),
    inactivityDurationMs: effectiveDurationMs,
    createRoom,
    joinRoom,
    sendMessage,
    sendCallSignal,
    subscribeCallSignals,
    confirmSas,
    rejectSas,
    setTyping,
    renewActivity,
    leaveRoom,
    returnToEntry,
    clearError,
  };
}
