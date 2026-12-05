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
const H264_UNENCRYPTED_SLICE_HEADER_BYTES = 2 as const;
const MAX_CACHED_AAD_PREFIXES = 64;

const textEncoder = new TextEncoder();
const AAD_DOMAIN_BYTES = encodeUtf8('pulso-media-e2ee-v1|');
const aadPrefixCache = new Map<string, Uint8Array<ArrayBuffer>>();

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

function asArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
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
  const high16 = Math.floor(counter / 0x1_0000_0000);
  const low32 = counter >>> 0;
  for (let i = 0; i < 6; i++) {
    iv[i] = salt[i];
  }
  iv[6] = salt[6] ^ ((high16 >>> 8) & 0xff);
  iv[7] = salt[7] ^ (high16 & 0xff);
  iv[8] = salt[8] ^ ((low32 >>> 24) & 0xff);
  iv[9] = salt[9] ^ ((low32 >>> 16) & 0xff);
  iv[10] = salt[10] ^ ((low32 >>> 8) & 0xff);
  iv[11] = salt[11] ^ (low32 & 0xff);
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

function getAadPrefix(context: MediaCipherContext): Uint8Array<ArrayBuffer> {
  const cacheKey = `${context.roomCode}\0${context.callId}\0${context.direction}\0${context.mediaKind}\0${context.codec}`;
  const cached = aadPrefixCache.get(cacheKey);
  if (cached) return cached;

  const prefix = concatBytes(
    AAD_DOMAIN_BYTES,
    encodeLengthPrefixedUtf8(context.roomCode),
    encodeLengthPrefixedUtf8(context.callId),
    encodeLengthPrefixedUtf8(context.direction),
    encodeLengthPrefixedUtf8(context.mediaKind),
    encodeLengthPrefixedUtf8(context.codec),
  );
  if (aadPrefixCache.size >= MAX_CACHED_AAD_PREFIXES) {
    aadPrefixCache.clear();
  }
  aadPrefixCache.set(cacheKey, prefix);
  return prefix;
}

function buildMediaFrameAad(
  context: MediaCipherContext,
  trailer: Uint8Array,
  aadHeader: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const prefix = getAadPrefix(context);
  const aad = new Uint8Array(prefix.length + trailer.length + aadHeader.length);
  aad.set(prefix, 0);
  aad.set(trailer, prefix.length);
  aad.set(aadHeader, prefix.length + trailer.length);
  return aad;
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

const SWAR_ONE_BYTES = 0x01010101;
const SWAR_HIGH_BITS = 0x80808080 | 0;

function clampRbspZeros(initialZeroCount: number): number {
  return initialZeroCount > 2 ? 2 : initialZeroCount < 0 ? 0 : initialZeroCount;
}

function scanRbspStuffOffsets(
  input: Uint8Array,
  initialZeroCount: number,
): { offsets: number[]; endZeros: number } {
  const len = input.length;
  const offsets: number[] = [];
  let zeros = clampRbspZeros(initialZeroCount);
  let i = 0;

  const alignOffset = (4 - (input.byteOffset & 3)) & 3;
  const wordStart = alignOffset < len ? alignOffset : len;
  while (i < wordStart) {
    const b = input[i++];
    if (zeros === 2 && b <= 0x03) {
      offsets.push(i - 1);
      zeros = 0;
    }
    zeros = b === 0x00 ? (zeros < 2 ? zeros + 1 : 2) : 0;
  }

  const wordCount = (len - i) >>> 2;
  if (wordCount > 0) {
    const words = new Int32Array(input.buffer, input.byteOffset + i, wordCount);
    let w = 0;
    const limit4 = wordCount - 3;
    while (w < limit4) {
      const v0 = words[w];
      const v1 = words[w + 1];
      const v2 = words[w + 2];
      const v3 = words[w + 3];
      if (
        zeros < 2 &&
        ((((v0 - SWAR_ONE_BYTES) & ~v0) |
          ((v1 - SWAR_ONE_BYTES) & ~v1) |
          ((v2 - SWAR_ONE_BYTES) & ~v2) |
          ((v3 - SWAR_ONE_BYTES) & ~v3)) &
          SWAR_HIGH_BITS) === 0
      ) {
        zeros = 0;
        w += 4;
        continue;
      }
      const base = i + (w << 2);
      for (let j = 0; j < 16; j++) {
        const idx = base + j;
        const b = input[idx];
        if (zeros === 2 && b <= 0x03) {
          offsets.push(idx);
          zeros = 0;
        }
        zeros = b === 0x00 ? (zeros < 2 ? zeros + 1 : 2) : 0;
      }
      w += 4;
    }
    while (w < wordCount) {
      const v = words[w];
      if (zeros < 2 && ((v - SWAR_ONE_BYTES) & ~v & SWAR_HIGH_BITS) === 0) {
        zeros = 0;
        w++;
        continue;
      }
      const base = i + (w << 2);
      for (let j = 0; j < 4; j++) {
        const idx = base + j;
        const b = input[idx];
        if (zeros === 2 && b <= 0x03) {
          offsets.push(idx);
          zeros = 0;
        }
        zeros = b === 0x00 ? (zeros < 2 ? zeros + 1 : 2) : 0;
      }
      w++;
    }
    i += wordCount << 2;
  }

  while (i < len) {
    const b = input[i];
    if (zeros === 2 && b <= 0x03) {
      offsets.push(i);
      zeros = 0;
    }
    zeros = b === 0x00 ? (zeros < 2 ? zeros + 1 : 2) : 0;
    i++;
  }

  return { offsets, endZeros: zeros };
}

function writeRbspStuffedFromOffsets(
  input: Uint8Array,
  offsets: readonly number[],
  target: Uint8Array,
  targetOffset: number,
): number {
  if (offsets.length === 0) {
    target.set(input, targetOffset);
    return targetOffset + input.length;
  }

  let srcPos = 0;
  let dstPos = targetOffset;
  for (let k = 0; k < offsets.length; k++) {
    const insertAt = offsets[k];
    if (insertAt > srcPos) {
      target.set(input.subarray(srcPos, insertAt), dstPos);
      dstPos += insertAt - srcPos;
    }
    target[dstPos++] = 0x03;
    srcPos = insertAt;
  }
  if (srcPos < input.length) {
    target.set(input.subarray(srcPos), dstPos);
    dstPos += input.length - srcPos;
  }
  return dstPos;
}

function buildStuffedH264Frame(
  header: Uint8Array,
  cipherAndTag: Uint8Array,
  trailer: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const initZeros = countTrailingZeros(header);
  const cipherScan = scanRbspStuffOffsets(cipherAndTag, initZeros);
  const trailerScan = scanRbspStuffOffsets(trailer, cipherScan.endZeros);
  const out = new Uint8Array(
    header.length +
      cipherAndTag.length +
      trailer.length +
      cipherScan.offsets.length +
      trailerScan.offsets.length,
  );
  out.set(header, 0);
  const nextOffset = writeRbspStuffedFromOffsets(
    cipherAndTag,
    cipherScan.offsets,
    out,
    header.length,
  );
  writeRbspStuffedFromOffsets(trailer, trailerScan.offsets, out, nextOffset);
  return out;
}

/**
 * Deterministic H.264 Annex B RBSP emulation-prevention stuffing (`0x03` before `00/01/02/03` after two zeros).
 * Prevents accidental `0x000001` / `0x00000001` start-code collisions in ciphertext/tag/trailer.
 */
export function rbspStuff(input: Uint8Array, initialZeroCount = 0): Uint8Array<ArrayBuffer> {
  const { offsets } = scanRbspStuffOffsets(input, initialZeroCount);
  if (offsets.length === 0) {
    return new Uint8Array(input);
  }
  const out = new Uint8Array(input.length + offsets.length);
  writeRbspStuffedFromOffsets(input, offsets, out, 0);
  return out;
}

function scanRbspUnstuffOffsets(stuffed: Uint8Array, initialZeroCount: number): number[] | null {
  const len = stuffed.length;
  const skipOffsets: number[] = [];
  let zeros = clampRbspZeros(initialZeroCount);
  let i = 0;

  const alignOffset = (4 - (stuffed.byteOffset & 3)) & 3;
  const wordStart = alignOffset < len ? alignOffset : len;
  while (i < wordStart) {
    const b = stuffed[i];
    if (zeros === 2) {
      if (b === 0x03) {
        if (i + 1 >= len || stuffed[i + 1] > 0x03) {
          return null;
        }
        skipOffsets.push(i);
        zeros = 0;
        i++;
        continue;
      }
      if (b <= 0x02) {
        return null;
      }
    }
    zeros = b === 0x00 ? (zeros < 2 ? zeros + 1 : 2) : 0;
    i++;
  }

  const wordCount = (len - i) >>> 2;
  if (wordCount > 0) {
    const words = new Int32Array(stuffed.buffer, stuffed.byteOffset + i, wordCount);
    let w = 0;
    const limit4 = wordCount - 3;
    while (w < limit4) {
      const v0 = words[w];
      const v1 = words[w + 1];
      const v2 = words[w + 2];
      const v3 = words[w + 3];
      if (
        zeros < 2 &&
        ((((v0 - SWAR_ONE_BYTES) & ~v0) |
          ((v1 - SWAR_ONE_BYTES) & ~v1) |
          ((v2 - SWAR_ONE_BYTES) & ~v2) |
          ((v3 - SWAR_ONE_BYTES) & ~v3)) &
          SWAR_HIGH_BITS) === 0
      ) {
        zeros = 0;
        w += 4;
        continue;
      }
      const base = i + (w << 2);
      for (let j = 0; j < 16; j++) {
        const idx = base + j;
        const b = stuffed[idx];
        if (zeros === 2) {
          if (b === 0x03) {
            if (idx + 1 >= len || stuffed[idx + 1] > 0x03) {
              return null;
            }
            skipOffsets.push(idx);
            zeros = 0;
            continue;
          }
          if (b <= 0x02) {
            return null;
          }
        }
        zeros = b === 0x00 ? (zeros < 2 ? zeros + 1 : 2) : 0;
      }
      w += 4;
    }
    while (w < wordCount) {
      const v = words[w];
      if (zeros < 2 && ((v - SWAR_ONE_BYTES) & ~v & SWAR_HIGH_BITS) === 0) {
        zeros = 0;
        w++;
        continue;
      }
      const base = i + (w << 2);
      for (let j = 0; j < 4; j++) {
        const idx = base + j;
        const b = stuffed[idx];
        if (zeros === 2) {
          if (b === 0x03) {
            if (idx + 1 >= len || stuffed[idx + 1] > 0x03) {
              return null;
            }
            skipOffsets.push(idx);
            zeros = 0;
            continue;
          }
          if (b <= 0x02) {
            return null;
          }
        }
        zeros = b === 0x00 ? (zeros < 2 ? zeros + 1 : 2) : 0;
      }
      w++;
    }
    i += wordCount << 2;
  }

  while (i < len) {
    const b = stuffed[i];
    if (zeros === 2) {
      if (b === 0x03) {
        if (i + 1 >= len || stuffed[i + 1] > 0x03) {
          return null;
        }
        skipOffsets.push(i);
        zeros = 0;
        i++;
        continue;
      }
      if (b <= 0x02) {
        return null;
      }
    }
    zeros = b === 0x00 ? (zeros < 2 ? zeros + 1 : 2) : 0;
    i++;
  }

  return skipOffsets;
}

function materializeRbspUnstuffed(
  stuffed: Uint8Array,
  skipOffsets: readonly number[],
): Uint8Array<ArrayBuffer> {
  if (skipOffsets.length === 0) {
    return new Uint8Array(stuffed);
  }
  const out = new Uint8Array(stuffed.length - skipOffsets.length);
  let srcPos = 0;
  let dstPos = 0;
  for (let k = 0; k < skipOffsets.length; k++) {
    const skipAt = skipOffsets[k];
    if (skipAt > srcPos) {
      out.set(stuffed.subarray(srcPos, skipAt), dstPos);
      dstPos += skipAt - srcPos;
    }
    srcPos = skipAt + 1;
  }
  if (srcPos < stuffed.length) {
    out.set(stuffed.subarray(srcPos), dstPos);
  }
  return out;
}

function rbspUnstuffView(stuffed: Uint8Array, initialZeroCount = 0): Uint8Array | null {
  const skipOffsets = scanRbspUnstuffOffsets(stuffed, initialZeroCount);
  if (!skipOffsets) {
    return null;
  }
  if (skipOffsets.length === 0) {
    return stuffed;
  }
  return materializeRbspUnstuffed(stuffed, skipOffsets);
}

/**
 * Inverse of `rbspStuff`. Rejects any unescaped `0x000000`/`0x000001`/`0x000002` or invalid `0x03` insertion.
 */
export function rbspUnstuff(
  stuffed: Uint8Array,
  initialZeroCount = 0,
): Uint8Array<ArrayBuffer> | null {
  const skipOffsets = scanRbspUnstuffOffsets(stuffed, initialZeroCount);
  if (!skipOffsets) {
    return null;
  }
  return materializeRbspUnstuffed(stuffed, skipOffsets);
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
    const naluHeaderEnd = nalHeaderOffset + 1;
    // VCL NALUs (types 1..5): preserve leading non-VCL NALUs + this VCL NALU's start code,
    // 1-byte header, and 2 slice-header bytes (`first_mb_in_slice` + `slice_type`/`pps_id`)
    // so WebRTC RTP depacketizers preserve frame boundaries (`is_first_packet_in_frame`).
    if (nalType >= 1 && nalType <= 5) {
      return Math.min(data.length, naluHeaderEnd + H264_UNENCRYPTED_SLICE_HEADER_BYTES);
    }
    lastPayloadOffset = naluHeaderEnd;
    i = naluHeaderEnd;
  }
  return lastPayloadOffset;
}

/**
 * Canonicalizes 3-byte Annex B start codes (`0x000001`) to 4-byte (`0x00000001`) for H.264 AAD
 * because RFC 6184 strips start codes on the wire and depacketizers re-emit 4-byte start codes.
 */
function canonicalizeH264HeaderForAad(header: Uint8Array): Uint8Array {
  let threeByteCount = 0;
  let i = 0;
  while (i <= header.length - 3) {
    if (header[i] === 0x00 && header[i + 1] === 0x00 && header[i + 2] === 0x01) {
      if (i === 0 || header[i - 1] !== 0x00) {
        threeByteCount++;
      }
      i += 3;
      continue;
    }
    i++;
  }
  if (threeByteCount === 0) {
    return header;
  }

  const out = new Uint8Array(header.length + threeByteCount);
  let src = 0;
  let dst = 0;
  while (src < header.length) {
    if (
      src <= header.length - 3 &&
      header[src] === 0x00 &&
      header[src + 1] === 0x00 &&
      header[src + 2] === 0x01 &&
      (src === 0 || header[src - 1] !== 0x00)
    ) {
      out[dst++] = 0x00;
      out[dst++] = 0x00;
      out[dst++] = 0x00;
      out[dst++] = 0x01;
      src += 3;
    } else {
      out[dst++] = header[src++];
    }
  }
  return out;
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

const AV1_RTP_STRIPPED_OBU_TYPES = new Set([
  2, // OBU_TEMPORAL_DELIMITER (stripped by WebRTC AV1 RTP packetizer per RFC/AOM spec)
  15, // OBU_PADDING
]);

function buildAv1AadHeader(
  frame: Uint8Array,
  obus: ParsedAv1Obu[],
  targetObu: ParsedAv1Obu,
  rewrittenSizeLeb?: Uint8Array,
): Uint8Array {
  let hasStrippedPrefix = false;
  let prefixBytes = 0;
  for (const obu of obus) {
    if (obu === targetObu) break;
    if (AV1_RTP_STRIPPED_OBU_TYPES.has(obu.obuType)) {
      hasStrippedPrefix = true;
    } else {
      prefixBytes += obu.payloadEnd - obu.start;
    }
  }

  if (!hasStrippedPrefix && !rewrittenSizeLeb) {
    return frame.subarray(0, targetObu.payloadStart);
  }

  const targetHeaderBytes = targetObu.headerEnd - targetObu.start;
  const targetSizeSlice =
    rewrittenSizeLeb ?? frame.subarray(targetObu.headerEnd, targetObu.payloadStart);
  const out = new Uint8Array(prefixBytes + targetHeaderBytes + targetSizeSlice.length);
  let offset = 0;
  for (const obu of obus) {
    if (obu === targetObu) break;
    if (AV1_RTP_STRIPPED_OBU_TYPES.has(obu.obuType)) continue;
    const slice = frame.subarray(obu.start, obu.payloadEnd);
    out.set(slice, offset);
    offset += slice.length;
  }
  const targetHdrSlice = frame.subarray(targetObu.start, targetObu.headerEnd);
  out.set(targetHdrSlice, offset);
  offset += targetHdrSlice.length;
  out.set(targetSizeSlice, offset);
  return out;
}

function parseAv1Obus(data: Uint8Array): ParsedAv1Obu[] | null {
  const obus: ParsedAv1Obu[] = [];
  let pos = 0;
  while (pos < data.length) {
    const b0 = data[pos];
    if ((b0 & 0x80) !== 0) {
      return null;
    }
    const obuType = (b0 >> 3) & 0x0f;
    const hasExtension = (b0 & 0x04) !== 0;
    const hasSizeField = (b0 & 0x02) !== 0;
    if (obuType === 2 && ((b0 & 0x01) !== 0 || hasExtension)) {
      return null;
    }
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
      if (obuType === 2 && leb.value !== 0) {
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
  aadHeader: Uint8Array;
  plaintextToEncrypt: Uint8Array;
  flags: number;
  shouldFreePlaintext: boolean;
} {
  switch (context.codec) {
    case 'vp8': {
      const desiredHeaderLen = frameType === 'key' ? 10 : 3;
      if (frame.byteLength < desiredHeaderLen) {
        const empty = frame.subarray(0, 0);
        return {
          unencryptedHeader: empty,
          aadHeader: empty,
          plaintextToEncrypt: frame,
          flags: FLAG_ZERO_UNENCRYPTED_HEADER,
          shouldFreePlaintext: false,
        };
      }
      const unencryptedHeader = frame.subarray(0, desiredHeaderLen);
      return {
        unencryptedHeader,
        aadHeader: unencryptedHeader,
        plaintextToEncrypt: frame.subarray(desiredHeaderLen),
        flags: frameType === 'key' ? FLAG_VP8_KEY_HEADER : 0,
        shouldFreePlaintext: false,
      };
    }

    case 'vp9': {
      const empty = frame.subarray(0, 0);
      return {
        unencryptedHeader: empty,
        aadHeader: empty,
        plaintextToEncrypt: frame,
        flags: FLAG_ZERO_UNENCRYPTED_HEADER,
        shouldFreePlaintext: false,
      };
    }

    case 'opus': {
      if (frame.byteLength === 0) {
        const empty = frame.subarray(0, 0);
        return {
          unencryptedHeader: empty,
          aadHeader: empty,
          plaintextToEncrypt: frame,
          flags: FLAG_ZERO_UNENCRYPTED_HEADER,
          shouldFreePlaintext: false,
        };
      }
      const unencryptedHeader = frame.subarray(0, 1);
      return {
        unencryptedHeader,
        aadHeader: unencryptedHeader,
        plaintextToEncrypt: frame.subarray(1),
        flags: 0,
        shouldFreePlaintext: false,
      };
    }

    case 'h264': {
      const splitOffset = findH264SplitOffset(frame);
      const unencryptedHeader = frame.subarray(0, splitOffset);
      return {
        unencryptedHeader,
        aadHeader: canonicalizeH264HeaderForAad(unencryptedHeader),
        plaintextToEncrypt: frame.subarray(splitOffset),
        flags: FLAG_H264_RBSP_STUFFED,
        shouldFreePlaintext: false,
      };
    }

    case 'av1': {
      const obus = parseAv1Obus(frame);
      if (!obus) {
        const empty = frame.subarray(0, 0);
        return {
          unencryptedHeader: empty,
          aadHeader: empty,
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
          aadHeader: buildAv1AadHeader(frame, obus, targetObu),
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
          aadHeader: buildAv1AadHeader(frame, obus, targetObu, newLeb),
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
        aadHeader: buildAv1AadHeader(frame, obus, targetObu, newLeb),
        plaintextToEncrypt: embeddedPlaintext,
        flags: FLAG_AV1_ORIG_SIZE_EMBEDDED,
        shouldFreePlaintext: true,
      };
    }

    default: {
      const empty = frame.subarray(0, 0);
      return {
        unencryptedHeader: empty,
        aadHeader: empty,
        plaintextToEncrypt: frame,
        flags: FLAG_ZERO_UNENCRYPTED_HEADER,
        shouldFreePlaintext: false,
      };
    }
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
  const aad = buildMediaFrameAad(context, trailer, prepared.aadHeader);

  try {
    const cipherBuf = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: MEDIA_E2EE_GCM_TAG_BYTES * 8,
      },
      keyMaterial.key,
      asArrayBufferView(prepared.plaintextToEncrypt),
    );
    const cipherAndTag = new Uint8Array(cipherBuf);

    if (context.codec === 'h264') {
      return buildStuffedH264Frame(prepared.unencryptedHeader, cipherAndTag, trailer);
    }

    const headerLen = prepared.unencryptedHeader.length;
    const out = new Uint8Array(headerLen + cipherAndTag.length + trailer.length);
    if (headerLen > 0) {
      out.set(prepared.unencryptedHeader, 0);
    }
    out.set(cipherAndTag, headerLen);
    out.set(trailer, headerLen + cipherAndTag.length);
    return out;
  } finally {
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
  aadHeader: Uint8Array;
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
    const unstuffed = rbspUnstuffView(stuffedBody, countTrailingZeros(unencryptedHeader));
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
      aadHeader: canonicalizeH264HeaderForAad(unencryptedHeader),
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
  let customAadHeader: Uint8Array | undefined;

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
        customAadHeader = buildAv1AadHeader(frame, obus, av1TargetObu);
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

  const unencryptedHeader = frame.subarray(0, unencryptedHeaderLen);
  return {
    unencryptedHeader,
    aadHeader: customAadHeader ?? unencryptedHeader,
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
  const aad = buildMediaFrameAad(context, parsed.trailer, parsed.aadHeader);

  let decryptedBytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    const plainBuf = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad,
        tagLength: MEDIA_E2EE_GCM_TAG_BYTES * 8,
      },
      keyMaterial.key,
      asArrayBufferView(parsed.cipherAndTag),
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

  if (parsed.unencryptedHeader.byteLength === 0) {
    return {
      plaintext: decryptedBytes,
      keyGeneration: parsed.keyGeneration,
      counter: parsed.counter,
    };
  }

  const restored = new Uint8Array(parsed.unencryptedHeader.byteLength + decryptedBytes.byteLength);
  restored.set(parsed.unencryptedHeader, 0);
  restored.set(decryptedBytes, parsed.unencryptedHeader.byteLength);
  decryptedBytes.fill(0);
  return {
    plaintext: restored,
    keyGeneration: parsed.keyGeneration,
    counter: parsed.counter,
  };
}
