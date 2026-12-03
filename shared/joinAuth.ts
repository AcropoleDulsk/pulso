import { formatRoomCode } from './roomCode';

export const INVITE_SECRET_BYTES = 32;
export const JOIN_AUTH_KEY_BYTES = 32;
export const JOIN_PROOF_BYTES = 32;
export const ROOM_SESSION_ID_BYTES = 16;
export const CHALLENGE_NONCE_BYTES = 32;
export const SESSION_TOKEN_BYTES = 32;
export const MLKEM1024_EK_BYTES = 1568;
export const MLKEM1024_CT_BYTES = 1568;
export const HMAC_SHA384_TAG_BYTES = 48;
export const REKEY_NONCE_BYTES = 16;
export const P256_COORD_BYTES = 32;

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const textEncoder = new TextEncoder();

/**
 * Encodes raw bytes into unpadded canonical base64url without Node-only globals.
 */
export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Strictly decodes an unpadded canonical base64url string of exact byte length.
 * Returns null if the encoding has padding, wrong length, or non-canonical trailing bits.
 */
export function decodeBase64UrlStrict(
  encoded: string,
  expectedBytes: number,
): Uint8Array<ArrayBuffer> | null {
  if (typeof encoded !== 'string' || expectedBytes <= 0) {
    return null;
  }
  const expectedLength = Math.ceil((expectedBytes * 4) / 3);
  if (encoded.length !== expectedLength || !BASE64URL_REGEX.test(encoded)) {
    return null;
  }

  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (base64.length % 4)) % 4;
  const padded = base64 + '='.repeat(padLength);

  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }

  if (binary.length !== expectedBytes) {
    return null;
  }

  const out = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i++) {
    out[i] = binary.charCodeAt(i);
  }

  if (encodeBase64Url(out) !== encoded) {
    out.fill(0);
    return null;
  }

  return out;
}

/**
 * Validates that a value is a canonical unpadded base64url string representing `expectedBytes`.
 */
export function isValidBase64UrlBytes(value: unknown, expectedBytes: number): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const decoded = decodeBase64UrlStrict(value, expectedBytes);
  if (!decoded) {
    return false;
  }
  decoded.fill(0);
  return true;
}

/**
 * Constant-time byte-slice comparison for browser and Node runtimes.
 */
export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Canonical domain-separated transcript string signed by `joinProof`.
 */
export function buildJoinProofInput(
  roomCode: string,
  roomSessionId: string,
  challengeNonce: string,
): string {
  return `pulso-join-proof-v2|${formatRoomCode(roomCode)}|${roomSessionId}|${challengeNonce}`;
}

/**
 * Derives the server-blind 256-bit `joinAuthKey` from the invite secret (`#k`) via HKDF-SHA256.
 * Copies Uint8Array inputs into a disposable internal buffer so caller-owned buffers are never mutated.
 */
export async function deriveJoinAuthKey(
  secretKey: string | Uint8Array,
  roomCode: string,
): Promise<string> {
  let secretKeyBytes: Uint8Array<ArrayBuffer> | null = null;
  if (secretKey instanceof Uint8Array) {
    if (secretKey.byteLength !== INVITE_SECRET_BYTES) {
      throw new Error('Invalid invite secret');
    }
    secretKeyBytes = new Uint8Array(secretKey);
  } else {
    secretKeyBytes = decodeBase64UrlStrict(secretKey, INVITE_SECRET_BYTES);
  }
  if (!secretKeyBytes) {
    throw new Error('Invalid invite secret');
  }

  const formattedCode = formatRoomCode(roomCode);
  const salt = new Uint8Array(textEncoder.encode(`pulso-join-auth-salt-v2|${formattedCode}`));
  const info = new Uint8Array(textEncoder.encode(`pulso-join-auth-v2|${formattedCode}`));
  let derivedBytes: Uint8Array<ArrayBuffer> | null = null;

  try {
    const ikm = await globalThis.crypto.subtle.importKey('raw', secretKeyBytes, 'HKDF', false, [
      'deriveBits',
    ]);
    const bits = await globalThis.crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info,
      },
      ikm,
      JOIN_AUTH_KEY_BYTES * 8,
    );
    derivedBytes = new Uint8Array(bits);
    return encodeBase64Url(derivedBytes);
  } finally {
    secretKeyBytes.fill(0);
    salt.fill(0);
    info.fill(0);
    derivedBytes?.fill(0);
  }
}

/**
 * Generates `numBytes` of CSPRNG randomness encoded as unpadded canonical base64url.
 */
export function createRandomBase64Url(numBytes: number): string {
  const bytes = new Uint8Array(numBytes);
  globalThis.crypto.getRandomValues(bytes);
  const encoded = encodeBase64Url(bytes);
  bytes.fill(0);
  return encoded;
}

/**
 * Resolves a canonical 256-bit `joinAuthKey` from either an explicit `joinAuthKey` or `#k` `secretKey`.
 */
export async function resolveJoinAuthKey(params: {
  roomCode: string;
  secretKey?: string;
  joinAuthKey?: string;
}): Promise<string | null> {
  if (params.joinAuthKey) {
    return isValidBase64UrlBytes(params.joinAuthKey, JOIN_AUTH_KEY_BYTES)
      ? params.joinAuthKey
      : null;
  }
  if (params.secretKey && isValidBase64UrlBytes(params.secretKey, INVITE_SECRET_BYTES)) {
    return deriveJoinAuthKey(params.secretKey, params.roomCode);
  }
  return null;
}

/**
 * Constant-time comparison of two fixed-size canonical base64url strings.
 */
export function constantTimeEqualBase64Url(
  a: string,
  b: string,
  expectedBytes: number,
): boolean {
  const bytesA = decodeBase64UrlStrict(a, expectedBytes);
  const bytesB = decodeBase64UrlStrict(b, expectedBytes);
  try {
    return bytesA !== null && bytesB !== null && constantTimeEqualBytes(bytesA, bytesB);
  } finally {
    bytesA?.fill(0);
    bytesB?.fill(0);
  }
}

/**
 * Computes `joinProof = HMAC-SHA256(joinAuthKey, "pulso-join-proof-v2|...")`.
 */
export async function computeJoinProof(
  joinAuthKey: string,
  params: { roomCode: string; roomSessionId: string; challengeNonce: string },
): Promise<string> {
  const keyBytes = decodeBase64UrlStrict(joinAuthKey, JOIN_AUTH_KEY_BYTES);
  if (!keyBytes) {
    throw new Error('Invalid joinAuthKey');
  }

  const payload = new Uint8Array(
    textEncoder.encode(
      buildJoinProofInput(params.roomCode, params.roomSessionId, params.challengeNonce),
    ),
  );
  let signatureBytes: Uint8Array<ArrayBuffer> | null = null;

  try {
    const hmacKey = await globalThis.crypto.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const sig = await globalThis.crypto.subtle.sign('HMAC', hmacKey, payload);
    signatureBytes = new Uint8Array(sig);
    return encodeBase64Url(signatureBytes);
  } finally {
    keyBytes.fill(0);
    payload.fill(0);
    signatureBytes?.fill(0);
  }
}
