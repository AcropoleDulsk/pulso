import { describe, expect, it, vi } from 'vitest';
import {
  INVITE_SECRET_BYTES,
  MLKEM1024_CT_BYTES,
  MLKEM1024_EK_BYTES,
  decodeBase64UrlStrict,
  encodeBase64Url,
} from '../../shared/joinAuth';
import { E2EE_SUITE_V2 } from '../../shared/protocol';
import {
  E2EE_PROTOCOL_VERSION,
  E2eeCounterExhaustedError,
  MAX_MESSAGES_PER_EPOCH,
} from './cipherPort';
import { createE2eeSession } from './e2eeSession';

const VALID_SECRET_BYTES = new Uint8Array(INVITE_SECRET_BYTES).fill(0x42);
const VALID_SECRET_B64U = encodeBase64Url(VALID_SECRET_BYTES);
const ROOM_CODE = 'X9K2-P7M4';
const ROOM_SESSION_ID = 'cm9vbS1zZXNzaW9uLTE2Yg';
const HOST_ID = 'host-uuid-1';
const GUEST_ID = 'guest-uuid-2';

describe('e2eeSession v2 (P256-MLKEM1024 + SHA-384 + KC + SAS + Re-key)', () => {
  it('enforces mandatory 32-byte canonical #k without UTF-8 fallback and validates construction inputs', () => {
    expect(() =>
      createE2eeSession({
        role: 'host',
        roomCode: ROOM_CODE,
        roomSessionId: ROOM_SESSION_ID,
        localParticipantId: HOST_ID,
        secretKey: 'not-a-valid-32-byte-base64url-secret',
      }),
    ).toThrow(/secret/i);

    expect(() =>
      createE2eeSession({
        role: 'host',
        roomCode: ROOM_CODE,
        roomSessionId: ROOM_SESSION_ID,
        localParticipantId: HOST_ID,
        secretKey: `${VALID_SECRET_B64U}=`, // padded base64url must fail
      }),
    ).toThrow(/secret/i);

    expect(() =>
      createE2eeSession({
        role: 'host',
        roomCode: ROOM_CODE,
        roomSessionId: ROOM_SESSION_ID,
        localParticipantId: HOST_ID,
        secretKey: new Uint8Array(16),
      }),
    ).toThrow(/secret/i);

    expect(() =>
      createE2eeSession({
        role: 'host',
        roomCode: 'INVALID',
        roomSessionId: ROOM_SESSION_ID,
        localParticipantId: HOST_ID,
        secretKey: VALID_SECRET_B64U,
      }),
    ).toThrow(/roomCode/i);

    expect(() =>
      createE2eeSession({
        role: 'host',
        roomCode: ROOM_CODE,
        roomSessionId: '',
        localParticipantId: HOST_ID,
        secretKey: VALID_SECRET_B64U,
      }),
    ).toThrow(/roomSessionId/i);

    const session = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: new Uint8Array(VALID_SECRET_BYTES),
    });
    expect(session.getSuite()).toBe(E2EE_SUITE_V2);
    expect(session.getEpoch()).toBe(0);
    expect(session.isKeyConfirmed()).toBe(false);
    expect(session.isSasVerified()).toBe(false);
    expect(session.isApplicationReady()).toBe(false);
    expect(session.isReady()).toBe(false);
    expect(session.getSasCode()).toBeNull();
    session.destroy();
  });

  it('completes 1-RTT asymmetric P256-MLKEM1024 handshake, bilateral key_confirm, SAS unlock, and blocks second completeKeyExchange', async () => {
    const host = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const guest = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
    });

    const hostInit = await host.init();
    const guestInit = await guest.init();

    expect(hostInit.version).toBe(E2EE_PROTOCOL_VERSION);
    expect(hostInit.suite).toBe(E2EE_SUITE_V2);
    expect(hostInit.publicKeyJwk.kty).toBe('EC');
    expect(hostInit.publicKeyJwk.crv).toBe('P-256');
    expect(hostInit.publicKeyJwk).not.toHaveProperty('d');
    expect(hostInit.mlkemEncapsulationKey).toBeDefined();
    expect(decodeBase64UrlStrict(hostInit.mlkemEncapsulationKey!, MLKEM1024_EK_BYTES)).not.toBeNull();

    expect(guestInit.version).toBe(E2EE_PROTOCOL_VERSION);
    expect(guestInit.suite).toBe(E2EE_SUITE_V2);
    expect(guestInit.mlkemEncapsulationKey).toBeUndefined();

    // Guest receives Host's key_exchange and encapsulates ML-KEM-1024
    const guestHandshake = await guest.completeKeyExchange({
      peerParticipantId: HOST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: hostInit.publicKeyJwk,
      mlkemEncapsulationKey: hostInit.mlkemEncapsulationKey,
    });

    expect(guestHandshake.epoch).toBe(0);
    expect(guestHandshake.responseKeyExchange).toBeDefined();
    expect(guestHandshake.responseKeyExchange!.version).toBe(E2EE_PROTOCOL_VERSION);
    expect(guestHandshake.responseKeyExchange!.suite).toBe(E2EE_SUITE_V2);
    expect(
      decodeBase64UrlStrict(guestHandshake.responseKeyExchange!.mlkemCiphertext, MLKEM1024_CT_BYTES),
    ).not.toBeNull();

    // Before bilateral key_confirm, SAS must remain locked (null) and app not ready
    expect(guest.isKeyConfirmed()).toBe(false);
    expect(guest.getSasCode()).toBeNull();
    expect(guest.isApplicationReady()).toBe(false);

    // Host receives Guest's key_exchange and decapsulates ML-KEM-1024
    const hostHandshake = await host.completeKeyExchange({
      peerParticipantId: GUEST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: guestHandshake.responseKeyExchange!.publicKeyJwk,
      mlkemCiphertext: guestHandshake.responseKeyExchange!.mlkemCiphertext,
    });

    expect(hostHandshake.epoch).toBe(0);
    expect(hostHandshake.responseKeyExchange).toBeUndefined();
    expect(host.isKeyConfirmed()).toBe(false);
    expect(host.getSasCode()).toBeNull();

    // Second completeKeyExchange on the same E2eeSession instance must be blocked
    await expect(
      host.completeKeyExchange({
        peerParticipantId: GUEST_ID,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: guestHandshake.responseKeyExchange!.publicKeyJwk,
        mlkemCiphertext: guestHandshake.responseKeyExchange!.mlkemCiphertext,
      }),
    ).rejects.toThrow(/already/i);

    // Bilateral key_confirm unlocks identical SAS
    const hostSas = await host.verifyKeyConfirm(0, guestHandshake.keyConfirmMacTag);
    const guestSas = await guest.verifyKeyConfirm(0, hostHandshake.keyConfirmMacTag);

    expect(hostSas).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(hostSas).toBe(guestSas);
    expect(host.isKeyConfirmed()).toBe(true);
    expect(guest.isKeyConfirmed()).toBe(true);
    expect(host.getSasCode()).toBe(hostSas);
    expect(guest.getSasCode()).toBe(guestSas);

    // Still not application ready before mutual SAS confirmation
    expect(host.isSasVerified()).toBe(false);
    expect(host.isApplicationReady()).toBe(false);
    expect(host.getMediaRootKey()).toBeNull();

    host.destroy();
    guest.destroy();
  });

  it('rejects JWK with private d, off-curve point, key reflection, and invalid ML-KEM sizes', async () => {
    const host = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const hostInit = await host.init();

    // Reflection attack: passing own public key back as peer
    const guestReflect = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    await guestReflect.init();

    const guest2 = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const validGuestRes = await guest2.completeKeyExchange({
      peerParticipantId: HOST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: hostInit.publicKeyJwk,
      mlkemEncapsulationKey: hostInit.mlkemEncapsulationKey,
    });
    const validCt = validGuestRes.responseKeyExchange!.mlkemCiphertext;

    // 1) JWK with private coordinate `d`
    const h1 = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    await h1.init();
    await expect(
      h1.completeKeyExchange({
        peerParticipantId: GUEST_ID,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: {
          ...validGuestRes.responseKeyExchange!.publicKeyJwk,
          d: encodeBase64Url(new Uint8Array(32).fill(1)),
        },
        mlkemCiphertext: validCt,
      }),
    ).rejects.toThrow();

    // 2) Off-curve point (x = 0, y = 0)
    const h2 = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    await h2.init();
    const zeroCoord = encodeBase64Url(new Uint8Array(32));
    await expect(
      h2.completeKeyExchange({
        peerParticipantId: GUEST_ID,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: { kty: 'EC', crv: 'P-256', x: zeroCoord, y: zeroCoord },
        mlkemCiphertext: validCt,
      }),
    ).rejects.toThrow();

    // 3) Reflection of Host's own publicKeyJwk back to Host
    const h3 = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const h3Init = await h3.init();
    await expect(
      h3.completeKeyExchange({
        peerParticipantId: GUEST_ID,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: h3Init.publicKeyJwk,
        mlkemCiphertext: validCt,
      }),
    ).rejects.toThrow(/reflection/i);

    // 4) Invalid ML-KEM ek/ct length
    const gBadEk = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    await expect(
      gBadEk.completeKeyExchange({
        peerParticipantId: HOST_ID,
        suite: E2EE_SUITE_V2,
        publicKeyJwk: hostInit.publicKeyJwk,
        mlkemEncapsulationKey: encodeBase64Url(new Uint8Array(100)),
      }),
    ).rejects.toThrow();

    // 5) Failed key_confirm destroys session fail-closed
    const h4 = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const h4Init = await h4.init();
    const g4 = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const g4Res = await g4.completeKeyExchange({
      peerParticipantId: HOST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: h4Init.publicKeyJwk,
      mlkemEncapsulationKey: h4Init.mlkemEncapsulationKey,
    });
    await h4.completeKeyExchange({
      peerParticipantId: GUEST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: g4Res.responseKeyExchange!.publicKeyJwk,
      mlkemCiphertext: g4Res.responseKeyExchange!.mlkemCiphertext,
    });

    const badTag = encodeBase64Url(new Uint8Array(48).fill(0x99));
    await expect(h4.verifyKeyConfirm(0, badTag)).rejects.toThrow(/key confirmation/i);
    expect(h4.getSasCode()).toBeNull();
    expect(h4.isKeyConfirmed()).toBe(false);
    await expect(h4.init()).rejects.toThrow(/destroyed/i);

    host.destroy();
    guestReflect.destroy();
    guest2.destroy();
    h1.destroy();
    h2.destroy();
    h3.destroy();
    gBadEk.destroy();
    g4.destroy();
  });

  it('requires mutual authenticated SAS confirmation before encrypt/decrypt, separates text & signal channels, and rejects tampering/replay', async () => {
    const host = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const guest = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
    });

    const hostInit = await host.init();
    const guestHs = await guest.completeKeyExchange({
      peerParticipantId: HOST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: hostInit.publicKeyJwk,
      mlkemEncapsulationKey: hostInit.mlkemEncapsulationKey,
    });
    const hostHs = await host.completeKeyExchange({
      peerParticipantId: GUEST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: guestHs.responseKeyExchange!.publicKeyJwk,
      mlkemCiphertext: guestHs.responseKeyExchange!.mlkemCiphertext,
    });
    await host.verifyKeyConfirm(0, guestHs.keyConfirmMacTag);
    await guest.verifyKeyConfirm(0, hostHs.keyConfirmMacTag);

    // Pre-SAS hard gate blocks encryption and media root key access
    await expect(
      host.encrypt('Blocked before SAS', {
        roomCode: ROOM_CODE,
        senderId: HOST_ID,
        senderRole: 'host',
      }),
    ).rejects.toThrow(/SAS|ready/i);

    // Host confirms SAS; Guest must reject reflection of Host's macTag and forged macTag
    const hostSasTag = await host.confirmLocalSas();
    expect(await host.verifyPeerSasConfirm(hostSasTag, HOST_ID)).toBe(false);
    expect(await guest.verifyPeerSasConfirm(encodeBase64Url(new Uint8Array(48).fill(1)), HOST_ID)).toBe(false);
    expect(guest.isSasVerified()).toBe(false);

    // Legitimate peer sas_confirm verification
    expect(await guest.verifyPeerSasConfirm(hostSasTag, HOST_ID)).toBe(true);
    expect(guest.isSasVerified()).toBe(false); // guest hasn't confirmed locally yet

    const guestSasTag = await guest.confirmLocalSas();
    expect(guest.isApplicationReady()).toBe(true);
    expect(await host.verifyPeerSasConfirm(guestSasTag, GUEST_ID)).toBe(true);
    expect(host.isApplicationReady()).toBe(true);
    expect(host.getMediaRootKey()).not.toBeNull();
    expect(guest.getMediaRootKey()).not.toBeNull();

    // Text channel works bidirectionally with version: 2
    const env1 = await host.encrypt('Mensagem 1', {
      roomCode: ROOM_CODE,
      senderId: HOST_ID,
      senderRole: 'host',
    });
    expect(env1.version).toBe(E2EE_PROTOCOL_VERSION);
    expect(env1.seq).toBe(1);
    expect(await guest.decrypt(env1)).toBe('Mensagem 1');

    // Cross-channel isolation: text envelope cannot be decrypted by decryptSignal
    await expect(guest.decryptSignal(env1)).rejects.toThrow();

    // Signal channel has its own independent seq counter starting at 1
    const sig1 = await host.encryptSignal('{"signalType":"offer"}', {
      roomCode: ROOM_CODE,
      senderId: HOST_ID,
      senderRole: 'host',
    });
    expect(sig1.seq).toBe(1);
    expect(await guest.decryptSignal(sig1)).toBe('{"signalType":"offer"}');

    // Tampered ciphertext and replay rejected without advancing lastSeenSeq
    await expect(guest.decrypt(env1)).rejects.toThrow(/replay|out-of-order/i);
    const env2 = await host.encrypt('Mensagem 2', {
      roomCode: ROOM_CODE,
      senderId: HOST_ID,
      senderRole: 'host',
    });
    await expect(guest.decrypt({ ...env2, senderId: 'spoofed-id' })).rejects.toThrow();
    expect(await guest.decrypt(env2)).toBe('Mensagem 2');

    // sas_reject computes authenticated tag and destroys session immediately
    const rejectTag = await guest.rejectLocalSas();
    expect(rejectTag).toBeDefined();
    expect(guest.isApplicationReady()).toBe(false);
    expect(guest.getSasCode()).toBeNull();
    expect(await host.verifyPeerSasReject(rejectTag!, GUEST_ID)).toBe(true);

    host.destroy();
  });

  it('executes authenticated hybrid PQ/T re-key (epoch 0 -> 1), preserves SAS, resets counters, and rejects forged rekey', async () => {
    const host = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const guest = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
    });

    const hostInit = await host.init();
    const guestHs = await guest.completeKeyExchange({
      peerParticipantId: HOST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: hostInit.publicKeyJwk,
      mlkemEncapsulationKey: hostInit.mlkemEncapsulationKey,
    });
    const hostHs = await host.completeKeyExchange({
      peerParticipantId: GUEST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: guestHs.responseKeyExchange!.publicKeyJwk,
      mlkemCiphertext: guestHs.responseKeyExchange!.mlkemCiphertext,
    });
    const sasBefore = await host.verifyKeyConfirm(0, guestHs.keyConfirmMacTag);
    await guest.verifyKeyConfirm(0, hostHs.keyConfirmMacTag);
    const hTag = await host.confirmLocalSas();
    const gTag = await guest.confirmLocalSas();
    await guest.verifyPeerSasConfirm(hTag, HOST_ID);
    await host.verifyPeerSasConfirm(gTag, GUEST_ID);

    const epoch0Msg = await host.encrypt('Before rekey', {
      roomCode: ROOM_CODE,
      senderId: HOST_ID,
      senderRole: 'host',
    });
    expect(epoch0Msg.seq).toBe(1);
    expect(await guest.decrypt(epoch0Msg)).toBe('Before rekey');

    // Host initiates rekey -> Guest responds -> Host completes -> bilateral KC(1)
    const rekeyReq = await host.initiateRekey();
    expect(rekeyReq.epoch).toBe(1);
    expect(rekeyReq.mlkemEncapsulationKey).toBeDefined();

    const guestRekeyRes = await guest.respondToRekey({ ...rekeyReq, senderId: HOST_ID });
    expect(guestRekeyRes.epoch).toBe(1);
    expect(guestRekeyRes.responseRekeyExchange.mlkemCiphertext).toBeDefined();

    const hostRekeyComp = await host.completeRekey({
      ...guestRekeyRes.responseRekeyExchange,
      senderId: GUEST_ID,
    });
    expect(hostRekeyComp.epoch).toBe(1);

    // Keys not switched until verifyKeyConfirm(1, ...)
    expect(host.getEpoch()).toBe(0);
    expect(guest.getEpoch()).toBe(0);

    const hostSasAfter = await host.verifyKeyConfirm(1, guestRekeyRes.keyConfirmMacTag);
    const guestSasAfter = await guest.verifyKeyConfirm(1, hostRekeyComp.keyConfirmMacTag);

    expect(hostSasAfter).toBe(sasBefore);
    expect(guestSasAfter).toBe(sasBefore);
    expect(host.getEpoch()).toBe(1);
    expect(guest.getEpoch()).toBe(1);
    expect(host.isSasVerified()).toBe(true);
    expect(guest.isSasVerified()).toBe(true);

    // Counters reset cleanly at seq = 1 under new Epoch 1 keys, old epoch 0 msg fails
    const epoch1Msg = await host.encrypt('After rekey', {
      roomCode: ROOM_CODE,
      senderId: HOST_ID,
      senderRole: 'host',
    });
    expect(epoch1Msg.seq).toBe(1);
    expect(await guest.decrypt(epoch1Msg)).toBe('After rekey');
    await expect(guest.decrypt(epoch0Msg)).rejects.toThrow();

    // Tampered rekey authTag destroys session fail-closed
    const badRekey = await host.initiateRekey();
    await expect(
      guest.respondToRekey({
        ...badRekey,
        senderId: HOST_ID,
        authTag: encodeBase64Url(new Uint8Array(48).fill(0xaa)),
      }),
    ).rejects.toThrow();
    expect(guest.isApplicationReady()).toBe(false);

    host.destroy();
  });

  it('enforces 2^31 - 1 message ceiling (E2eeCounterExhaustedError) and zeroes sensitive RAM buffers', async () => {
    expect(MAX_MESSAGES_PER_EPOCH).toBe(2_147_483_647);

    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    const host = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
      maxMessagesPerEpoch: 2,
    });
    const guest = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
      maxMessagesPerEpoch: 2,
    });

    const hostInit = await host.init();
    const guestHs = await guest.completeKeyExchange({
      peerParticipantId: HOST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: hostInit.publicKeyJwk,
      mlkemEncapsulationKey: hostInit.mlkemEncapsulationKey,
    });
    const hostHs = await host.completeKeyExchange({
      peerParticipantId: GUEST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: guestHs.responseKeyExchange!.publicKeyJwk,
      mlkemCiphertext: guestHs.responseKeyExchange!.mlkemCiphertext,
    });
    await host.verifyKeyConfirm(0, guestHs.keyConfirmMacTag);
    await guest.verifyKeyConfirm(0, hostHs.keyConfirmMacTag);
    const hTag = await host.confirmLocalSas();
    const gTag = await guest.confirmLocalSas();
    await guest.verifyPeerSasConfirm(hTag, HOST_ID);
    await host.verifyPeerSasConfirm(gTag, GUEST_ID);

    // Check that fill(0) was called on 3168B mlkemDk, 64B mlkemSeed, 48B ssHybrid/salt, 80B ikm, 32B secretKey/ecdh/mlkemSs
    const zeroedLengths = new Set(
      fillSpy.mock.calls
        .map((call, idx) => (call[0] === 0 ? (fillSpy.mock.contexts[idx] as Uint8Array).byteLength : -1))
        .filter((len) => len > 0),
    );
    expect(zeroedLengths.has(3168)).toBe(true); // mlkemDk
    expect(zeroedLengths.has(64)).toBe(true); // mlkemSeed
    expect(zeroedLengths.has(48)).toBe(true); // ssHybrid / salt
    expect(zeroedLengths.has(80)).toBe(true); // ikm (48 + 32)
    expect(zeroedLengths.has(32)).toBe(true); // secretKeyBytes / ecdhBytes / mlkemSs

    const m1 = await host.encrypt('1', { roomCode: ROOM_CODE, senderId: HOST_ID, senderRole: 'host' });
    const m2 = await host.encrypt('2', { roomCode: ROOM_CODE, senderId: HOST_ID, senderRole: 'host' });
    expect(host.needsRekey()).toBe(true);

    await expect(
      host.encrypt('3', { roomCode: ROOM_CODE, senderId: HOST_ID, senderRole: 'host' }),
    ).rejects.toBeInstanceOf(E2eeCounterExhaustedError);

    expect(await guest.decrypt(m1)).toBe('1');
    expect(await guest.decrypt(m2)).toBe('2');

    // Re-key resets ceiling and allows sending again
    const rekeyReq = await host.initiateRekey();
    const guestRes = await guest.respondToRekey({ ...rekeyReq, senderId: HOST_ID });
    const hostComp = await host.completeRekey({ ...guestRes.responseRekeyExchange, senderId: GUEST_ID });
    await host.verifyKeyConfirm(1, guestRes.keyConfirmMacTag);
    await guest.verifyKeyConfirm(1, hostComp.keyConfirmMacTag);

    expect(host.needsRekey()).toBe(false);
    const mAfter = await host.encrypt('after', {
      roomCode: ROOM_CODE,
      senderId: HOST_ID,
      senderRole: 'host',
    });
    expect(await guest.decrypt(mAfter)).toBe('after');

    fillSpy.mockRestore();
    host.destroy();
    guest.destroy();
  });

  it('binds transcript_v2 to roomSessionId and participantIds (mismatch fails key_confirm)', async () => {
    const host = createE2eeSession({
      role: 'host',
      roomCode: ROOM_CODE,
      roomSessionId: ROOM_SESSION_ID,
      localParticipantId: HOST_ID,
      secretKey: VALID_SECRET_B64U,
    });
    const guestWrongRoomSession = createE2eeSession({
      role: 'guest',
      roomCode: ROOM_CODE,
      roomSessionId: 'ZGlmZmVyZW50LXNlc3Npb24',
      localParticipantId: GUEST_ID,
      secretKey: VALID_SECRET_B64U,
    });

    const hostInit = await host.init();
    const guestHs = await guestWrongRoomSession.completeKeyExchange({
      peerParticipantId: HOST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: hostInit.publicKeyJwk,
      mlkemEncapsulationKey: hostInit.mlkemEncapsulationKey,
    });
    await host.completeKeyExchange({
      peerParticipantId: GUEST_ID,
      suite: E2EE_SUITE_V2,
      publicKeyJwk: guestHs.responseKeyExchange!.publicKeyJwk,
      mlkemCiphertext: guestHs.responseKeyExchange!.mlkemCiphertext,
    });

    await expect(host.verifyKeyConfirm(0, guestHs.keyConfirmMacTag)).rejects.toThrow(/key confirmation/i);
    expect(host.isKeyConfirmed()).toBe(false);
    guestWrongRoomSession.destroy();
  });
});
