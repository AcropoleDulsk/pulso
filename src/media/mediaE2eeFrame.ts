export const MEDIA_E2EE_VERSION = 1 as const;
export const MEDIA_E2EE_GCM_TAG_BYTES = 16 as const;
export const MEDIA_E2EE_SALT_BYTES = 12 as const;
export const MEDIA_E2EE_TRAILER_BYTES = 8 as const;
export const MEDIA_E2EE_REPLAY_WINDOW_SIZE = 128 as const;
export const MAX_MEDIA_FRAME_COUNTER = 0xffff_ffff_ffff; // 2^48 - 1

const FLAG_H264_RBSP_STUFFED = 0x01;
const FLAG_AV1_ORIG_SIZE_EMBEDDED = 0x02;
const FLAG_VP8_KEY_HEADER = 0x04;
const FLAG_ZERO_UNENCRYPTED_HEADER = 0x08;

const textEncoder = new TextEncoder();
const AAD_DOMAIN_BYTES = encodeUtf8('pulso-media-e2ee-v1|');

export type MediaKind = 'audio' | 'video';
export type MediaDirection = 'host-to-guest' | 'guest-to-host';
export type MediaCodec = 'vp8' | 'vp9' | 'h264' | 'av1' | 'opus' | 'unknown';
export type MediaFrameType = 'key' | 'delta' | 'empty';

export interface MediaCipherContext {
  roomCode: string;
  callId: string;
  direction: MediaDirection;
  mediaKind: MediaKind;
  codec: MediaCodec;
}

export interface MediaKeyMaterial {
  keyGeneration: number;
  key: CryptoKey;
  salt: Uint8Array;
}

export interface DecryptedMediaFrameResult {
  plaintext: Uint8Array<ArrayBuffer>;
  keyGeneration: number;
  counter: number;
}

function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  const raw = textEncoder.encode(value);
  return new Uint8Array(raw);
}

function uint16be(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, false);
  return out;
}

function encodeLengthPrefixedUtf8(value: string): Uint8Array<ArrayBuffer> {
  const bytes = encodeUtf8(value);
  return concatBytes(uint16be(bytes.length), bytes);
}

function writeUint48Be(target: Uint8Array, offset: number, value: number): void {
  const high16 = Math.floor(value / 0x1_0000_0000);
  const low32 = value >>> 0;
  target[offset] = (high16 >>> 8) & 0xff;
  target[offset + 1] = high16 & 0xff;
  target[offset + 2] = (low32 >>> 24) & 0xff;
  target[offset + 3] = (low32 >>> 16) & 0xff;
  target[offset + 4] = (low32 >>> 8) & 0xff;
  target[offset + 5] = low32 & 0xff;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.length;
  }
  return combined;
}

export function normalizeMediaCodec(mimeType?: string, mediaKind?: MediaKind): MediaCodec {
  if (!mimeType) {
    return mediaKind === 'audio' ? 'opus' : 'unknown';
  }
  const normalized = mimeType.toLowerCase();
  if (normalized.includes('vp8')) return 'vp8';
  if (normalized.includes('vp9')) return 'vp9';
  if (normalized.includes('h264') || normalized.includes('avc')) return 'h264';
  if (normalized.includes('av1')) return 'av1';
  if (normalized.includes('opus')) return 'opus';
  return 'unknown';
}

export function computeMediaFrameIv(
  salt: Uint8Array,
  counter: number,
): Uint8Array<ArrayBuffer> {
  if (salt.byteLength !== MEDIA_E2EE_SALT_BYTES) {
    throw new Error(`Invalid mediaSalt length: expected ${MEDIA_E2EE_SALT_BYTES}`);
  }
  if (!Number.isInteger(counter) || counter < 0 || counter > MAX_MEDIA_FRAME_COUNTER) {
    throw new Error('Invalid media frame counter');
  }

  const iv = new Uint8Array(MEDIA_E2EE_SALT_BYTES);
  const ctrBytes = new Uint8Array(6);
  writeUint48Be(ctrBytes, 0, counter);

  for (let i = 0; i < 6; i++) {
    iv[i] = salt[i];
    iv[6 + i] = salt[6 + i] ^ ctrBytes[i];
  }
  return iv;
}

/**
 * Sliding anti-replay window for UDP-delivered media frames.
 * Only advances via `markAccepted` AFTER AES-GCM authentication succeeds.
 */
export class AntiReplayWindow {
  private readonly windowSize: number;
  private readonly windowMask: bigint;
  private highestVerifiedCounter: number | null = null;
  private bitmap = 0n;

  constructor(windowSize = MEDIA_E2EE_REPLAY_WINDOW_SIZE) {
    if (!Number.isInteger(windowSize) || windowSize < 1 || windowSize > 1024) {
      throw new Error('Invalid anti-replay window size');
    }
    this.windowSize = windowSize;
    this.windowMask = (1n << BigInt(windowSize)) - 1n;
  }

  canAccept(counter: number): boolean {
    if (!Number.isInteger(counter) || counter < 0 || counter > MAX_MEDIA_FRAME_COUNTER) {
      return false;
    }
    if (this.highestVerifiedCounter === null) {
      return true;
    }
    if (counter > this.highestVerifiedCounter) {
      return true;
    }
    const delta = this.highestVerifiedCounter - counter;
    if (delta >= this.windowSize) {
      return false;
    }
    return ((this.bitmap >> BigInt(delta)) & 1n) === 0n;
  }

  markAccepted(counter: number): void {
    if (!Number.isInteger(counter) || counter < 0 || counter > MAX_MEDIA_FRAME_COUNTER) {
      return;
    }
    if (this.highestVerifiedCounter === null) {
      this.highestVerifiedCounter = counter;
      this.bitmap = 1n;
      return;
    }
    if (counter > this.highestVerifiedCounter) {
      const shift = counter - this.highestVerifiedCounter;
      if (shift >= this.windowSize) {
        this.bitmap = 1n;
      } else {
        this.bitmap = ((this.bitmap << BigInt(shift)) | 1n) & this.windowMask;
      }
      this.highestVerifiedCounter = counter;
      return;
    }
    const delta = this.highestVerifiedCounter - counter;
    if (delta < this.windowSize) {
      this.bitmap |= 1n << BigInt(delta);
    }
  }

  reset(): void {
    this.highestVerifiedCounter = null;
    this.bitmap = 0n;
  }

  getHighestVerifiedCounter(): number | null {
    return this.highestVerifiedCounter;
  }
}

function buildTrailer(
  flags: number,
  keyGeneration: number,
  counter: number,
): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(keyGeneration) || keyGeneration < 0 || keyGeneration > 255) {
    throw new Error('Invalid keyGeneration');
  }
  if (!Number.isInteger(counter) || counter < 0 || counter > MAX_MEDIA_FRAME_COUNTER) {
    throw new Error('Invalid counter');
  }
  const trailer = new Uint8Array(MEDIA_E2EE_TRAILER_BYTES);
  trailer[0] = ((MEDIA_E2EE_VERSION & 0x0f) << 4) | (flags & 0x0f);
  trailer[1] = keyGeneration & 0xff;
  writeUint48Be(trailer, 2, counter);
  return trailer;
}

function parseTrailer(trailer: Uint8Array): {
  flags: number;
  keyGeneration: number;
  counter: number;
} | null {
  if (trailer.byteLength !== MEDIA_E2EE_TRAILER_BYTES) {
    return null;
  }
  const version = (trailer[0] >>> 4) & 0x0f;
  if (version !== MEDIA_E2EE_VERSION) {
    return null;
  }
  const flags = trailer[0] & 0x0f;
  const keyGeneration = trailer[1];
  const high16 = (trailer[2] << 8) | trailer[3];
  const low32 =
    ((trailer[4] << 24) | (trailer[5] << 16) | (trailer[6] << 8) | trailer[7]) >>> 0;
  const counter = high16 * 0x1_0000_0000 + low32;
  if (!Number.isSafeInteger(counter) || counter > MAX_MEDIA_FRAME_COUNTER) {
    return null;
  }
  return { flags, keyGeneration, counter };
}

function buildMediaFrameAad(
  context: MediaCipherContext,
  trailer: Uint8Array,
  unencryptedHeader: Uint8Array,
): Uint8Array<ArrayBuffer> {
  return concatBytes(
    AAD_DOMAIN_BYTES,
    encodeLengthPrefixedUtf8(context.roomCode),
    encodeLengthPrefixedUtf8(context.callId),
    encodeLengthPrefixedUtf8(context.direction),
    encodeLengthPrefixedUtf8(context.mediaKind),
    encodeLengthPrefixedUtf8(context.codec),
    trailer,
    unencryptedHeader,
  );
}

function countTrailingZeros(bytes: Uint8Array): number {
  let zeros = 0;
  for (let i = bytes.length - 1; i >= 0 && zeros < 2; i--) {
    if (bytes[i] === 0x00) {
      zeros++;
    } else {
      break;
    }
  }
  return zeros;
}

/**
 * Deterministic H.264 Annex B RBSP emulation-prevention stuffing (`0x03` before `00/01/02/03` after two zeros).
 * Prevents accidental `0x000001` / `0x00000001` start-code collisions in ciphertext/tag/trailer.
 */
export function rbspStuff(input: Uint8Array, initialZeroCount = 0): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  let zeros = Math.min(2, Math.max(0, initialZeroCount));
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    if (zeros === 2 && b <= 0x03) {
      out.push(0x03);
      zeros = 0;
    }
    out.push(b);
    if (b === 0x00) {
      zeros = Math.min(2, zeros + 1);
    } else {
      zeros = 0;
    }
  }
  return new Uint8Array(out);
}

/**
 * Inverse of `rbspStuff`. Rejects any unescaped `0x000000`/`0x000001`/`0x000002` or invalid `0x03` insertion.
 */
export function rbspUnstuff(
  stuffed: Uint8Array,
  initialZeroCount = 0,
): Uint8Array<ArrayBuffer> | null {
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
    if (b === 0x00) {
      zeros = Math.min(2, zeros + 1);
    } else {
      zeros = 0;
    }
  }
  return new Uint8Array(out);
}

function findH264SplitOffset(data: Uint8Array): number {
  let lastPayloadOffset = 0;
  let i = 0;
  while (i <= data.length - 3) {
    let startCodeLen = 0;
    if (data[i] === 0x00 && data[i + 1] === 0x00) {
      if (data[i + 2] === 0x01) {
        startCodeLen = 3;
      } else if (i + 3 < data.length && data[i + 2] === 0x00 && data[i + 3] === 0x01) {
        startCodeLen = 4;
      }
    }
    if (startCodeLen === 0) {
      i++;
      continue;
    }

    const nalHeaderOffset = i + startCodeLen;
    if (nalHeaderOffset >= data.length) {
      break;
    }
    const nalType = data[nalHeaderOffset] & 0x1f;
    const payloadOffset = nalHeaderOffset + 1;
    lastPayloadOffset = payloadOffset;
    // VCL NALUs (types 1..5): keep leading non-VCL NALUs + this VCL NALU's start code & 1-byte header
    if (nalType >= 1 && nalType <= 5) {
      return payloadOffset;
    }
    i = payloadOffset;
  }
  return lastPayloadOffset;
}

interface ParsedAv1Obu {
  start: number;
  headerEnd: number;
  hasSizeField: boolean;
  sizeStart: number;
  payloadStart: number;
  payloadEnd: number;
  obuType: number;
}

function encodeLeb128(value: number): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) {
      byte |= 0x80;
    }
    out.push(byte);
  } while (v > 0);
  return new Uint8Array(out);
}

function decodeLeb128(
  data: Uint8Array,
  offset: number,
): { value: number; bytesRead: number } | null {
  let value = 0;
  let bytesRead = 0;
  for (let i = 0; i < 8; i++) {
    if (offset + i >= data.length) {
      return null;
    }
    const byte = data[offset + i];
    value += (byte & 0x7f) * Math.pow(2, 7 * i);
    bytesRead++;
    if ((byte & 0x80) === 0) {
      if (!Number.isSafeInteger(value)) return null;
      return { value, bytesRead };
    }
  }
  return null;
}

const AV1_STRUCTURAL_OBU_TYPES = new Set([
  1, // OBU_SEQUENCE_HEADER
  2, // OBU_TEMPORAL_DELIMITER
  5, // OBU_METADATA
  15, // OBU_PADDING
]);

function parseAv1Obus(data: Uint8Array): ParsedAv1Obu[] | null {
  const obus: ParsedAv1Obu[] = [];
  let pos = 0;
  while (pos < data.length) {
    const b0 = data[pos];
    const obuType = (b0 >> 3) & 0x0f;
    const hasExtension = (b0 & 0x04) !== 0;
    const hasSizeField = (b0 & 0x02) !== 0;
    const headerLen = 1 + (hasExtension ? 1 : 0);
    const headerEnd = pos + headerLen;
    if (headerEnd > data.length) {
      return null;
    }

    if (hasSizeField) {
      const leb = decodeLeb128(data, headerEnd);
      if (!leb) {
        return null;
      }
      const payloadStart = headerEnd + leb.bytesRead;
      const payloadEnd = payloadStart + leb.value;
      if (payloadEnd > data.length) {
        return null;
      }
      obus.push({
        start: pos,
        headerEnd,
        hasSizeField: true,
        sizeStart: headerEnd,
        payloadStart,
        payloadEnd,
        obuType,
      });
      pos = payloadEnd;
    } else {
      obus.push({
        start: pos,
        headerEnd,
        hasSizeField: false,
        sizeStart: headerEnd,
        payloadStart: headerEnd,
        payloadEnd: data.length,
        obuType,
      });
      pos = data.length;
    }
  }
  return obus.length > 0 ? obus : null;
}

function selectAv1TargetObu(obus: ParsedAv1Obu[]): ParsedAv1Obu {
  for (const obu of obus) {
    if (!AV1_STRUCTURAL_OBU_TYPES.has(obu.obuType)) {
      return obu;
    }
  }
  return obus[obus.length - 1];
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function prepareEncryptionParts(
  frame: Uint8Array,
  frameType: MediaFrameType,
  context: MediaCipherContext,
): {
  unencryptedHeader: Uint8Array;
  plaintextToEncrypt: Uint8Array;
  flags: number;
  shouldFreePlaintext: boolean;
} {
  switch (context.codec) {
    case 'vp8': {
      const desiredHeaderLen = frameType === 'key' ? 10 : 3;
      if (frame.byteLength < desiredHeaderLen) {
        return {
          unencryptedHeader: frame.subarray(0, 0),
          plaintextToEncrypt: frame,
          flags: FLAG_ZERO_UNENCRYPTED_HEADER,
          shouldFreePlaintext: false,
        };
      }
      return {
        unencryptedHeader: frame.subarray(0, desiredHeaderLen),
        plaintextToEncrypt: frame.subarray(desiredHeaderLen),
        flags: frameType === 'key' ? FLAG_VP8_KEY_HEADER : 0,
        shouldFreePlaintext: false,
      };
    }

    case 'vp9':
      return {
        unencryptedHeader: frame.subarray(0, 0),
        plaintextToEncrypt: frame,
        flags: FLAG_ZERO_UNENCRYPTED_HEADER,
        shouldFreePlaintext: false,
      };

    case 'opus': {
      if (frame.byteLength === 0) {
        return {
          unencryptedHeader: frame.subarray(0, 0),
          plaintextToEncrypt: frame,
          flags: FLAG_ZERO_UNENCRYPTED_HEADER,
          shouldFreePlaintext: false,
        };
      }
      return {
        unencryptedHeader: frame.subarray(0, 1),
        plaintextToEncrypt: frame.subarray(1),
        flags: 0,
        shouldFreePlaintext: false,
      };
    }

    case 'h264': {
      const splitOffset = findH264SplitOffset(frame);
      return {
        unencryptedHeader: frame.subarray(0, splitOffset),
        plaintextToEncrypt: frame.subarray(splitOffset),
        flags: FLAG_H264_RBSP_STUFFED,
        shouldFreePlaintext: false,
      };
    }

    case 'av1': {
      const obus = parseAv1Obus(frame);
      if (!obus) {
        return {
          unencryptedHeader: frame.subarray(0, 0),
          plaintextToEncrypt: frame,
          flags: FLAG_ZERO_UNENCRYPTED_HEADER,
          shouldFreePlaintext: false,
        };
      }
      const targetObu = selectAv1TargetObu(obus);
      const plainSuffix = frame.subarray(targetObu.payloadStart);
      if (!targetObu.hasSizeField) {
        return {
          unencryptedHeader: frame.subarray(0, targetObu.payloadStart),
          plaintextToEncrypt: plainSuffix,
          flags: 0,
          shouldFreePlaintext: false,
        };
      }

      const origLeb = frame.subarray(targetObu.sizeStart, targetObu.payloadStart);
      const minimalSuffixLeb = encodeLeb128(plainSuffix.length);
      const needsEmbeddedOrigSize =
        targetObu.payloadEnd < frame.byteLength || !bytesEqual(origLeb, minimalSuffixLeb);

      if (!needsEmbeddedOrigSize) {
        const newSize = plainSuffix.length + MEDIA_E2EE_GCM_TAG_BYTES + MEDIA_E2EE_TRAILER_BYTES;
        const newLeb = encodeLeb128(newSize);
        return {
          unencryptedHeader: concatBytes(frame.subarray(0, targetObu.headerEnd), newLeb),
          plaintextToEncrypt: plainSuffix,
          flags: 0,
          shouldFreePlaintext: false,
        };
      }

      const embeddedPlaintext = new Uint8Array(1 + origLeb.length + plainSuffix.length);
      embeddedPlaintext[0] = origLeb.length;
      embeddedPlaintext.set(origLeb, 1);
      embeddedPlaintext.set(plainSuffix, 1 + origLeb.length);

      const newSize =
        embeddedPlaintext.length + MEDIA_E2EE_GCM_TAG_BYTES + MEDIA_E2EE_TRAILER_BYTES;
      const newLeb = encodeLeb128(newSize);
      return {
        unencryptedHeader: concatBytes(frame.subarray(0, targetObu.headerEnd), newLeb),
        plaintextToEncrypt: embeddedPlaintext,
        flags: FLAG_AV1_ORIG_SIZE_EMBEDDED,
        shouldFreePlaintext: true,
      };
    }

    default:
      return {
        unencryptedHeader: frame.subarray(0, 0),
        plaintextToEncrypt: frame,
        flags: FLAG_ZERO_UNENCRYPTED_HEADER,
        shouldFreePlaintext: false,
      };
  }
}

export async function encryptMediaFrame(
  frame: Uint8Array,
  frameType: MediaFrameType,
  counter: number,
  keyMaterial: MediaKeyMaterial,
  context: MediaCipherContext,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<Uint8Array<ArrayBuffer>> {
  if (frame.byteLength === 0) {
    return new Uint8Array(0);
  }

  const prepared = prepareEncryptionParts(frame, frameType, context);
  const trailer = buildTrailer(prepared.flags, keyMaterial.keyGeneration, counter);
  const iv = computeMediaFrameIv(keyMaterial.salt, counter);
  const aad = buildMediaFrameAad(context, trailer, prepared.unencryptedHeader);

  let plaintextCopy: Uint8Array<ArrayBuffer> | null = null;
  try {
    plaintextCopy = new Uint8Array(prepared.plaintextToEncrypt);
    const cipherBuf = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: MEDIA_E2EE_GCM_TAG_BYTES * 8,
      },
      keyMaterial.key,
      plaintextCopy,
    );
    const cipherAndTag = new Uint8Array(cipherBuf);

    if (context.codec === 'h264') {
      const bodyWithTrailer = concatBytes(cipherAndTag, trailer);
      const stuffedBody = rbspStuff(bodyWithTrailer, countTrailingZeros(prepared.unencryptedHeader));
      return concatBytes(prepared.unencryptedHeader, stuffedBody);
    }

    return concatBytes(prepared.unencryptedHeader, cipherAndTag, trailer);
  } finally {
    plaintextCopy?.fill(0);
    if (prepared.shouldFreePlaintext) {
      prepared.plaintextToEncrypt.fill(0);
    }
  }
}

function parseDecryptionParts(
  frame: Uint8Array,
  context: MediaCipherContext,
): {
  unencryptedHeader: Uint8Array;
  cipherAndTag: Uint8Array;
  trailer: Uint8Array;
  flags: number;
  keyGeneration: number;
  counter: number;
  av1TargetObu?: ParsedAv1Obu;
} | null {
  if (context.codec === 'h264') {
    const splitOffset = findH264SplitOffset(frame);
    const unencryptedHeader = frame.subarray(0, splitOffset);
    const stuffedBody = frame.subarray(splitOffset);
    const unstuffed = rbspUnstuff(stuffedBody, countTrailingZeros(unencryptedHeader));
    if (!unstuffed || unstuffed.byteLength < MEDIA_E2EE_GCM_TAG_BYTES + MEDIA_E2EE_TRAILER_BYTES) {
      return null;
    }
    const trailerStart = unstuffed.byteLength - MEDIA_E2EE_TRAILER_BYTES;
    const trailer = unstuffed.subarray(trailerStart);
    const parsedTrailer = parseTrailer(trailer);
    if (!parsedTrailer || (parsedTrailer.flags & FLAG_H264_RBSP_STUFFED) === 0) {
      return null;
    }
    return {
      unencryptedHeader,
      cipherAndTag: unstuffed.subarray(0, trailerStart),
      trailer,
      ...parsedTrailer,
    };
  }

  if (frame.byteLength < MEDIA_E2EE_GCM_TAG_BYTES + MEDIA_E2EE_TRAILER_BYTES) {
    return null;
  }

  const trailerStart = frame.byteLength - MEDIA_E2EE_TRAILER_BYTES;
  const trailer = frame.subarray(trailerStart);
  const parsedTrailer = parseTrailer(trailer);
  if (!parsedTrailer) {
    return null;
  }

  let unencryptedHeaderLen = 0;
  let av1TargetObu: ParsedAv1Obu | undefined;

  switch (context.codec) {
    case 'vp8': {
      if ((parsedTrailer.flags & FLAG_ZERO_UNENCRYPTED_HEADER) !== 0) {
        unencryptedHeaderLen = 0;
      } else if ((parsedTrailer.flags & FLAG_VP8_KEY_HEADER) !== 0) {
        unencryptedHeaderLen = 10;
      } else {
        unencryptedHeaderLen = 3;
      }
      break;
    }
    case 'opus': {
      unencryptedHeaderLen = (parsedTrailer.flags & FLAG_ZERO_UNENCRYPTED_HEADER) !== 0 ? 0 : 1;
      break;
    }
    case 'av1': {
      if ((parsedTrailer.flags & FLAG_ZERO_UNENCRYPTED_HEADER) !== 0) {
        unencryptedHeaderLen = 0;
      } else {
        const obus = parseAv1Obus(frame);
        if (!obus) {
          return null;
        }
        av1TargetObu = selectAv1TargetObu(obus);
        unencryptedHeaderLen = av1TargetObu.payloadStart;
      }
      break;
    }
    case 'vp9':
    default:
      unencryptedHeaderLen = 0;
      break;
  }

  if (unencryptedHeaderLen > trailerStart) {
    return null;
  }

  return {
    unencryptedHeader: frame.subarray(0, unencryptedHeaderLen),
    cipherAndTag: frame.subarray(unencryptedHeaderLen, trailerStart),
    trailer,
    ...parsedTrailer,
    av1TargetObu,
  };
}

export async function decryptMediaFrame(
  frame: Uint8Array,
  keysByGeneration: ReadonlyMap<number, MediaKeyMaterial>,
  replayWindowsByGeneration: Map<number, AntiReplayWindow>,
  context: MediaCipherContext,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<DecryptedMediaFrameResult | null> {
  if (frame.byteLength === 0) {
    return { plaintext: new Uint8Array(0), keyGeneration: 0, counter: 0 };
  }

  const parsed = parseDecryptionParts(frame, context);
  if (!parsed) {
    return null;
  }

  const keyMaterial = keysByGeneration.get(parsed.keyGeneration);
  if (!keyMaterial) {
    return null;
  }

  let window = replayWindowsByGeneration.get(parsed.keyGeneration);
  if (!window) {
    window = new AntiReplayWindow(MEDIA_E2EE_REPLAY_WINDOW_SIZE);
    replayWindowsByGeneration.set(parsed.keyGeneration, window);
  }

  if (!window.canAccept(parsed.counter)) {
    return null;
  }

  const iv = computeMediaFrameIv(keyMaterial.salt, parsed.counter);
  const aad = buildMediaFrameAad(context, parsed.trailer, parsed.unencryptedHeader);

  let decryptedBytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    const cipherCopy = new Uint8Array(parsed.cipherAndTag);
    const plainBuf = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: MEDIA_E2EE_GCM_TAG_BYTES * 8,
      },
      keyMaterial.key,
      cipherCopy,
    );
    decryptedBytes = new Uint8Array(plainBuf);
  } catch {
    return null;
  }

  // Advance anti-replay window ONLY after GCM authentication succeeds
  window.markAccepted(parsed.counter);

  if (context.codec === 'av1' && parsed.av1TargetObu?.hasSizeField) {
    const targetObu = parsed.av1TargetObu;
    const prefix = frame.subarray(0, targetObu.headerEnd);
    if ((parsed.flags & FLAG_AV1_ORIG_SIZE_EMBEDDED) !== 0) {
      if (decryptedBytes.byteLength < 1) {
        decryptedBytes.fill(0);
        return null;
      }
      const origLebLen = decryptedBytes[0];
      if (origLebLen === 0 || origLebLen > 8 || 1 + origLebLen > decryptedBytes.byteLength) {
        decryptedBytes.fill(0);
        return null;
      }
      const origLeb = decryptedBytes.subarray(1, 1 + origLebLen);
      const plainSuffix = decryptedBytes.subarray(1 + origLebLen);
      const restored = concatBytes(prefix, origLeb, plainSuffix);
      decryptedBytes.fill(0);
      return {
        plaintext: restored,
        keyGeneration: parsed.keyGeneration,
        counter: parsed.counter,
      };
    }
    const origLeb = encodeLeb128(decryptedBytes.length);
    const restored = concatBytes(prefix, origLeb, decryptedBytes);
    decryptedBytes.fill(0);
    return {
      plaintext: restored,
      keyGeneration: parsed.keyGeneration,
      counter: parsed.counter,
    };
  }

  const restored = concatBytes(parsed.unencryptedHeader, decryptedBytes);
  decryptedBytes.fill(0);
  return {
    plaintext: restored,
    keyGeneration: parsed.keyGeneration,
    counter: parsed.counter,
  };
}
