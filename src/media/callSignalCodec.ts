import type { CallSignal, CallSignalType } from '../domain/types';
import { normalizeSha256Fingerprint } from './sdpDtlsPolicy';

const ALLOWED_SIGNAL_TYPES = new Set<CallSignalType>([
  'offer',
  'answer',
  'ice',
  'media_state',
  'hangup',
]);

const ALLOWED_ENVELOPE_KEYS = new Set(['signalType', 'callId', 'dtlsFingerprints', 'payload']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface SerializedCallSignalPayload {
  signalType: CallSignalType;
  callId?: string;
  dtlsFingerprints?: string[];
  payload?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Serializes a WebRTC `CallSignal` into the JSON plaintext encrypted inside E2EE v2 `call_signal` envelopes.
 */
export function serializeCallSignalPayload(signal: CallSignal): string {
  const serialized: SerializedCallSignalPayload = {
    signalType: signal.type,
    ...(signal.callId !== undefined ? { callId: signal.callId } : {}),
    ...(signal.dtlsFingerprints !== undefined ? { dtlsFingerprints: signal.dtlsFingerprints } : {}),
    ...(signal.payload !== undefined ? { payload: signal.payload } : {}),
  };
  return JSON.stringify(serialized);
}

/**
 * Strictly parses a decrypted `call_signal` JSON plaintext and stamps `fromId` from the
 * AES-GCM authenticated `envelope.senderId`.
 */
export function parseDecryptedCallSignalPayload(
  plaintext: string,
  authenticatedSenderId: string,
): CallSignal | null {
  if (typeof plaintext !== 'string' || !authenticatedSenderId) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) {
    return null;
  }

  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_ENVELOPE_KEYS.has(key)) {
      return null;
    }
  }

  if (
    typeof parsed.signalType !== 'string' ||
    !ALLOWED_SIGNAL_TYPES.has(parsed.signalType as CallSignalType)
  ) {
    return null;
  }
  const signalType = parsed.signalType as CallSignalType;

  let callId: string | undefined;
  if (parsed.callId !== undefined) {
    if (typeof parsed.callId !== 'string' || parsed.callId.length === 0 || parsed.callId.length > 128) {
      return null;
    }
    callId = parsed.callId;
  }

  let dtlsFingerprints: string[] | undefined;
  if (parsed.dtlsFingerprints !== undefined) {
    if (!Array.isArray(parsed.dtlsFingerprints) || parsed.dtlsFingerprints.length === 0 || parsed.dtlsFingerprints.length > 16) {
      return null;
    }
    const normalized: string[] = [];
    for (const fp of parsed.dtlsFingerprints) {
      const clean = normalizeSha256Fingerprint(fp);
      if (!clean) return null;
      normalized.push(clean);
    }
    dtlsFingerprints = normalized;
  }

  if ((signalType === 'offer' || signalType === 'answer') && (!dtlsFingerprints || !isPlainObject(parsed.payload))) {
    return null;
  }

  return {
    type: signalType,
    fromId: authenticatedSenderId,
    ...(callId !== undefined ? { callId } : {}),
    ...(dtlsFingerprints !== undefined ? { dtlsFingerprints } : {}),
    ...(parsed.payload !== undefined ? { payload: parsed.payload } : {}),
  };
}
