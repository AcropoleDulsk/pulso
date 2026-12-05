import { describe, expect, it } from 'vitest';
import {
  AntiReplayWindow,
  MEDIA_E2EE_REPLAY_WINDOW_SIZE,
  MEDIA_E2EE_TRAILER_BYTES,
  computeMediaFrameIv,
  decryptMediaFrame,
  encryptMediaFrame,
  normalizeMediaCodec,
  rbspStuff,
  rbspUnstuff,
  type MediaCipherContext,
  type MediaKeyMaterial,
} from './mediaE2eeFrame';

async function makeKeyMaterial(keyGeneration = 0, seedByte = 0x11): Promise<MediaKeyMaterial> {
  const rawKey = new Uint8Array(32).fill(seedByte);
  const key = await crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const salt = new Uint8Array(12);
  for (let i = 0; i < 12; i++) {
    salt[i] = (seedByte + i * 13) & 0xff;
  }
  return { keyGeneration, key, salt };
}

function makePatternBytes(length: number, offset = 1): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = (i * 37 + offset) & 0xff;
  }
  return out;
}

function containsStartCode(bytes: Uint8Array, fromOffset = 0): boolean {
  for (let i = fromOffset; i <= bytes.length - 3; i++) {
    if (bytes[i] === 0x00 && bytes[i + 1] === 0x00 && bytes[i + 2] === 0x01) {
      return true;
    }
  }
  return false;
}

function encodeLeb128(value: number): Uint8Array {
  const out: number[] = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    out.push(byte);
  } while (v > 0);
  return new Uint8Array(out);
}

describe('mediaE2eeFrame', () => {
  const baseContext: MediaCipherContext = {
    roomCode: 'X9K2-P7M4',
    callId: 'call-1234',
    direction: 'host-to-guest',
    mediaKind: 'video',
    codec: 'vp8',
  };

  it('normalizes codec MIME strings cleanly', () => {
    expect(normalizeMediaCodec('video/VP8', 'video')).toBe('vp8');
    expect(normalizeMediaCodec('video/vp9', 'video')).toBe('vp9');
    expect(normalizeMediaCodec('video/H264', 'video')).toBe('h264');
    expect(normalizeMediaCodec('video/avc1.42E01E', 'video')).toBe('h264');
    expect(normalizeMediaCodec('video/AV1', 'video')).toBe('av1');
    expect(normalizeMediaCodec('audio/opus', 'audio')).toBe('opus');
    expect(normalizeMediaCodec(undefined, 'audio')).toBe('opus');
    expect(normalizeMediaCodec(undefined, 'video')).toBe('unknown');
  });

  it('computes RFC 9605 style IV = mediaSalt XOR uint48 BE counter', () => {
    const salt = new Uint8Array([
      0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60,
    ]);
    const counter = 0x0102_0304_0506;
    const iv = computeMediaFrameIv(salt, counter);
    expect(iv).toEqual(
      new Uint8Array([
        0xaa,
        0xbb,
        0xcc,
        0xdd,
        0xee,
        0xff,
        0x10 ^ 0x01,
        0x20 ^ 0x02,
        0x30 ^ 0x03,
        0x40 ^ 0x04,
        0x50 ^ 0x05,
        0x60 ^ 0x06,
      ]),
    );
  });

  it('enforces a 128-frame UDP anti-replay sliding window', () => {
    expect(MEDIA_E2EE_REPLAY_WINDOW_SIZE).toBe(128);
    const win = new AntiReplayWindow(128);

    expect(win.canAccept(10)).toBe(true);
    win.markAccepted(10);
    expect(win.canAccept(12)).toBe(true);
    win.markAccepted(12);
    expect(win.canAccept(11)).toBe(true);
    win.markAccepted(11);
    expect(win.canAccept(9)).toBe(true);
    win.markAccepted(9);
    expect(win.canAccept(0)).toBe(true);
    win.markAccepted(0);

    // Duplicate rejected
    expect(win.canAccept(11)).toBe(false);
    expect(win.canAccept(12)).toBe(false);

    // Advance highest to 200 -> left edge is 200 - 128 + 1 = 73; 72 is too old
    expect(win.canAccept(200)).toBe(true);
    win.markAccepted(200);
    expect(win.canAccept(73)).toBe(true);
    expect(win.canAccept(72)).toBe(false);
    expect(win.canAccept(10)).toBe(false);
    expect(win.canAccept(-1)).toBe(false);
  });

  it('round-trips VP8 key (10B), delta (3B), and short (<3B) frames while preserving unencrypted header', async () => {
    const mat = await makeKeyMaterial(1, 0x22);

    const keyFrame = makePatternBytes(64, 5);
    const encKey = await encryptMediaFrame(keyFrame, 'key', 0, mat, baseContext);
    expect(encKey.subarray(0, 10)).toEqual(keyFrame.subarray(0, 10));
    expect(encKey.length).toBe(keyFrame.length + 16 + MEDIA_E2EE_TRAILER_BYTES);

    const windows = new Map<number, AntiReplayWindow>();
    const keys = new Map([[1, mat]]);
    const decKey = await decryptMediaFrame(encKey, keys, windows, baseContext);
    expect(decKey).not.toBeNull();
    expect(decKey!.plaintext).toEqual(keyFrame);
    expect(decKey!.keyGeneration).toBe(1);
    expect(decKey!.counter).toBe(0);

    const deltaFrame = makePatternBytes(48, 9);
    const encDelta = await encryptMediaFrame(deltaFrame, 'delta', 1, mat, baseContext);
    expect(encDelta.subarray(0, 3)).toEqual(deltaFrame.subarray(0, 3));
    const decDelta = await decryptMediaFrame(encDelta, keys, windows, baseContext);
    expect(decDelta!.plaintext).toEqual(deltaFrame);

    const tinyFrame = new Uint8Array([0xab, 0xcd]);
    const encTiny = await encryptMediaFrame(tinyFrame, 'delta', 2, mat, baseContext);
    const decTiny = await decryptMediaFrame(encTiny, keys, windows, baseContext);
    expect(decTiny!.plaintext).toEqual(tinyFrame);
  });

  it('round-trips VP9 (0B unencrypted) and Opus (1B TOC, empty DTX skipped)', async () => {
    const mat = await makeKeyMaterial(0, 0x33);
    const keys = new Map([[0, mat]]);

    const vp9Ctx: MediaCipherContext = { ...baseContext, codec: 'vp9' };
    const vp9Frame = makePatternBytes(80, 11);
    const encVp9 = await encryptMediaFrame(vp9Frame, 'key', 0, mat, vp9Ctx);
    expect(encVp9.length).toBe(vp9Frame.length + 16 + MEDIA_E2EE_TRAILER_BYTES);
    const decVp9 = await decryptMediaFrame(encVp9, keys, new Map(), vp9Ctx);
    expect(decVp9!.plaintext).toEqual(vp9Frame);

    const opusCtx: MediaCipherContext = { ...baseContext, mediaKind: 'audio', codec: 'opus' };
    const opusFrame = new Uint8Array([0xf8, 0x12, 0x34, 0x56, 0x78]);
    const encOpus = await encryptMediaFrame(opusFrame, 'empty', 0, mat, opusCtx);
    expect(encOpus[0]).toBe(0xf8); // 1B TOC preserved
    const decOpus = await decryptMediaFrame(encOpus, keys, new Map(), opusCtx);
    expect(decOpus!.plaintext).toEqual(opusFrame);

    const emptyDtx = new Uint8Array(0);
    const encEmpty = await encryptMediaFrame(emptyDtx, 'empty', 1, mat, opusCtx);
    expect(encEmpty.length).toBe(0);
  });

  it('performs deterministic H.264 RBSP byte-stuffing and prevents 0x000001 across 100 encrypted frames', async () => {
    const adversarial = new Uint8Array([
      0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x02, 0x00, 0x00, 0x03, 0x55,
    ]);
    const stuffed = rbspStuff(adversarial, 2);
    expect(containsStartCode(stuffed)).toBe(false);
    // Leading two zeros + 0x00 -> must insert 0x03 immediately
    expect(stuffed[0]).toBe(0x03);
    const unstuffed = rbspUnstuff(stuffed, 2);
    expect(unstuffed).toEqual(adversarial);

    const mat = await makeKeyMaterial(2, 0x44);
    const keys = new Map([[2, mat]]);
    const windows = new Map<number, AntiReplayWindow>();
    const h264Ctx: MediaCipherContext = { ...baseContext, codec: 'h264' };

    // SPS (type 7) + PPS (type 8) + IDR (type 5) + second slice (type 5)
    const sps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e]);
    const pps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80]);
    const idrHeader = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65]);
    const idrSliceHeader = new Uint8Array([0x88, 0x84]);
    const idrBody = makePatternBytes(90, 7);
    const slice2 = new Uint8Array([0x00, 0x00, 0x01, 0x65, 0xaa, 0xbb, 0xcc]);

    const h264Key = new Uint8Array(
      sps.length + pps.length + idrHeader.length + idrSliceHeader.length + idrBody.length + slice2.length,
    );
    let offset = 0;
    for (const part of [sps, pps, idrHeader, idrSliceHeader, idrBody, slice2]) {
      h264Key.set(part, offset);
      offset += part.length;
    }

    const expectedUnencryptedEnd =
      sps.length + pps.length + idrHeader.length + idrSliceHeader.length;
    for (let ctr = 0; ctr < 100; ctr++) {
      const encrypted = await encryptMediaFrame(h264Key, 'key', ctr, mat, h264Ctx);
      // Unencrypted prefix (SPS + PPS + IDR start code + NALU header + 2B slice header) is preserved intact
      expect(encrypted.subarray(0, expectedUnencryptedEnd)).toEqual(
        h264Key.subarray(0, expectedUnencryptedEnd),
      );
      // Zero 0x000001 start codes anywhere in the encrypted suffix (including boundary)
      expect(containsStartCode(encrypted, expectedUnencryptedEnd - 2)).toBe(false);

      const decrypted = await decryptMediaFrame(encrypted, keys, windows, h264Ctx);
      expect(decrypted).not.toBeNull();
      expect(decrypted!.plaintext).toEqual(h264Key);
    }

    // Raw 0x000001 injected into H.264 ciphertext body must fail closed
    const encOne = await encryptMediaFrame(h264Key, 'key', 100, mat, h264Ctx);
    const injected = new Uint8Array(encOne);
    injected[expectedUnencryptedEnd + 4] = 0x00;
    injected[expectedUnencryptedEnd + 5] = 0x00;
    injected[expectedUnencryptedEnd + 6] = 0x01;
    expect(await decryptMediaFrame(injected, keys, windows, h264Ctx)).toBeNull();
  });

  it('canonicalizes H.264 3-byte vs 4-byte Annex B start codes in AAD and rejects header tampering', async () => {
    const mat = await makeKeyMaterial(3, 0x45);
    const keys = new Map([[3, mat]]);
    const windows = new Map<number, AntiReplayWindow>();
    const h264Ctx: MediaCipherContext = { ...baseContext, codec: 'h264' };

    // Sender emits 3-byte start codes (0x000001) as seen on hardware encoders (VideoToolbox/Safari)
    const threeBytePFrame = new Uint8Array([
      0x00, 0x00, 0x01, 0x61, 0xe0, 0x00, ...makePatternBytes(48, 13),
    ]);
    const encrypted = await encryptMediaFrame(threeBytePFrame, 'delta', 7, mat, h264Ctx);
    // Simulate RFC 6184 RTP depacketizer normalizing 0x000001 -> 0x00000001 before receiver transform
    const normalizedWire = new Uint8Array(encrypted.length + 1);
    normalizedWire[0] = 0x00;
    normalizedWire.set(encrypted, 1);

    const decrypted = await decryptMediaFrame(normalizedWire, keys, windows, h264Ctx);
    expect(decrypted).not.toBeNull();
    expect(decrypted!.plaintext.subarray(0, 4)).toEqual(new Uint8Array([0x00, 0x00, 0x00, 0x01]));
    expect(decrypted!.plaintext.subarray(4)).toEqual(threeBytePFrame.subarray(3));

    // Tampering preserved slice header byte must still fail AAD check
    const tampered = new Uint8Array(normalizedWire);
    tampered[5] ^= 0x01;
    expect(await decryptMediaFrame(tampered, keys, windows, h264Ctx)).toBeNull();
  });

  it('allows AV1 OBU_TEMPORAL_DELIMITER stripped by WebRTC RTP packetizer while authenticating SequenceHeader/Frame OBU', async () => {
    const mat = await makeKeyMaterial(0, 0x56);
    const keys = new Map([[0, mat]]);
    const windows = new Map<number, AntiReplayWindow>();
    const av1Ctx: MediaCipherContext = { ...baseContext, codec: 'av1' };

    const tdObu = new Uint8Array([0x12, 0x00]); // OBU_TEMPORAL_DELIMITER stripped by RTP packetizer
    const seqObu = new Uint8Array([0x0a, 0x04, 0x10, 0x20, 0x30, 0x40]);
    const payload = makePatternBytes(30, 19);
    const frameObu = new Uint8Array([0x32, ...encodeLeb128(payload.length), ...payload]);
    const fullKeyFrame = new Uint8Array(tdObu.length + seqObu.length + frameObu.length);
    fullKeyFrame.set(tdObu, 0);
    fullKeyFrame.set(seqObu, tdObu.length);
    fullKeyFrame.set(frameObu, tdObu.length + seqObu.length);

    const encrypted = await encryptMediaFrame(fullKeyFrame, 'key', 0, mat, av1Ctx);
    // Simulate WebRTC AV1 RTP depacketizer delivering frame WITHOUT leading 2-byte TD OBU
    const wireWithoutTd = encrypted.subarray(tdObu.length);
    const decrypted = await decryptMediaFrame(wireWithoutTd, keys, windows, av1Ctx);
    expect(decrypted).not.toBeNull();
    expect(decrypted!.plaintext).toEqual(fullKeyFrame.subarray(tdObu.length));

    // Tampering SequenceHeader OBU or Frame OBU header byte MUST still fail GCM AAD authentication
    const tamperedSeq = new Uint8Array(wireWithoutTd);
    tamperedSeq[2] ^= 0x01;
    expect(await decryptMediaFrame(tamperedSeq, keys, windows, av1Ctx)).toBeNull();

    const tamperedFrameHdr = new Uint8Array(wireWithoutTd);
    tamperedFrameHdr[seqObu.length] ^= 0x04;
    expect(await decryptMediaFrame(tamperedFrameHdr, keys, windows, av1Ctx)).toBeNull();
  });

  it('round-trips AV1 OBUs (TemporalDelimiter + SequenceHeader + Frame OBU and multi-OBU)', async () => {
    const mat = await makeKeyMaterial(0, 0x55);
    const keys = new Map([[0, mat]]);
    const av1Ctx: MediaCipherContext = { ...baseContext, codec: 'av1' };

    // OBU_TEMPORAL_DELIMITER (type 2 -> 0x12, has_size=1 -> size 0)
    const tdObu = new Uint8Array([0x12, 0x00]);
    // OBU_SEQUENCE_HEADER (type 1 -> 0x0a, has_size=1 -> size 4)
    const seqObu = new Uint8Array([0x0a, 0x04, 0x10, 0x20, 0x30, 0x40]);
    // OBU_FRAME (type 6 -> 0x32, has_size=1, size 25)
    const framePayload = makePatternBytes(25, 3);
    const frameObu = new Uint8Array([0x32, ...encodeLeb128(framePayload.length), ...framePayload]);

    const av1Frame = new Uint8Array(tdObu.length + seqObu.length + frameObu.length);
    av1Frame.set(tdObu, 0);
    av1Frame.set(seqObu, tdObu.length);
    av1Frame.set(frameObu, tdObu.length + seqObu.length);

    const encrypted = await encryptMediaFrame(av1Frame, 'key', 0, mat, av1Ctx);
    // TD and SeqHdr OBUs remain intact at offset 0
    expect(encrypted.subarray(0, tdObu.length + seqObu.length)).toEqual(
      av1Frame.subarray(0, tdObu.length + seqObu.length),
    );
    // Target OBU header byte 0x32 preserved
    expect(encrypted[tdObu.length + seqObu.length]).toBe(0x32);

    const decrypted = await decryptMediaFrame(encrypted, keys, new Map(), av1Ctx);
    expect(decrypted).not.toBeNull();
    expect(decrypted!.plaintext).toEqual(av1Frame);

    // Multi-OBU with FrameHeader (type 3 -> 0x1a, extension flag=1 -> 0x1e) + TileGroup (type 4 -> 0x22)
    const fhPayload = new Uint8Array([0xaa, 0xbb, 0xcc]);
    const fhObu = new Uint8Array([0x1e, 0x2a, ...encodeLeb128(fhPayload.length), ...fhPayload]);
    const tgPayload = makePatternBytes(40, 17);
    const tgObu = new Uint8Array([0x22, ...encodeLeb128(tgPayload.length), ...tgPayload]);
    const multiAv1 = new Uint8Array(fhObu.length + tgObu.length);
    multiAv1.set(fhObu, 0);
    multiAv1.set(tgObu, fhObu.length);

    const encMulti = await encryptMediaFrame(multiAv1, 'delta', 1, mat, av1Ctx);
    const decMulti = await decryptMediaFrame(encMulti, keys, new Map(), av1Ctx);
    expect(decMulti).not.toBeNull();
    expect(decMulti!.plaintext).toEqual(multiAv1);
  });

  it('rejects AAD/header tampering, context mismatches, and forged high counters without shifting replay window', async () => {
    const mat = await makeKeyMaterial(0, 0x66);
    const keys = new Map([[0, mat]]);
    const windows = new Map<number, AntiReplayWindow>();

    const frame = makePatternBytes(40, 3);
    const enc0 = await encryptMediaFrame(frame, 'key', 10, mat, baseContext);
    const dec0 = await decryptMediaFrame(enc0, keys, windows, baseContext);
    expect(dec0).not.toBeNull();

    // Tamper 1 bit in VP8 unencrypted header -> fails AAD check
    const tamperedHeader = new Uint8Array(enc0);
    tamperedHeader[0] ^= 0x01;
    expect(await decryptMediaFrame(tamperedHeader, keys, windows, baseContext)).toBeNull();

    // Tamper 1 bit in Opus TOC byte
    const opusCtx: MediaCipherContext = { ...baseContext, mediaKind: 'audio', codec: 'opus' };
    const encOpus = await encryptMediaFrame(
      new Uint8Array([0xf8, 0x11, 0x22, 0x33]),
      'empty',
      0,
      mat,
      opusCtx,
    );
    const tamperedOpus = new Uint8Array(encOpus);
    tamperedOpus[0] ^= 0x01;
    expect(await decryptMediaFrame(tamperedOpus, keys, new Map(), opusCtx)).toBeNull();

    // Forged frame with counter = 999_999 and bad tag must NOT advance replay window!
    const forged = new Uint8Array(await encryptMediaFrame(frame, 'delta', 999_999, mat, baseContext));
    forged[forged.length - 12] ^= 0xff; // corrupt GCM tag
    expect(await decryptMediaFrame(forged, keys, windows, baseContext)).toBeNull();
    expect(windows.get(0)?.getHighestVerifiedCounter()).toBe(10);

    // Legitimate counter 11 and 13 still succeed after forged 999_999 attack
    const enc11 = await encryptMediaFrame(frame, 'delta', 11, mat, baseContext);
    const enc13 = await encryptMediaFrame(frame, 'delta', 13, mat, baseContext);
    expect((await decryptMediaFrame(enc13, keys, windows, baseContext))!.plaintext).toEqual(frame);
    expect((await decryptMediaFrame(enc11, keys, windows, baseContext))!.plaintext).toEqual(frame);
    expect(windows.get(0)?.getHighestVerifiedCounter()).toBe(13);

    // Context isolation: different direction, callId, roomCode, mediaKind, codec all fail
    expect(
      await decryptMediaFrame(enc13, keys, new Map(), {
        ...baseContext,
        direction: 'guest-to-host',
      }),
    ).toBeNull();
    expect(
      await decryptMediaFrame(enc13, keys, new Map(), { ...baseContext, callId: 'other-call' }),
    ).toBeNull();
    expect(
      await decryptMediaFrame(enc13, keys, new Map(), { ...baseContext, roomCode: 'AAAA-BBBB' }),
    ).toBeNull();
    expect(
      await decryptMediaFrame(enc13, keys, new Map(), { ...baseContext, mediaKind: 'audio' }),
    ).toBeNull();
    expect(
      await decryptMediaFrame(enc13, keys, new Map(), { ...baseContext, codec: 'vp9' }),
    ).toBeNull();
  });

  it('matches byte-by-byte RBSP reference across all byteOffset alignments, SWAR boundaries, and 100KB frames', () => {
    const refStuff = (input: Uint8Array, initialZeroCount = 0): Uint8Array => {
      const out: number[] = [];
      let zeros = Math.min(2, Math.max(0, initialZeroCount));
      for (let i = 0; i < input.length; i++) {
        const b = input[i];
        if (zeros === 2 && b <= 0x03) {
          out.push(0x03);
          zeros = 0;
        }
        out.push(b);
        zeros = b === 0x00 ? Math.min(2, zeros + 1) : 0;
      }
      return new Uint8Array(out);
    };

    const refUnstuff = (stuffed: Uint8Array, initialZeroCount = 0): Uint8Array | null => {
      const out: number[] = [];
      let zeros = Math.min(2, Math.max(0, initialZeroCount));
      for (let i = 0; i < stuffed.length; i++) {
        const b = stuffed[i];
        if (zeros === 2) {
          if (b === 0x03) {
            if (i + 1 >= stuffed.length || stuffed[i + 1] > 0x03) {
              return null;
            }
            zeros = 0;
            continue;
          }
          if (b <= 0x02) {
            return null;
          }
        }
        out.push(b);
        zeros = b === 0x00 ? Math.min(2, zeros + 1) : 0;
      }
      return new Uint8Array(out);
    };

    // Test every byteOffset % 4 alignment (0..3) and lengths 0..40 (covering unaligned prefix, 16B & 4B SWAR, tail)
    const boundaryPositions = [0, 1, 2, 3, 14, 15, 16, 17, 30, 31, 32];
    for (let align = 0; align < 4; align++) {
      for (const len of [0, 1, 2, 3, 4, 7, 15, 16, 17, 19, 31, 32, 33, 39, 40]) {
        const backing = new Uint8Array(align + len + 8);
        const view = backing.subarray(align, align + len);
        for (let i = 0; i < len; i++) {
          view[i] = ((i * 73 + align * 19 + len) % 5 === 0) ? 0x00 : ((i * 29 + 4) & 0xff);
        }
        for (const pos of boundaryPositions) {
          if (pos + 2 < len) {
            view[pos] = 0x00;
            view[pos + 1] = 0x00;
            view[pos + 2] = (pos + align) & 0x03;
          }
        }
        for (const initZeros of [0, 1, 2]) {
          const expectedStuffed = refStuff(view, initZeros);
          const actualStuffed = rbspStuff(view, initZeros);
          expect(actualStuffed).toEqual(expectedStuffed);
          expect(containsStartCode(actualStuffed)).toBe(false);

          // Test unstuff at same alignment via subarray view
          const stuffedBacking = new Uint8Array(align + actualStuffed.length + 4);
          stuffedBacking.set(actualStuffed, align);
          const stuffedView = stuffedBacking.subarray(align, align + actualStuffed.length);
          expect(rbspUnstuff(stuffedView, initZeros)).toEqual(view);
          expect(rbspUnstuff(stuffedView, initZeros)).toEqual(refUnstuff(stuffedView, initZeros));
        }
      }
    }

    // Adversarial all-zeros + dense-zeros + 100KB random-like payloads
    const allZeros = new Uint8Array(128);
    for (const initZeros of [0, 1, 2]) {
      const stuffedZeros = rbspStuff(allZeros, initZeros);
      expect(stuffedZeros).toEqual(refStuff(allZeros, initZeros));
      expect(rbspUnstuff(stuffedZeros, initZeros)).toEqual(allZeros);
    }

    const large = makePatternBytes(100_000, 17);
    large[0] = 0x00;
    large[1] = 0x00;
    large[2] = 0x01;
    large[16_383] = 0x00;
    large[16_384] = 0x00;
    large[16_385] = 0x02;
    large[99_997] = 0x00;
    large[99_998] = 0x00;
    large[99_999] = 0x03;
    const stuffedLarge = rbspStuff(large, 0);
    expect(stuffedLarge).toEqual(refStuff(large, 0));
    expect(rbspUnstuff(stuffedLarge, 0)).toEqual(large);

    // Fail-closed rejection across alignments & SWAR boundaries
    for (const align of [0, 1, 2, 3]) {
      for (const badPos of [0, 1, 3, 14, 15, 16, 17, 30, 31, 32]) {
        const len = badPos + 6;
        const backing = new Uint8Array(align + len);
        const view = backing.subarray(align, align + len).fill(0x55);

        // Unescaped 0x000001
        view[badPos] = 0x00;
        view[badPos + 1] = 0x00;
        view[badPos + 2] = 0x01;
        expect(rbspUnstuff(view, 0)).toBeNull();

        // Invalid 0x000003 followed by 0x04
        view[badPos + 2] = 0x03;
        view[badPos + 3] = 0x04;
        expect(rbspUnstuff(view, 0)).toBeNull();

        // Trailing 0x000003 at end of buffer
        const trailing = view.subarray(0, badPos + 3);
        trailing[badPos + 2] = 0x03;
        expect(rbspUnstuff(trailing, 0)).toBeNull();
      }
    }
  });
});
