// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  computeJoinProof,
  constantTimeEqualBytes,
  decodeBase64UrlStrict,
  deriveJoinAuthKey,
  encodeBase64Url,
  isValidBase64UrlBytes,
} from './joinAuth';
import { normalizeOnionAddress } from './onionAddress';
import {
  E2EE_SUITE_V2,
  WS_PROTOCOL_VERSION,
  parseClientWsMessage,
  parseServerWsMessage,
  sanitizeRuntimeInfo,
} from './protocol';

const VALID_32B_A = encodeBase64Url(new Uint8Array(32).fill(0x11));
const VALID_32B_B = encodeBase64Url(new Uint8Array(32).fill(0x22));
const VALID_16B = encodeBase64Url(new Uint8Array(16).fill(0x33));
const VALID_48B = encodeBase64Url(new Uint8Array(48).fill(0x44));
const VALID_1568B = encodeBase64Url(new Uint8Array(1568).fill(0x55));
const VALID_IV_B64 = Buffer.from(new Uint8Array(12).fill(0x66)).toString('base64');
const VALID_CIPHER_B64 = Buffer.from(new Uint8Array(32).fill(0x77)).toString('base64');
const VALID_ONION = `http://${'a'.repeat(56)}.onion`;
const VALID_JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: VALID_32B_A,
  y: VALID_32B_B,
};

describe('shared/onionAddress & sanitizeRuntimeInfo', () => {
  it('validates publicOrigin as strict http/https origin, normalizes onionAddress via normalizeOnionAddress, and scopes turnConfigured to normal mode', () => {
    expect(
      sanitizeRuntimeInfo({
        runtimeMode: 'normal',
        publicOrigin: 'https://pulso-demo.trycloudflare.com/room/X9K2-P7M4?x=1#k=abc',
        tunnelActive: true,
        tunnelProvider: 'cloudflare',
        turnConfigured: true,
        extraSecret: 'leak',
      }),
    ).toEqual({
      runtimeMode: 'normal',
      publicOrigin: 'https://pulso-demo.trycloudflare.com',
      tunnelActive: true,
      tunnelProvider: 'cloudflare',
      turnConfigured: true,
    });

    expect(
      sanitizeRuntimeInfo({
        runtimeMode: 'tor',
        torStatus: 'ready',
        onionAddress: `${'a'.repeat(56)}.onion`,
        turnConfigured: true,
      }),
    ).toEqual({
      runtimeMode: 'tor',
      torStatus: 'ready',
      onionAddress: VALID_ONION,
    });

    // Rejects invalid onionAddress in RuntimeInfo
    expect(
      sanitizeRuntimeInfo({
        runtimeMode: 'tor',
        torStatus: 'ready',
        onionAddress: 'https://evil.example.com',
      }),
    ).toEqual({
      runtimeMode: 'tor',
      torStatus: 'ready',
    });

    expect(normalizeOnionAddress('http://short.onion')).toBeNull();
    expect(normalizeOnionAddress(VALID_ONION)).toBe(VALID_ONION);
  });

  it('preserves valid neutral turnProvider only in normal mode when turnConfigured is true and strips untrusted/secret fields', () => {
    for (const provider of ['cloudflare', 'metered', 'expressturn'] as const) {
      expect(
        sanitizeRuntimeInfo({
          runtimeMode: 'normal',
          turnConfigured: true,
          turnProvider: provider,
          turnUrls: ['turn:user:pass@turn.cloudflare.com:3478'],
          TURN_URLS: 'turn:turn.cloudflare.com:3478',
          username: 'u',
          turnUsername: 'tu',
          credential: 'c',
          turnCredential: 'tc',
          TURN_SECRET: 'sec',
          turnSecret: 'ts',
          cloudflareTurnKeyId: 'kid',
          cloudflareApiToken: 'tok',
          token: 't',
          iceServers: [{ urls: 'turn:turn.cloudflare.com:3478', username: 'u', credential: 'c' }],
        }),
      ).toEqual({
        runtimeMode: 'normal',
        turnConfigured: true,
        turnProvider: provider,
      });
    }

    // Strips turnProvider when turnConfigured is false or omitted
    expect(
      sanitizeRuntimeInfo({
        runtimeMode: 'normal',
        turnConfigured: false,
        turnProvider: 'cloudflare',
      }),
    ).toEqual({
      runtimeMode: 'normal',
      turnConfigured: false,
    });
    expect(
      sanitizeRuntimeInfo({
        runtimeMode: 'normal',
        turnProvider: 'cloudflare',
      }),
    ).toEqual({
      runtimeMode: 'normal',
    });

    // Strips untrusted or URL-like turnProvider values
    for (const untrusted of [
      'turn:user:pass@turn.cloudflare.com:3478',
      'coturn.internal',
      'https://evil.example',
    ]) {
      expect(
        sanitizeRuntimeInfo({
          runtimeMode: 'normal',
          turnConfigured: true,
          turnProvider: untrusted,
        }),
      ).toEqual({
        runtimeMode: 'normal',
        turnConfigured: true,
      });
    }

    // Strips both turnConfigured and turnProvider in Tor mode
    expect(
      sanitizeRuntimeInfo({
        runtimeMode: 'tor',
        torStatus: 'ready',
        turnConfigured: true,
        turnProvider: 'cloudflare',
      }),
    ).toEqual({
      runtimeMode: 'tor',
      torStatus: 'ready',
    });
  });
});

describe('shared/joinAuth', () => {
  it('validates canonical base64url lengths strictly and derives domain-separated joinAuthKey + joinProof', async () => {
    expect(isValidBase64UrlBytes(VALID_32B_A, 32)).toBe(true);
    expect(isValidBase64UrlBytes(`${VALID_32B_A}=`, 32)).toBe(false);
    expect(isValidBase64UrlBytes('short', 32)).toBe(false);
    // Non-canonical trailing bits (last char 'B' instead of 'A'/'Q'/'g'/'w' when 32 bytes % 3 === 2)
    const nonCanonical = `${VALID_32B_A.slice(0, -1)}B`;
    expect(decodeBase64UrlStrict(nonCanonical, 32)).toBeNull();

    const authKey1 = await deriveJoinAuthKey(VALID_32B_A, 'x9k2p7m4');
    const authKey2 = await deriveJoinAuthKey(VALID_32B_A, 'X9K2-P7M4');
    const authKeyOtherRoom = await deriveJoinAuthKey(VALID_32B_A, 'A7K9-M2P4');
    expect(authKey1).toBe(authKey2);
    expect(authKey1).not.toBe(VALID_32B_A);
    expect(authKey1).not.toBe(authKeyOtherRoom);
    expect(isValidBase64UrlBytes(authKey1, 32)).toBe(true);

    const proof1 = await computeJoinProof(authKey1, {
      roomCode: 'X9K2-P7M4',
      roomSessionId: VALID_16B,
      challengeNonce: VALID_32B_B,
    });
    const proof2 = await computeJoinProof(authKey1, {
      roomCode: 'X9K2-P7M4',
      roomSessionId: VALID_16B,
      challengeNonce: VALID_32B_B,
    });
    const proofDiffNonce = await computeJoinProof(authKey1, {
      roomCode: 'X9K2-P7M4',
      roomSessionId: VALID_16B,
      challengeNonce: VALID_32B_A,
    });
    expect(proof1).toBe(proof2);
    expect(proof1).not.toBe(proofDiffNonce);
    expect(isValidBase64UrlBytes(proof1, 32)).toBe(true);

    const b1 = decodeBase64UrlStrict(proof1, 32)!;
    const b2 = decodeBase64UrlStrict(proof2, 32)!;
    const b3 = decodeBase64UrlStrict(proofDiffNonce, 32)!;
    expect(constantTimeEqualBytes(b1, b2)).toBe(true);
    expect(constantTimeEqualBytes(b1, b3)).toBe(false);
  });
});

describe('shared/protocol WS_PROTOCOL_VERSION = 2 strict parsers', () => {
  it('parses valid v2 client messages and normalizes roomCode and onionAddress', () => {
    expect(WS_PROTOCOL_VERSION).toBe(2);

    const createNormal = parseClientWsMessage({
      type: 'create_room',
      version: 2,
      roomCode: 'x9k2p7m4',
      displayName: 'Ana',
      mode: 'normal',
      joinAuthKey: VALID_32B_A,
      inactivityDurationMs: 60_000,
    });
    expect(createNormal).toEqual({
      type: 'create_room',
      version: 2,
      roomCode: 'X9K2-P7M4',
      displayName: 'Ana',
      mode: 'normal',
      joinAuthKey: VALID_32B_A,
      inactivityDurationMs: 60_000,
    });

    const createTor = parseClientWsMessage({
      type: 'create_room',
      version: 2,
      roomCode: 'T7R2-M9P4',
      displayName: 'Ana',
      mode: 'tor',
      onionAddress: `${'a'.repeat(56)}.onion`,
      joinAuthKey: VALID_32B_A,
    });
    expect(createTor).toMatchObject({
      type: 'create_room',
      mode: 'tor',
      onionAddress: VALID_ONION,
    });

    expect(
      parseClientWsMessage({
        type: 'join_init',
        version: 2,
        roomCode: 'x9k2p7m4',
      }),
    ).toEqual({
      type: 'join_init',
      version: 2,
      roomCode: 'X9K2-P7M4',
    });

    expect(
      parseClientWsMessage({
        type: 'join_room',
        version: 2,
        roomCode: 'X9K2-P7M4',
        roomSessionId: VALID_16B,
        displayName: 'Bob',
        joinProof: VALID_32B_B,
      }),
    ).toBeTruthy();

    expect(
      parseClientWsMessage({
        type: 'key_exchange',
        version: 2,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: VALID_JWK,
        mlkemEncapsulationKey: VALID_1568B,
      }),
    ).toBeTruthy();

    expect(
      parseClientWsMessage({
        type: 'key_confirm',
        version: 2,
        epoch: 0,
        macTag: VALID_48B,
      }),
    ).toBeTruthy();

    expect(
      parseClientWsMessage({
        type: 'sas_confirm',
        version: 2,
        macTag: VALID_48B,
      }),
    ).toBeTruthy();

    expect(
      parseClientWsMessage({
        type: 'sas_reject',
        version: 2,
      }),
    ).toBeTruthy();

    expect(
      parseClientWsMessage({
        type: 'rekey_exchange',
        version: 2,
        suite: E2EE_SUITE_V2,
        epoch: 1,
        rekeyNonce: VALID_16B,
        publicKeyJwk: VALID_JWK,
        mlkemCiphertext: VALID_1568B,
        authTag: VALID_48B,
      }),
    ).toBeTruthy();

    expect(
      parseClientWsMessage({
        type: 'call_signal',
        version: 2,
        envelope: {
          version: 2,
          roomCode: 'x9k2p7m4',
          senderId: 'p1',
          senderRole: 'host',
          seq: 1,
          iv: VALID_IV_B64,
          ciphertext: VALID_CIPHER_B64,
          sentAt: 1_700_000_000_000,
        },
      }),
    ).toEqual({
      type: 'call_signal',
      version: 2,
      envelope: {
        version: 2,
        roomCode: 'X9K2-P7M4',
        senderId: 'p1',
        senderRole: 'host',
        seq: 1,
        iv: VALID_IV_B64,
        ciphertext: VALID_CIPHER_B64,
        sentAt: 1_700_000_000_000,
      },
    });
  });

  it('rejects extra properties, v1 messages, hasSecret, private JWK d, invalid onionAddress, and malformed fields', () => {
    // Version 1 rejected
    expect(
      parseClientWsMessage({
        type: 'join_init',
        version: 1,
        roomCode: 'X9K2-P7M4',
      }),
    ).toBeNull();

    // Extra property rejected
    expect(
      parseClientWsMessage({
        type: 'notify_activity',
        version: 2,
        padding: 'extra',
      }),
    ).toBeNull();

    // hasSecret rejected
    expect(
      parseClientWsMessage({
        type: 'key_exchange',
        version: 2,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: VALID_JWK,
        mlkemEncapsulationKey: VALID_1568B,
        hasSecret: false,
      }),
    ).toBeNull();

    // Private JWK parameter 'd' rejected
    expect(
      parseClientWsMessage({
        type: 'key_exchange',
        version: 2,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: { ...VALID_JWK, d: VALID_32B_A },
        mlkemEncapsulationKey: VALID_1568B,
      }),
    ).toBeNull();

    // Both or neither ML-KEM fields rejected
    expect(
      parseClientWsMessage({
        type: 'key_exchange',
        version: 2,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: VALID_JWK,
        mlkemEncapsulationKey: VALID_1568B,
        mlkemCiphertext: VALID_1568B,
      }),
    ).toBeNull();

    // Invalid onionAddress in tor mode or onionAddress in normal mode rejected
    expect(
      parseClientWsMessage({
        type: 'create_room',
        version: 2,
        roomCode: 'X9K2-P7M4',
        displayName: 'Ana',
        mode: 'tor',
        onionAddress: 'https://evil.com',
        joinAuthKey: VALID_32B_A,
      }),
    ).toBeNull();

    expect(
      parseClientWsMessage({
        type: 'create_room',
        version: 2,
        roomCode: 'X9K2-P7M4',
        displayName: 'Ana',
        mode: 'normal',
        onionAddress: VALID_ONION,
        joinAuthKey: VALID_32B_A,
      }),
    ).toBeNull();

    // senderName inside encrypted_message envelope rejected
    expect(
      parseClientWsMessage({
        type: 'encrypted_message',
        version: 2,
        envelope: {
          version: 2,
          roomCode: 'X9K2-P7M4',
          senderId: 'p1',
          senderRole: 'host',
          senderName: 'Leaked',
          seq: 1,
          iv: 'iv',
          ciphertext: 'ct',
          sentAt: 1000,
        },
      }),
    ).toBeNull();

    // Legacy plaintext call_signal rejected
    expect(
      parseClientWsMessage({
        type: 'call_signal',
        version: 2,
        signal: { type: 'offer', fromId: 'p1', payload: { sdp: 'v=0' } },
      }),
    ).toBeNull();

    // call_signal with envelope version 1 or extra fields rejected
    expect(
      parseClientWsMessage({
        type: 'call_signal',
        version: 2,
        envelope: {
          version: 1,
          roomCode: 'X9K2-P7M4',
          senderId: 'p1',
          senderRole: 'host',
          seq: 1,
          iv: VALID_IV_B64,
          ciphertext: VALID_CIPHER_B64,
          sentAt: 1000,
        },
      }),
    ).toBeNull();

    expect(
      parseClientWsMessage({
        type: 'call_signal',
        version: 2,
        envelope: {
          version: 2,
          roomCode: 'X9K2-P7M4',
          senderId: 'p1',
          senderRole: 'host',
          senderName: 'Leaked',
          seq: 1,
          iv: VALID_IV_B64,
          ciphertext: VALID_CIPHER_B64,
          sentAt: 1000,
        },
      }),
    ).toBeNull();
  });

  it('parses valid v2 server messages and rejects malformed or extra-property server frames', () => {
    expect(
      parseServerWsMessage({
        type: 'join_challenge',
        version: 2,
        roomCode: 'X9K2-P7M4',
        roomSessionId: VALID_16B,
        challengeNonce: VALID_32B_A,
        expiresAt: 1_700_000_015_000,
      }),
    ).toBeTruthy();

    expect(
      parseServerWsMessage({
        type: 'reconnected',
        version: 2,
        roomCode: 'X9K2-P7M4',
        roomSessionId: VALID_16B,
        participant: { id: 'p1', displayName: 'Ana', role: 'host', online: true },
        participants: [{ id: 'p1', displayName: 'Ana', role: 'host', online: true }],
        mode: 'normal',
        expiresAt: 1_700_003_600_000,
        sessionToken: VALID_32B_B,
      }),
    ).toBeTruthy();

    // Missing sessionToken on reconnected rejected
    expect(
      parseServerWsMessage({
        type: 'reconnected',
        version: 2,
        roomCode: 'X9K2-P7M4',
        roomSessionId: VALID_16B,
        participant: { id: 'p1', displayName: 'Ana', role: 'host', online: true },
        participants: [{ id: 'p1', displayName: 'Ana', role: 'host', online: true }],
        mode: 'normal',
        expiresAt: 1_700_003_600_000,
      }),
    ).toBeNull();

    // Server room_error invalid_invite accepted
    expect(
      parseServerWsMessage({
        type: 'room_error',
        version: 2,
        code: 'invalid_invite',
      }),
    ).toEqual({
      type: 'room_error',
      version: 2,
      code: 'invalid_invite',
    });

    // Extra field on server message rejected
    expect(
      parseServerWsMessage({
        type: 'room_error',
        version: 2,
        code: 'invalid_invite',
        extra: 1,
      }),
    ).toBeNull();

    // Encrypted call_signal server frame accepted; legacy plaintext and v1 envelope rejected
    expect(
      parseServerWsMessage({
        type: 'call_signal',
        version: 2,
        envelope: {
          version: 2,
          roomCode: 'X9K2-P7M4',
          senderId: 'p1',
          senderRole: 'host',
          seq: 1,
          iv: VALID_IV_B64,
          ciphertext: VALID_CIPHER_B64,
          sentAt: 1_700_000_000_000,
        },
      }),
    ).toBeTruthy();

    expect(
      parseServerWsMessage({
        type: 'call_signal',
        version: 2,
        signal: { type: 'offer', fromId: 'p1', payload: {} },
      }),
    ).toBeNull();

    expect(
      parseServerWsMessage({
        type: 'call_signal',
        version: 2,
        envelope: {
          version: 1,
          roomCode: 'X9K2-P7M4',
          senderId: 'p1',
          senderRole: 'host',
          seq: 1,
          iv: VALID_IV_B64,
          ciphertext: VALID_CIPHER_B64,
          sentAt: 1_700_000_000_000,
        },
      }),
    ).toBeNull();
  });
});
