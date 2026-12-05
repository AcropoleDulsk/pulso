import { validateCloudflareTurnInput } from '../../shared/cloudflareTurnValidation';
import type {
  CloudflareTurnResolveResult,
  DesktopTurnConfig,
  TurnNegotiatedProtocol,
  TurnProbeResult,
} from './types';

export const DEFAULT_TURN_PROBE_TIMEOUT_MS = 9_000;
export const DEFAULT_EPHEMERAL_TURN_TTL_SECONDS = 300;

const TURN_SCHEME_PREFIX_REGEX = /^turns?:/i;

/**
 * Returns true if any entry begins with a `turn:` or `turns:` scheme prefix.
 */
export function hasTurnUrlScheme(urls: readonly string[]): boolean {
  return urls.some((entry) => TURN_SCHEME_PREFIX_REGEX.test(entry.trim()));
}

/**
 * Validates a single TURN URI against RFC 7065 (`turn:` / `turns:` host[:port][?transport=udp|tcp]).
 */
export function validateTurnUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed) || /[/@#]/.test(trimmed)) {
    return false;
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('turn://') || lower.startsWith('turns://')) {
    return false;
  }

  let remainder: string;
  if (lower.startsWith('turns:')) {
    remainder = trimmed.slice('turns:'.length);
  } else if (lower.startsWith('turn:')) {
    remainder = trimmed.slice('turn:'.length);
  } else {
    return false;
  }

  const questionIdx = remainder.indexOf('?');
  let hostPort = remainder;
  if (questionIdx !== -1) {
    hostPort = remainder.slice(0, questionIdx);
    const query = remainder.slice(questionIdx + 1);
    if (!/^transport=(udp|tcp)$/i.test(query)) {
      return false;
    }
  }

  if (!hostPort) {
    return false;
  }

  let host: string;
  let portStr: string | undefined;

  if (hostPort.startsWith('[')) {
    const closeBracketIdx = hostPort.indexOf(']');
    if (closeBracketIdx <= 1) {
      return false;
    }
    host = hostPort.slice(1, closeBracketIdx);
    if (!/^[0-9a-fA-F:]+$/.test(host) || !host.includes(':')) {
      return false;
    }
    const afterBracket = hostPort.slice(closeBracketIdx + 1);
    if (afterBracket.length > 0) {
      if (!afterBracket.startsWith(':')) {
        return false;
      }
      portStr = afterBracket.slice(1);
    }
  } else {
    const firstColonIdx = hostPort.indexOf(':');
    if (firstColonIdx !== -1) {
      const lastColonIdx = hostPort.lastIndexOf(':');
      if (firstColonIdx !== lastColonIdx) {
        return false;
      }
      host = hostPort.slice(0, firstColonIdx);
      portStr = hostPort.slice(firstColonIdx + 1);
    } else {
      host = hostPort;
    }

    if (
      !host ||
      host.includes('..') ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.startsWith('-') ||
      host.endsWith('-') ||
      !/^[a-zA-Z0-9.-]+$/.test(host)
    ) {
      return false;
    }
  }

  if (portStr !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/.test(portStr)) {
      return false;
    }
    const port = Number.parseInt(portStr, 10);
    if (port < 1 || port > 65535) {
      return false;
    }
  }

  return true;
}

/**
 * Returns true if at least one URL passes RFC 7065 `turn:` / `turns:` validation.
 */
export function hasValidTurnUrl(urls: readonly string[]): boolean {
  return urls.some((entry) => validateTurnUrl(entry));
}

/**
 * Validates that there is at least one URL and every non-empty URL is a valid `turn:`/`turns:` URI.
 */
export function validateTurnUrls(
  urls: readonly string[],
): { valid: true; urls: string[] } | { valid: false } {
  const trimmed = urls.map((entry) => entry.trim()).filter(Boolean);
  if (trimmed.length === 0) {
    return { valid: false };
  }
  if (!trimmed.every((entry) => validateTurnUrl(entry))) {
    return { valid: false };
  }
  return { valid: true, urls: trimmed };
}

export interface EphemeralTurnCredentialsOptions {
  ttlSeconds?: number;
  nowSeconds?: number;
  randomTag?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return globalThis.btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Generates coturn REST-compatible ephemeral HMAC-SHA1 credentials strictly in RAM.
 */
export async function generateEphemeralTurnCredentials(
  turnSecret: string,
  options: EphemeralTurnCredentialsOptions = {},
): Promise<{ username: string; credential: string }> {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) {
    throw new Error('WebCrypto SubtleCrypto unavailable for TURN credential derivation');
  }

  const nowSeconds = Math.floor(options.nowSeconds ?? Date.now() / 1000);
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_EPHEMERAL_TURN_TTL_SECONDS;
  const expiryUnix = nowSeconds + ttlSeconds;

  let tag = options.randomTag;
  if (!tag) {
    const tagBytes = new Uint8Array(6);
    cryptoApi.getRandomValues(tagBytes);
    tag = bytesToHex(tagBytes);
    tagBytes.fill(0);
  }

  const username = `${expiryUnix}:${tag}`;
  const encoder = new TextEncoder();
  const keyBytes = encoder.encode(turnSecret);
  const dataBytes = encoder.encode(username);
  let sigBytes: Uint8Array | undefined;

  try {
    const hmacKey = await cryptoApi.subtle.importKey(
      'raw',
      keyBytes,
      { name: 'HMAC', hash: 'SHA-1' },
      false,
      ['sign'],
    );
    const signature = await cryptoApi.subtle.sign('HMAC', hmacKey, dataBytes);
    sigBytes = new Uint8Array(signature);
    const credential = bytesToBase64(sigBytes);
    return { username, credential };
  } finally {
    keyBytes.fill(0);
    dataBytes.fill(0);
    sigBytes?.fill(0);
  }
}

export interface TurnProbeCandidateLike {
  readonly type?: string | null;
  readonly protocol?: string | null;
  readonly relayProtocol?: string | null;
  readonly url?: string | null;
  readonly candidate?: string;
}

export interface TurnProbeIceErrorEventLike {
  readonly errorCode?: number;
  readonly errorText?: string;
  readonly url?: string;
}

export interface TurnProbeDataChannelLike {
  close(): void;
}

export interface TurnProbePeerConnectionLike {
  readonly iceGatheringState: string;
  onicecandidate: ((event: { candidate: TurnProbeCandidateLike | null }) => void) | null;
  onicecandidateerror: ((event: TurnProbeIceErrorEventLike) => void) | null;
  onicegatheringstatechange: (() => void) | null;
  createDataChannel(label: string): TurnProbeDataChannelLike;
  createOffer(): Promise<{ type?: string; sdp?: string }>;
  setLocalDescription(description: { type?: string; sdp?: string }): Promise<void>;
  close(): void;
}

export interface TurnProbeOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  nowMs?: () => number;
  createPeerConnection?: (configuration: RTCConfiguration) => TurnProbePeerConnectionLike;
  resolveCloudflareCredentials?: (
    config: DesktopTurnConfig,
    signal?: AbortSignal,
  ) => Promise<CloudflareTurnResolveResult>;
}

function isRelayCandidate(candidate: TurnProbeCandidateLike): boolean {
  if (candidate.type?.toLowerCase() === 'relay') {
    return true;
  }
  return typeof candidate.candidate === 'string' && /\btyp\s+relay\b/i.test(candidate.candidate);
}

function resolveRelayProtocolFromUrl(
  rawUrl: string,
  defaultTurnToUdp = false,
): TurnNegotiatedProtocol | null {
  const lower = rawUrl.trim().toLowerCase();
  if (lower.startsWith('turns:')) {
    return 'TLS';
  }
  if (lower.includes('transport=tcp')) {
    return 'TCP';
  }
  if (lower.includes('transport=udp') || (defaultTurnToUdp && lower.startsWith('turn:'))) {
    return 'UDP';
  }
  return null;
}

function inferProtocolFromConfigUrls(urls: readonly string[]): TurnNegotiatedProtocol | null {
  if (urls.length === 0) return null;
  const first = resolveRelayProtocolFromUrl(urls[0], true);
  if (!first) return null;
  return urls.every((url) => resolveRelayProtocolFromUrl(url, true) === first) ? first : null;
}

function resolveNegotiatedProtocol(
  candidate: TurnProbeCandidateLike,
  configuredUrls: readonly string[],
): TurnNegotiatedProtocol {
  const relayProto = candidate.relayProtocol?.toLowerCase();
  if (relayProto === 'tls') return 'TLS';
  if (relayProto === 'tcp') return 'TCP';
  if (relayProto === 'udp') return 'UDP';

  if (candidate.url) {
    const fromUrl = resolveRelayProtocolFromUrl(candidate.url);
    if (fromUrl) return fromUrl;
  }

  const fromConfig = inferProtocolFromConfigUrls(configuredUrls);
  if (fromConfig) return fromConfig;

  if (candidate.protocol?.toLowerCase() === 'tcp') return 'TCP';
  if (typeof candidate.candidate === 'string' && /\btcp\b/i.test(candidate.candidate)) {
    return 'TCP';
  }
  return 'UDP';
}

function isTurnAuthError(event: TurnProbeIceErrorEventLike): boolean {
  if (event.errorCode === 401 || event.errorCode === 403 || event.errorCode === 438) {
    return true;
  }
  return (
    typeof event.errorText === 'string' &&
    /\b(unauthorized|forbidden|auth(?:entication)?|credential)/i.test(event.errorText)
  );
}

/**
 * Probes real WebRTC `relay` candidate allocation in RAM against configured TURN servers.
 * Performs strict on-demand checking with bounded timeout and symmetric teardown.
 */
export async function probeTurnConnectivity(
  config: DesktopTurnConfig,
  options: TurnProbeOptions = {},
): Promise<TurnProbeResult> {
  if (options.signal?.aborted) {
    return { ok: false, code: 'cancelled' };
  }

  const isCloudflareApi =
    config.cloudflareTurnKeyId !== undefined || config.cloudflareApiToken !== undefined;

  let targetUrls: string[];
  let username: string;
  let credential: string;

  if (isCloudflareApi) {
    const rawUserUrls = config.turnUrls ?? [];
    if (rawUserUrls.length > 0) {
      const validatedUserUrls = validateTurnUrls(rawUserUrls);
      if (!validatedUserUrls.valid) {
        return { ok: false, code: 'invalid_url' };
      }
      targetUrls = validatedUserUrls.urls;
    } else {
      targetUrls = [];
    }

    const cfValidation = validateCloudflareTurnInput(
      config.cloudflareTurnKeyId,
      config.cloudflareApiToken,
    );
    if (!cfValidation.valid) {
      return { ok: false, code: 'cloudflare_invalid_credentials' };
    }

    if (!options.resolveCloudflareCredentials) {
      return { ok: false, code: 'unavailable' };
    }

    let cfResult: CloudflareTurnResolveResult;
    try {
      cfResult = await options.resolveCloudflareCredentials(
        {
          ...(targetUrls.length > 0 ? { turnUrls: targetUrls } : {}),
          cloudflareTurnKeyId: cfValidation.turnKeyId,
          cloudflareApiToken: cfValidation.apiToken,
        },
        options.signal,
      );
    } catch {
      return options.signal?.aborted
        ? { ok: false, code: 'cancelled' }
        : { ok: false, code: 'cloudflare_network_error' };
    }

    if (options.signal?.aborted) {
      return { ok: false, code: 'cancelled' };
    }
    if (!cfResult.ok) {
      return { ok: false, code: cfResult.code };
    }

    if (targetUrls.length === 0) {
      const validatedResolved = validateTurnUrls(cfResult.urls);
      if (!validatedResolved.valid) {
        return { ok: false, code: 'cloudflare_network_error' };
      }
      targetUrls = validatedResolved.urls;
    }

    username = cfResult.username;
    credential = cfResult.credential;
  } else {
    const validated = validateTurnUrls(config.turnUrls ?? []);
    if (!validated.valid) {
      return { ok: false, code: 'invalid_url' };
    }
    targetUrls = validated.urls;

    const turnSecret = config.turnSecret?.trim();
    if (turnSecret) {
      try {
        const ephemeral = await generateEphemeralTurnCredentials(turnSecret);
        username = ephemeral.username;
        credential = ephemeral.credential;
      } catch {
        return { ok: false, code: 'unavailable' };
      }
      if (options.signal?.aborted) {
        return { ok: false, code: 'cancelled' };
      }
    } else {
      const staticUser = config.turnUsername?.trim();
      const staticCred = config.turnCredential?.trim();
      if (!staticUser || !staticCred) {
        return { ok: false, code: 'auth_failed' };
      }
      username = staticUser;
      credential = staticCred;
    }
  }

  const createPc =
    options.createPeerConnection ??
    (typeof globalThis.RTCPeerConnection === 'function'
      ? (cfg: RTCConfiguration) =>
          new globalThis.RTCPeerConnection(cfg) as unknown as TurnProbePeerConnectionLike
      : undefined);

  if (!createPc) {
    return { ok: false, code: 'unavailable' };
  }

  const nowMs = options.nowMs ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? DEFAULT_TURN_PROBE_TIMEOUT_MS;
  const startedAt = nowMs();

  let pc: TurnProbePeerConnectionLike;
  try {
    pc = createPc({
      iceServers: [{ urls: targetUrls, username, credential }],
      iceTransportPolicy: 'relay',
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.name === 'SyntaxError' || err.name === 'InvalidAccessError')
    ) {
      return { ok: false, code: 'invalid_url' };
    }
    return { ok: false, code: 'timeout_or_blocked' };
  }

  let dc: TurnProbeDataChannelLike | undefined;

  return new Promise<TurnProbeResult>((resolve) => {
    let settled = false;
    let sawAuthError = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      options.signal?.removeEventListener('abort', onAbort);
      pc.onicecandidate = null;
      pc.onicecandidateerror = null;
      pc.onicegatheringstatechange = null;
      try {
        dc?.close();
      } catch {
        // Ignore teardown errors on closed channel.
      }
      dc = undefined;
      try {
        pc.close();
      } catch {
        // Ignore teardown errors on closed peer connection.
      }
    };

    const finish = (result: TurnProbeResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishWithFailure = () => {
      finish({ ok: false, code: sawAuthError ? 'auth_failed' : 'timeout_or_blocked' });
    };

    const onAbort = () => {
      finish({ ok: false, code: 'cancelled' });
    };

    if (options.signal) {
      if (options.signal.aborted) {
        finish({ ok: false, code: 'cancelled' });
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    timeoutId = setTimeout(finishWithFailure, timeoutMs);

    pc.onicecandidateerror = (event) => {
      if (isTurnAuthError(event)) {
        sawAuthError = true;
      }
    };

    pc.onicecandidate = (event) => {
      const candidate = event.candidate;
      if (!candidate) {
        finishWithFailure();
        return;
      }
      if (isRelayCandidate(candidate)) {
        const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));
        const protocol = resolveNegotiatedProtocol(candidate, targetUrls);
        finish({ ok: true, protocol, latencyMs });
      }
    };

    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') {
        finishWithFailure();
      }
    };

    try {
      dc = pc.createDataChannel('pulso-turn-probe');
      void pc
        .createOffer()
        .then((offer) => {
          if (settled) return;
          return pc.setLocalDescription(offer);
        })
        .catch(finishWithFailure);
    } catch {
      finishWithFailure();
    }
  });
}

