// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { computeJoinProof, deriveJoinAuthKey, encodeBase64Url } from '../shared/joinAuth';
import {
  E2EE_SUITE_V2,
  WS_PROTOCOL_VERSION,
  type ServerWsMessage,
  type WireEncryptedEnvelope,
} from '../shared/protocol';
import { createE2eeSession } from '../src/crypto/e2eeSession';
import { createServer } from './app';
import { ManualClock } from './clock';
import { RoomStore, type ClientSession } from './roomStore';

const SIG_SECRET = encodeBase64Url(new Uint8Array(32).fill(0x12));

function makeDummyEnvelope(overrides: Partial<WireEncryptedEnvelope> = {}): WireEncryptedEnvelope {
  return {
    version: WS_PROTOCOL_VERSION,
    roomCode: 'X9K2-P7M4',
    senderId: 'spoofed-id',
    senderRole: 'guest',
    seq: 1,
    iv: Buffer.from(new Uint8Array(12).fill(0x31)).toString('base64'),
    ciphertext: Buffer.from(new Uint8Array(32).fill(0x42)).toString('base64'),
    sentAt: 1_700_000_000_123,
    ...overrides,
  };
}

async function storeJoinViaChallenge(
  store: RoomStore,
  guest: { client: ClientSession; sent: ServerWsMessage[] },
  roomCode: string,
  displayName: string,
) {
  store.handleMessage(guest.client, {
    type: 'join_init',
    version: WS_PROTOCOL_VERSION,
    roomCode,
  });
  const challenge = guest.sent.at(-1);
  if (!challenge || challenge.type !== 'join_challenge') return;
  const authKey = await deriveJoinAuthKey(SIG_SECRET, roomCode);
  const joinProof = await computeJoinProof(authKey, {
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
}

async function wsJoinViaChallenge(
  ws: { send: (d: string) => void; once: (event: string, cb: (data: Buffer) => void) => void },
  roomCode: string,
  displayName: string,
) {
  const chP = nextWsMessage(ws);
  ws.send(JSON.stringify({ type: 'join_init', version: WS_PROTOCOL_VERSION, roomCode }));
  const ch = await chP;
  if (ch.type !== 'join_challenge') return ch;
  const authKey = await deriveJoinAuthKey(SIG_SECRET, roomCode);
  const joinProof = await computeJoinProof(authKey, {
    roomCode: ch.roomCode,
    roomSessionId: ch.roomSessionId,
    challengeNonce: ch.challengeNonce,
  });
  const joinedP = nextWsMessage(ws);
  ws.send(
    JSON.stringify({
      type: 'join_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: ch.roomCode,
      roomSessionId: ch.roomSessionId,
      displayName,
      joinProof,
    }),
  );
  return joinedP;
}

function createFakeClient() {
  const sent: ServerWsMessage[] = [];
  const client: ClientSession = {
    send(message) {
      sent.push(message);
    },
  };
  return { client, sent };
}

function nextWsMessage(ws: {
  once: (event: string, cb: (data: Buffer) => void) => void;
}): Promise<ServerWsMessage> {
  return new Promise((resolve) => {
    ws.once('message', (data) => {
      resolve(JSON.parse(data.toString('utf8')) as ServerWsMessage);
    });
  });
}

describe('WebRTC signaling & Tor blocking (RoomStore)', () => {
  it('delivers iceServers in Normal mode room_joined, forwards encrypted call_signal envelopes with authoritative sender metadata, and resets inactivity timer', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const customIce = [{ urls: ['stun:stun.l.google.com:19302'] }];
    const store = new RoomStore(clock, {
      iceServersProvider: () => customIce,
    });

    const host = createFakeClient();
    const guest = createFakeClient();
    const joinAuthKey = await deriveJoinAuthKey(SIG_SECRET, 'X9K2-P7M4');

    store.handleMessage(host.client, {
      type: 'create_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'X9K2-P7M4',
      displayName: 'Ana',
      mode: 'normal',
      joinAuthKey,
      inactivityDurationMs: 60_000,
    });

    const hostJoined = host.sent[0];
    expect(hostJoined.type).toBe('room_joined');
    if (hostJoined.type !== 'room_joined') throw new Error('Expected room_joined');
    expect(hostJoined.iceServers).toEqual(customIce);

    clock.advanceBy(10_000);

    await storeJoinViaChallenge(store, guest, 'X9K2-P7M4', 'João');

    const guestJoined = guest.sent.at(-1)!;
    expect(guestJoined.type).toBe('room_joined');
    if (guestJoined.type !== 'room_joined') throw new Error('Expected room_joined');
    expect(guestJoined.iceServers).toEqual(customIce);

    const hops = [
      {
        from: host,
        to: guest,
        expectedFromId: hostJoined.participant.id,
        expectedRole: 'host' as const,
        envelope: makeDummyEnvelope({
          roomCode: 'AAAA-AAAA',
          senderId: 'spoofed-host',
          senderRole: 'guest',
          seq: 1,
          ciphertext: Buffer.from('cipher-offer').toString('base64'),
        }),
      },
      {
        from: guest,
        to: host,
        expectedFromId: guestJoined.participant.id,
        expectedRole: 'guest' as const,
        envelope: makeDummyEnvelope({
          roomCode: 'BBBB-BBBB',
          senderId: 'spoofed-guest',
          senderRole: 'host',
          seq: 1,
          ciphertext: Buffer.from('cipher-answer').toString('base64'),
        }),
      },
      {
        from: host,
        to: guest,
        expectedFromId: hostJoined.participant.id,
        expectedRole: 'host' as const,
        envelope: makeDummyEnvelope({
          senderId: 'spoofed-host',
          senderRole: 'guest',
          seq: 2,
          ciphertext: Buffer.from('cipher-ice').toString('base64'),
        }),
      },
      {
        from: guest,
        to: host,
        expectedFromId: guestJoined.participant.id,
        expectedRole: 'guest' as const,
        envelope: makeDummyEnvelope({
          senderId: 'spoofed-guest',
          senderRole: 'host',
          seq: 2,
          ciphertext: Buffer.from('cipher-media-state').toString('base64'),
        }),
      },
      {
        from: host,
        to: guest,
        expectedFromId: hostJoined.participant.id,
        expectedRole: 'host' as const,
        envelope: makeDummyEnvelope({
          senderId: 'spoofed-host',
          senderRole: 'guest',
          seq: 3,
          ciphertext: Buffer.from('cipher-hangup').toString('base64'),
        }),
      },
    ];

    for (const entry of hops) {
      clock.advanceBy(15_000);
      const expectedExpiresAt = clock.now() + 60_000;

      store.handleMessage(entry.from.client, {
        type: 'call_signal',
        version: WS_PROTOCOL_VERSION,
        envelope: entry.envelope,
      });

      const relayed = entry.to.sent.find(
        (m): m is Extract<ServerWsMessage, { type: 'call_signal' }> =>
          m.type === 'call_signal' && m.envelope.ciphertext === entry.envelope.ciphertext,
      );
      expect(relayed).toBeDefined();
      expect(relayed?.envelope).toEqual({
        version: WS_PROTOCOL_VERSION,
        roomCode: 'X9K2-P7M4',
        senderId: entry.expectedFromId,
        senderRole: entry.expectedRole,
        seq: entry.envelope.seq,
        iv: entry.envelope.iv,
        ciphertext: entry.envelope.ciphertext,
        sentAt: entry.envelope.sentAt,
      });

      expect(host.sent.at(-1)).toEqual({
        type: 'activity_reset',
        version: WS_PROTOCOL_VERSION,
        expiresAt: expectedExpiresAt,
      });
      expect(guest.sent.at(-1)).toEqual({
        type: 'activity_reset',
        version: WS_PROTOCOL_VERSION,
        expiresAt: expectedExpiresAt,
      });
    }
  });

  it('relays E2EE v2 encrypted call_signal between SAS-verified host and guest through RoomStore without exposing SDP or signalType', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const store = new RoomStore(clock);
    const hostClient = createFakeClient();
    const guestClient = createFakeClient();
    const joinAuthKey = await deriveJoinAuthKey(SIG_SECRET, 'X9K2-P7M4');

    store.handleMessage(hostClient.client, {
      type: 'create_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'X9K2-P7M4',
      displayName: 'Ana',
      mode: 'normal',
      joinAuthKey,
    });
    const hostJoined = hostClient.sent[0];
    if (hostJoined.type !== 'room_joined') throw new Error('Expected room_joined');

    await storeJoinViaChallenge(store, guestClient, 'X9K2-P7M4', 'João');
    const guestJoined = guestClient.sent.at(-1);
    if (!guestJoined || guestJoined.type !== 'room_joined') throw new Error('Expected room_joined');

    const hostSession = createE2eeSession({
      role: 'host',
      roomCode: 'X9K2-P7M4',
      roomSessionId: hostJoined.roomSessionId,
      localParticipantId: hostJoined.participant.id,
      secretKey: SIG_SECRET,
    });
    const guestSession = createE2eeSession({
      role: 'guest',
      roomCode: 'X9K2-P7M4',
      roomSessionId: guestJoined.roomSessionId,
      localParticipantId: guestJoined.participant.id,
      secretKey: SIG_SECRET,
    });

    const hostInit = await hostSession.init();
    const guestRes = await guestSession.completeKeyExchange({
      peerParticipantId: hostJoined.participant.id,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: hostInit.publicKeyJwk,
      mlkemEncapsulationKey: hostInit.mlkemEncapsulationKey,
    });
    const hostRes = await hostSession.completeKeyExchange({
      peerParticipantId: guestJoined.participant.id,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: guestRes.responseKeyExchange!.publicKeyJwk,
      mlkemCiphertext: guestRes.responseKeyExchange!.mlkemCiphertext,
    });
    await hostSession.verifyKeyConfirm(0, guestRes.keyConfirmMacTag);
    await guestSession.verifyKeyConfirm(0, hostRes.keyConfirmMacTag);
    const hostSas = await hostSession.confirmLocalSas();
    const guestSas = await guestSession.confirmLocalSas();
    expect(await guestSession.verifyPeerSasConfirm(hostSas, hostJoined.participant.id)).toBe(true);
    expect(await hostSession.verifyPeerSasConfirm(guestSas, guestJoined.participant.id)).toBe(true);

    const plaintextSignal = JSON.stringify({
      signalType: 'offer',
      callId: 'call-123',
      dtlsFingerprints: ['AA'.repeat(32).match(/.{2}/g)!.join(':')],
      payload: { type: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 secret-sdp\r\n' },
    });

    const encryptedEnvelope = await hostSession.encryptSignal(plaintextSignal, {
      roomCode: 'X9K2-P7M4',
      senderId: hostJoined.participant.id,
      senderRole: 'host',
    });

    // Attempt senderId spoofing before sending to RoomStore
    store.handleMessage(hostClient.client, {
      type: 'call_signal',
      version: WS_PROTOCOL_VERSION,
      envelope: {
        ...encryptedEnvelope,
        senderId: 'spoofed-by-client',
        senderRole: 'guest',
      },
    });

    const relayed = guestClient.sent.find(
      (m): m is Extract<ServerWsMessage, { type: 'call_signal' }> => m.type === 'call_signal',
    );
    expect(relayed).toBeDefined();
    expect(relayed!.envelope.senderId).toBe(hostJoined.participant.id);
    expect(relayed!.envelope.senderRole).toBe('host');

    const wireString = JSON.stringify(relayed);
    expect(wireString).not.toContain('secret-sdp');
    expect(wireString).not.toContain('"offer"');
    expect(wireString).not.toContain('call-123');

    const decrypted = await guestSession.decryptSignal(relayed!.envelope);
    expect(decrypted).toBe(plaintextSignal);

    hostSession.destroy();
    guestSession.destroy();
  });

  it('omits iceServers in Tor mode room_joined and rejects call_signal with tor_video_blocked without forwarding or resetting activity', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const store = new RoomStore(clock, {
      iceServersProvider: () => [{ urls: ['stun:stun.l.google.com:19302'] }],
    });

    const host = createFakeClient();
    const guest = createFakeClient();
    const joinAuthKey = await deriveJoinAuthKey(SIG_SECRET, 'T7R2-M9P4');

    store.handleMessage(host.client, {
      type: 'create_room',
      version: WS_PROTOCOL_VERSION,
      roomCode: 'T7R2-M9P4',
      displayName: 'Ana',
      mode: 'tor',
      onionAddress: 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion',
      joinAuthKey,
      inactivityDurationMs: 60_000,
    });

    const hostJoined = host.sent[0];
    expect(hostJoined.type).toBe('room_joined');
    expect(hostJoined).not.toHaveProperty('iceServers');

    await storeJoinViaChallenge(store, guest, 'T7R2-M9P4', 'João');

    const guestJoined = guest.sent.at(-1)!;
    expect(guestJoined.type).toBe('room_joined');
    expect(guestJoined).not.toHaveProperty('iceServers');

    const guestCountBefore = guest.sent.length;
    const hostCountBefore = host.sent.length;

    clock.advanceBy(10_000);

    for (let seq = 1; seq <= 5; seq += 1) {
      store.handleMessage(host.client, {
        type: 'call_signal',
        version: WS_PROTOCOL_VERSION,
        envelope: makeDummyEnvelope({ roomCode: 'T7R2-M9P4', senderRole: 'host', seq }),
      });

      expect(host.sent.at(-1)).toEqual({
        type: 'room_error',
        version: WS_PROTOCOL_VERSION,
        code: 'tor_video_blocked',
        message: 'Video calls are blocked in Tor mode',
      });
    }

    expect(host.sent).toHaveLength(hostCountBefore + 5);
    expect(guest.sent).toHaveLength(guestCountBefore);
    expect(guest.sent.some((m) => m.type === 'call_signal' || m.type === 'activity_reset')).toBe(
      false,
    );
  });
});

describe('WebRTC signaling & Tor blocking (Fastify injectWS)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('delivers iceServers, relays encrypted call_signal, rejects legacy plaintext signal, and broadcasts activity_reset in Normal mode over /ws', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const app = await createServer({
      clock,
      iceServersProvider: () => [
        { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
      ],
    });
    await app.ready();
    cleanups.push(() => app.close());

    const hostWs = await app.injectWS('/ws');
    const guestWs = await app.injectWS('/ws');
    cleanups.push(() => hostWs.close());
    cleanups.push(() => guestWs.close());

    const hostJoinedPromise = nextWsMessage(hostWs);
    const joinAuthKey = await deriveJoinAuthKey(SIG_SECRET, 'X9K2-P7M4');
    hostWs.send(
      JSON.stringify({
        type: 'create_room',
        version: WS_PROTOCOL_VERSION,
        roomCode: 'X9K2-P7M4',
        displayName: 'Ana',
        mode: 'normal',
        joinAuthKey,
        inactivityDurationMs: 60_000,
      }),
    );
    const hostJoined = await hostJoinedPromise;
    expect(hostJoined.type).toBe('room_joined');
    if (hostJoined.type !== 'room_joined') throw new Error('Expected room_joined');
    expect(hostJoined.iceServers).toEqual([
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    ]);

    const hostPeerJoinedPromise = nextWsMessage(hostWs);
    const guestJoined = await wsJoinViaChallenge(guestWs, 'X9K2-P7M4', 'João');
    await hostPeerJoinedPromise;
    if (guestJoined.type !== 'room_joined') throw new Error('Expected room_joined');
    expect(guestJoined.iceServers).toEqual([
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    ]);

    // Legacy plaintext call_signal must be rejected with transport_error
    const legacyErrPromise = nextWsMessage(hostWs);
    hostWs.send(
      JSON.stringify({
        type: 'call_signal',
        version: WS_PROTOCOL_VERSION,
        signal: {
          type: 'offer',
          fromId: 'ignored',
          payload: { type: 'offer', sdp: 'v=0' },
        },
      }),
    );
    expect(await legacyErrPromise).toMatchObject({
      type: 'room_error',
      code: 'transport_error',
    });

    clock.advanceBy(12_000);
    const guestCallSignalPromise = nextWsMessage(guestWs);
    const hostResetPromise = nextWsMessage(hostWs);
    const envelope = makeDummyEnvelope({
      roomCode: 'ZZZZ-ZZZZ',
      senderId: 'ignored',
      senderRole: 'guest',
      seq: 1,
    });

    hostWs.send(
      JSON.stringify({
        type: 'call_signal',
        version: WS_PROTOCOL_VERSION,
        envelope,
      }),
    );

    const [guestCallSignal, hostReset] = await Promise.all([
      guestCallSignalPromise,
      hostResetPromise,
    ]);
    expect(guestCallSignal).toEqual({
      type: 'call_signal',
      version: WS_PROTOCOL_VERSION,
      envelope: {
        ...envelope,
        roomCode: 'X9K2-P7M4',
        senderId: hostJoined.participant.id,
        senderRole: 'host',
      },
    });
    expect(hostReset).toEqual({
      type: 'activity_reset',
      version: WS_PROTOCOL_VERSION,
      expiresAt: 1_700_000_072_000,
    });
  });

  it('omits iceServers and rejects call_signal with tor_video_blocked in Tor mode over /ws', async () => {
    const app = await createServer({
      clock: new ManualClock(1_700_000_000_000),
      iceServersProvider: () => [{ urls: ['stun:stun.l.google.com:19302'] }],
    });
    await app.ready();
    cleanups.push(() => app.close());

    const hostWs = await app.injectWS('/ws');
    const guestWs = await app.injectWS('/ws');
    cleanups.push(() => hostWs.close());
    cleanups.push(() => guestWs.close());

    const hostJoinedPromise = nextWsMessage(hostWs);
    const joinAuthKey = await deriveJoinAuthKey(SIG_SECRET, 'T7R2-M9P4');
    hostWs.send(
      JSON.stringify({
        type: 'create_room',
        version: WS_PROTOCOL_VERSION,
        roomCode: 'T7R2-M9P4',
        displayName: 'Ana',
        mode: 'tor',
        joinAuthKey,
      }),
    );
    const hostJoined = await hostJoinedPromise;
    expect(hostJoined).not.toHaveProperty('iceServers');

    const hostPeerPromise = nextWsMessage(hostWs);
    const guestJoined = await wsJoinViaChallenge(guestWs, 'T7R2-M9P4', 'João');
    await hostPeerPromise;
    expect(guestJoined).not.toHaveProperty('iceServers');

    const guestMessages: ServerWsMessage[] = [];
    guestWs.on('message', (data: Buffer) => {
      guestMessages.push(JSON.parse(data.toString('utf8')) as ServerWsMessage);
    });

    const hostErrorPromise = nextWsMessage(hostWs);
    hostWs.send(
      JSON.stringify({
        type: 'call_signal',
        version: WS_PROTOCOL_VERSION,
        envelope: makeDummyEnvelope({ roomCode: 'T7R2-M9P4', senderRole: 'host' }),
      }),
    );

    const hostError = await hostErrorPromise;
    expect(hostError).toEqual({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code: 'tor_video_blocked',
      message: 'Video calls are blocked in Tor mode',
    });

    await new Promise((r) => setTimeout(r, 25));
    expect(guestMessages).toEqual([]);
  });

  it('forces Tor mode, omits iceServers, and rejects call_signal when server runtimeMode is tor even if client requests mode normal', async () => {
    const torOnion = 'http://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.onion';
    const app = await createServer({
      clock: new ManualClock(1_700_000_000_000),
      runtimeInfo: {
        runtimeMode: 'tor',
        torStatus: 'ready',
        onionAddress: torOnion,
      },
      iceServersProvider: () => [{ urls: ['stun:stun.l.google.com:19302'] }],
    });
    await app.ready();
    cleanups.push(() => app.close());

    const hostWs = await app.injectWS('/ws');
    const guestWs = await app.injectWS('/ws');
    cleanups.push(() => hostWs.close());
    cleanups.push(() => guestWs.close());

    const hostJoinedPromise = nextWsMessage(hostWs);
    const joinAuthKey = await deriveJoinAuthKey(SIG_SECRET, 'T8R4-M2P9');
    hostWs.send(
      JSON.stringify({
        type: 'create_room',
        version: WS_PROTOCOL_VERSION,
        roomCode: 'T8R4-M2P9',
        displayName: 'Ana',
        mode: 'normal',
        joinAuthKey,
      }),
    );
    const hostJoined = await hostJoinedPromise;
    expect(hostJoined).toMatchObject({
      type: 'room_joined',
      mode: 'tor',
      onionAddress: torOnion,
    });
    expect(hostJoined).not.toHaveProperty('iceServers');

    const hostPeerPromise = nextWsMessage(hostWs);
    const guestJoined = await wsJoinViaChallenge(guestWs, 'T8R4-M2P9', 'João');
    await hostPeerPromise;
    expect(guestJoined).toMatchObject({
      type: 'room_joined',
      mode: 'tor',
      onionAddress: torOnion,
    });
    expect(guestJoined).not.toHaveProperty('iceServers');

    const guestMessages: ServerWsMessage[] = [];
    guestWs.on('message', (data: Buffer) => {
      guestMessages.push(JSON.parse(data.toString('utf8')) as ServerWsMessage);
    });

    const hostErrorPromise = nextWsMessage(hostWs);
    hostWs.send(
      JSON.stringify({
        type: 'call_signal',
        version: WS_PROTOCOL_VERSION,
        envelope: makeDummyEnvelope({ roomCode: 'T8R4-M2P9', senderRole: 'host' }),
      }),
    );

    const hostError = await hostErrorPromise;
    expect(hostError).toEqual({
      type: 'room_error',
      version: WS_PROTOCOL_VERSION,
      code: 'tor_video_blocked',
      message: 'Video calls are blocked in Tor mode',
    });

    await new Promise((r) => setTimeout(r, 25));
    expect(guestMessages).toEqual([]);
  });
});
