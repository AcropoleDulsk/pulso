// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  computeJoinProof,
  deriveJoinAuthKey,
  encodeBase64Url,
  isValidBase64UrlBytes,
} from '../shared/joinAuth';
import {
  E2EE_SUITE_V2,
  WS_PROTOCOL_VERSION,
  type ServerWsMessage,
} from '../shared/protocol';
import { ManualClock } from './clock';
import { RoomStore, type ClientSession } from './roomStore';

const TEST_SECRET_A = encodeBase64Url(new Uint8Array(32).fill(0x11));
const TEST_SECRET_B = encodeBase64Url(new Uint8Array(32).fill(0x22));
const VALID_JWK_X = encodeBase64Url(new Uint8Array(32).fill(0x33));
const VALID_JWK_Y = encodeBase64Url(new Uint8Array(32).fill(0x44));
const VALID_EK = encodeBase64Url(new Uint8Array(1568).fill(0x55));
const VALID_CT = encodeBase64Url(new Uint8Array(1568).fill(0x66));
const VALID_TAG = encodeBase64Url(new Uint8Array(48).fill(0x77));
const VALID_REKEY_NONCE = encodeBase64Url(new Uint8Array(16).fill(0x88));

function createFakeClient(originHash?: string) {
  const sent: ServerWsMessage[] = [];
  let closed = false;
  let authCount = 0;
  let failureCount = 0;
  const client: ClientSession = {
    originHash,
    send(message) {
      sent.push(message);
    },
    close() {
      closed = true;
    },
    onAuthenticated() {
      authCount += 1;
    },
    onAuthFailure() {
      failureCount += 1;
    },
  };
  return {
    client,
    sent,
    isClosed: () => closed,
    getAuthCount: () => authCount,
    getFailureCount: () => failureCount,
  };
}

async function joinViaChallenge(
  store: RoomStore,
  guest: ReturnType<typeof createFakeClient>,
  roomCode: string,
  displayName: string,
  secretKey: string,
) {
  store.handleMessage(guest.client, {
    type: 'join_init',
    version: WS_PROTOCOL_VERSION,
    roomCode,
  });
  const challenge = guest.sent.at(-1);
  if (!challenge || challenge.type !== 'join_challenge') {
    return challenge;
  }
  const joinAuthKey = await deriveJoinAuthKey(secretKey, roomCode);
  const joinProof = await computeJoinProof(joinAuthKey, {
    roomCode: challenge.roomCode,
    roomSessionId: challenge.roomSessionId,
    challengeNonce: challenge.challengeNonce,
  });
  store.handleMessage(guest.client, {
    type: 'join_room',
    version: WS_PROTOCOL_VERSION,
    roomCode: challenge.roomCode,
    roomSessionId: challenge.roomSessionId,
    displayName,
    joinProof,
  });
  return guest.sent.at(-1);
}

describe('RoomStore (in-RAM 1:1 coordinator, protocol v2)', () => {
  it('creates a room with joinAuthKey, joins a guest via challenge-response, relays v2 E2EE traffic without senderName, and rejects a 3rd entrant', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const store = new RoomStore(clock);

    const host = createFakeClient();
    const guest = createFakeClient();
    const intruder = createFakeClient();

    const joinAuthKey = await deriveJoinAuthKey(TEST_SECRET_A, 'X9K2-P7M4');

    store.handleMessage(host.client, {
      type: 'create_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'x9k2p7m4',
      displayName: 'Ana',
      mode: 'normal',
      joinAuthKey,
      inactivityDurationMs: 60_000,
    });

    expect(host.sent).toHaveLength(1);
    const hostJoined = host.sent[0];
    expect(hostJoined.type).toBe('room_joined');
    if (hostJoined.type !== 'room_joined') throw new Error('Expected room_joined');
    expect(hostJoined.roomCode).toBe('X9K2-P7M4');
    expect(isValidBase64UrlBytes(hostJoined.roomSessionId, 16)).toBe(true);
    expect(isValidBase64UrlBytes(hostJoined.sessionToken, 32)).toBe(true);
    expect(hostJoined.participant.role).toBe('host');
    expect(hostJoined.participant.displayName).toBe('Ana');
    expect(hostJoined.expiresAt).toBe(1_700_000_060_000);
    expect(host.getAuthCount()).toBe(1);

    clock.advanceBy(5_000);

    const guestJoined = await joinViaChallenge(store, guest, 'X9K2-P7M4', 'João', TEST_SECRET_A);
    expect(guestJoined?.type).toBe('room_joined');
    if (!guestJoined || guestJoined.type !== 'room_joined') {
      throw new Error('Expected room_joined');
    }
    expect(guestJoined.roomSessionId).toBe(hostJoined.roomSessionId);
    expect(isValidBase64UrlBytes(guestJoined.sessionToken, 32)).toBe(true);
    expect(guestJoined.participant.role).toBe('guest');
    expect(guestJoined.participants).toHaveLength(2);
    expect(guest.getAuthCount()).toBe(1);

    const hostPeerJoined = host.sent.find((m) => m.type === 'participant_joined');
    expect(hostPeerJoined).toBeDefined();

    // Intruder gets room_full at join_init without leaking anything to host or guest
    const hostCountBefore = host.sent.length;
    const guestCountBefore = guest.sent.length;
    store.handleMessage(intruder.client, {
      type: 'join_init',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'X9K2-P7M4',
    });
    expect(intruder.sent).toEqual([
      {
        type: 'room_error',
        version: WS_PROTOCOL_VERSION,
        code: 'room_full',
      },
    ]);
    expect(host.sent).toHaveLength(hostCountBefore);
    expect(guest.sent).toHaveLength(guestCountBefore);

    // Key exchange relay (host sends ek, guest sends ct; mismatched role fields rejected)
    store.handleMessage(host.client, {
      type: 'key_exchange',
      version: WS_PROTOCOL_VERSION,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: { kty: 'EC', crv: 'P-256', x: VALID_JWK_X, y: VALID_JWK_Y },
      mlkemEncapsulationKey: VALID_EK,
    });
    expect(guest.sent.at(-1)).toEqual({
      type: 'key_exchange',
      version: WS_PROTOCOL_VERSION,
      senderId: hostJoined.participant.id,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: { kty: 'EC', crv: 'P-256', x: VALID_JWK_X, y: VALID_JWK_Y },
      mlkemEncapsulationKey: VALID_EK,
    });

    // Host attempting to send mlkemCiphertext is rejected
    store.handleMessage(host.client, {
      type: 'key_exchange',
      version: WS_PROTOCOL_VERSION,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: { kty: 'EC', crv: 'P-256', x: VALID_JWK_X, y: VALID_JWK_Y },
      mlkemCiphertext: VALID_CT,
    });
    expect(host.sent.at(-1)).toMatchObject({ type: 'room_error', code: 'transport_error' });

    // Key confirm, SAS confirm, SAS reject, rekey_exchange relays
    store.handleMessage(guest.client, {
      type: 'key_confirm',
      version: WS_PROTOCOL_VERSION,
      epoch: 0,
      macTag: VALID_TAG,
    });
    expect(host.sent.at(-1)).toEqual({
      type: 'key_confirm',
      version: WS_PROTOCOL_VERSION,
      senderId: guestJoined.participant.id,
      epoch: 0,
      macTag: VALID_TAG,
    });

    store.handleMessage(guest.client, {
      type: 'sas_confirm',
      version: WS_PROTOCOL_VERSION,
      macTag: VALID_TAG,
    });
    expect(host.sent.at(-1)).toEqual({
      type: 'sas_confirm',
      version: WS_PROTOCOL_VERSION,
      senderId: guestJoined.participant.id,
      macTag: VALID_TAG,
    });

    store.handleMessage(host.client, {
      type: 'rekey_exchange',
      version: WS_PROTOCOL_VERSION,
      suite: E2EE_SUITE_V2,
      epoch: 1,
      rekeyNonce: VALID_REKEY_NONCE,
      publicKeyJwk: { kty: 'EC', crv: 'P-256', x: VALID_JWK_X, y: VALID_JWK_Y },
      mlkemEncapsulationKey: VALID_EK,
      authTag: VALID_TAG,
    });
    expect(guest.sent.at(-1)).toMatchObject({
      type: 'rekey_exchange',
      senderId: hostJoined.participant.id,
      epoch: 1,
    });

    // Typing relay
    store.handleMessage(guest.client, {
      type: 'typing',
      version: WS_PROTOCOL_VERSION,
      isTyping: true,
    });
    expect(host.sent.at(-1)).toEqual({
      type: 'typing',
      version: WS_PROTOCOL_VERSION,
      participantId: guestJoined.participant.id,
      isTyping: true,
    });

    // Encrypted message relay strips any extra senderName and preserves opaque payload
    const maliciousEnvelope = {
      version: 2,
      roomCode: 'X9K2-P7M4',
      senderId: 'spoofed-id',
      senderName: 'LEAKED_NAME',
      senderRole: 'guest' as const,
      seq: 1,
      iv: 'iv-1',
      ciphertext: 'opaque-cipher',
      sentAt: 1_700_000_005_500,
    };
    store.handleMessage(host.client, {
      type: 'encrypted_message',
      version: WS_PROTOCOL_VERSION,
      envelope: maliciousEnvelope,
    });

    const relayed = guest.sent.find((m) => m.type === 'encrypted_message');
    expect(relayed).toBeDefined();
    if (!relayed || relayed.type !== 'encrypted_message') throw new Error('Expected encrypted_message');
    expect(relayed.envelope).not.toHaveProperty('senderName');
    expect(relayed.envelope.senderId).toBe(hostJoined.participant.id);
    expect(relayed.envelope.senderRole).toBe('host');
    expect(relayed.envelope.ciphertext).toBe('opaque-cipher');
  });

  it('rejects unknown rooms with room_not_found, invalid codes with invalid_code, wrong/expired/replayed joinProof with invalid_invite, and active room collision without oracle', async () => {
    const clock = new ManualClock(1_000_000);
    const store = new RoomStore(clock, { joinChallengeTtlMs: 15_000 });
    const host = createFakeClient();
    const collider = createFakeClient();
    const attacker = createFakeClient();

    const authKey = await deriveJoinAuthKey(TEST_SECRET_A, 'A7K9-M2P4');
    store.handleMessage(host.client, {
      type: 'create_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
      displayName: 'Ana',
      mode: 'normal',
      joinAuthKey: authKey,
    });

    // Active room collision returns generic transport_error without oracle message
    store.handleMessage(collider.client, {
      type: 'create_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
      displayName: 'Collider',
      mode: 'normal',
      joinAuthKey: authKey,
    });
    expect(collider.sent).toEqual([
      {
        type: 'room_error',
        version: WS_PROTOCOL_VERSION,
        code: 'transport_error',
      },
    ]);

    // Unknown room
    store.handleMessage(attacker.client, {
      type: 'join_init',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'Z9Y8-X7W6',
    });
    expect(attacker.sent.at(-1)).toEqual({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code: 'room_not_found',
    });

    // Invalid code
    store.handleMessage(attacker.client, {
      type: 'join_init',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'BAD',
    });
    expect(attacker.sent.at(-1)).toEqual({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code: 'invalid_code',
    });

    // Wrong invite secret -> invalid_invite
    const wrongJoin = await joinViaChallenge(store, attacker, 'A7K9-M2P4', 'Mallory', TEST_SECRET_B);
    expect(wrongJoin).toEqual({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code: 'invalid_invite',
    });
    expect(attacker.getFailureCount()).toBeGreaterThan(0);

    // Expired challenge -> invalid_invite
    store.handleMessage(attacker.client, {
      type: 'join_init',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
    });
    const challenge = attacker.sent.at(-1);
    if (!challenge || challenge.type !== 'join_challenge') throw new Error('Expected join_challenge');
    const validProof = await computeJoinProof(authKey, {
      roomCode: challenge.roomCode,
      roomSessionId: challenge.roomSessionId,
      challengeNonce: challenge.challengeNonce,
    });
    clock.advanceBy(15_001);
    store.handleMessage(attacker.client, {
      type: 'join_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: challenge.roomCode,
      roomSessionId: challenge.roomSessionId,
      displayName: 'Mallory',
      joinProof: validProof,
    });
    expect(attacker.sent.at(-1)).toEqual({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code: 'invalid_invite',
    });

    // Replaying the same challenge nonce (even with valid proof) fails with invalid_invite
    store.handleMessage(attacker.client, {
      type: 'join_init',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
    });
    const ch2 = attacker.sent.at(-1);
    if (!ch2 || ch2.type !== 'join_challenge') throw new Error('Expected join_challenge');
    const proof2 = await computeJoinProof(authKey, {
      roomCode: ch2.roomCode,
      roomSessionId: ch2.roomSessionId,
      challengeNonce: ch2.challengeNonce,
    });
    // First attempt with wrong roomSessionId consumes the challenge
    store.handleMessage(attacker.client, {
      type: 'join_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: ch2.roomCode,
      roomSessionId: encodeBase64Url(new Uint8Array(16).fill(0x99)),
      displayName: 'Mallory',
      joinProof: proof2,
    });
    expect(attacker.sent.at(-1)).toEqual({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code: 'invalid_invite',
    });
    // Second attempt reusing the consumed challenge also fails
    store.handleMessage(attacker.client, {
      type: 'join_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: ch2.roomCode,
      roomSessionId: ch2.roomSessionId,
      displayName: 'Mallory',
      joinProof: proof2,
    });
    expect(attacker.sent.at(-1)).toEqual({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code: 'invalid_invite',
    });
  });

  it('rotates single-use 256-bit sessionToken atomically on reconnect_room, detaches previousSession before close (SEC-011), and invalidates tokens on leave/purge', async () => {
    const clock = new ManualClock(1_000_000);
    const store = new RoomStore(clock);
    const host = createFakeClient();
    const guest1 = createFakeClient();

    const authKey = await deriveJoinAuthKey(TEST_SECRET_A, 'A7K9-M2P4');
    store.handleMessage(host.client, {
      type: 'create_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
      displayName: 'Ana',
      mode: 'normal',
      joinAuthKey: authKey,
    });
    const hostJoined = host.sent[0];
    if (hostJoined.type !== 'room_joined' || !hostJoined.sessionToken) {
      throw new Error('Expected host sessionToken');
    }

    const guestJoined = await joinViaChallenge(store, guest1, 'A7K9-M2P4', 'João', TEST_SECRET_A);
    if (!guestJoined || guestJoined.type !== 'room_joined' || !guestJoined.sessionToken) {
      throw new Error('Expected guest sessionToken');
    }

    // Concurrent reconnect_room from a new socket while previous socket close triggers handleDisconnect
    const guest2 = createFakeClient();
    // Simulate real WS close handler calling store.handleDisconnect(guest1.client) synchronously inside close()
    const origClose = guest1.client.close!;
    guest1.client.close = () => {
      origClose();
      store.handleDisconnect(guest1.client);
    };

    store.handleMessage(guest2.client, {
      type: 'reconnect_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
      sessionToken: guestJoined.sessionToken,
    });

    const reconnected = guest2.sent[0];
    expect(reconnected.type).toBe('reconnected');
    if (reconnected.type !== 'reconnected') throw new Error('Expected reconnected');
    expect(reconnected.roomSessionId).toBe(hostJoined.roomSessionId);
    expect(isValidBase64UrlBytes(reconnected.sessionToken, 32)).toBe(true);
    expect(reconnected.sessionToken).not.toBe(guestJoined.sessionToken);
    expect(guest1.isClosed()).toBe(true);
    // Detach-before-close prevented spurious 'reconnecting' emission to host!
    expect(host.sent.some((m) => m.type === 'reconnecting')).toBe(false);

    // Reusing the old sessionToken fails immediately (SEC-010 / SEC-011)
    const replayClient = createFakeClient();
    store.handleMessage(replayClient.client, {
      type: 'reconnect_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
      sessionToken: guestJoined.sessionToken,
    });
    expect(replayClient.sent).toEqual([
      { type: 'room_error', version: WS_PROTOCOL_VERSION, code: 'room_not_found' },
    ]);

    // Guest leaves explicitly -> rotated token is also invalidated
    store.handleMessage(guest2.client, {
      type: 'leave_room',
      version: WS_PROTOCOL_VERSION,
    });
    const postLeave = createFakeClient();
    store.handleMessage(postLeave.client, {
      type: 'reconnect_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
      sessionToken: reconnected.sessionToken,
    });
    expect(postLeave.sent).toEqual([
      { type: 'room_error', version: WS_PROTOCOL_VERSION, code: 'room_not_found' },
    ]);
  });

  it('debounces notify_activity activity_reset broadcasts to 5s minimum intervals', async () => {
    const clock = new ManualClock(1_000_000);
    const store = new RoomStore(clock, { inactivityDurationMs: 60_000 });
    const host = createFakeClient();
    const authKey = await deriveJoinAuthKey(TEST_SECRET_A, 'A7K9-M2P4');

    store.handleMessage(host.client, {
      type: 'create_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'A7K9-M2P4',
      displayName: 'Ana',
      mode: 'normal',
      joinAuthKey: authKey,
    });

    clock.advanceBy(1_000);
    store.handleMessage(host.client, { type: 'notify_activity', version: WS_PROTOCOL_VERSION });
    expect(host.sent.filter((m) => m.type === 'activity_reset')).toHaveLength(1);

    // Within 5s -> debounced (no new activity_reset)
    clock.advanceBy(4_999);
    store.handleMessage(host.client, { type: 'notify_activity', version: WS_PROTOCOL_VERSION });
    expect(host.sent.filter((m) => m.type === 'activity_reset')).toHaveLength(1);

    // At +5s -> allowed
    clock.advanceBy(1);
    store.handleMessage(host.client, { type: 'notify_activity', version: WS_PROTOCOL_VERSION });
    expect(host.sent.filter((m) => m.type === 'activity_reset')).toHaveLength(2);
  });
});
