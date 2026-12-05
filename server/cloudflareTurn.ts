import {
  validateCloudflareTurnInput,
  type CloudflareTurnCredentialsInput,
} from '../shared/cloudflareTurnValidation';

export const CLOUDFLARE_TURN_API_ORIGIN = 'https://rtc.live.cloudflare.com';
export const DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS = 3600;
export const DEFAULT_CLOUDFLARE_PROBE_TTL_SECONDS = 300;
export const MIN_CLOUDFLARE_TURN_TTL_SECONDS = 60;
export const MAX_CLOUDFLARE_TURN_TTL_SECONDS = 86400;
export const DEFAULT_CLOUDFLARE_API_TIMEOUT_MS = 8_000;

export type CloudflareTurnFetchResult =
  | {
      ok: true;
      urls: string[];
      username: string;
      credential: string;
      ttlSeconds: number;
    }
  | {
      ok: false;
      code: 'cloudflare_invalid_credentials' | 'cloudflare_network_error' | 'cancelled';
    };

export interface RequestCloudflareTurnOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Clamps Cloudflare TURN credential TTL into `[60, 86400]` seconds,
 * falling back to `fallback` for missing or non-positive values.
 */
export function clampCloudflareTurnTtl(
  ttlSeconds: number | undefined,
  fallback: number = DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS,
): number {
  if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    return fallback;
  }
  const floored = Math.floor(ttlSeconds);
  if (floored < MIN_CLOUDFLARE_TURN_TTL_SECONDS) {
    return MIN_CLOUDFLARE_TURN_TTL_SECONDS;
  }
  if (floored > MAX_CLOUDFLARE_TURN_TTL_SECONDS) {
    return MAX_CLOUDFLARE_TURN_TTL_SECONDS;
  }
  return floored;
}

function extractTurnUrls(rawUrls: unknown): string[] {
  const candidates =
    typeof rawUrls === 'string'
      ? [rawUrls]
      : Array.isArray(rawUrls)
        ? rawUrls.filter((item): item is string => typeof item === 'string')
        : [];

  return candidates
    .map((entry) => entry.trim())
    .filter((entry) => /^turns?:/i.test(entry) && !/\s/.test(entry));
}

function parseCloudflareIceServersPayload(payload: unknown): {
  urls: string[];
  username: string;
  credential: string;
} | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const rawServers = (payload as { iceServers?: unknown }).iceServers;
  const serverList = Array.isArray(rawServers)
    ? rawServers
    : rawServers && typeof rawServers === 'object'
      ? [rawServers]
      : [];

  for (const entry of serverList) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const username = typeof obj.username === 'string' ? obj.username.trim() : '';
    const credential = typeof obj.credential === 'string' ? obj.credential.trim() : '';
    const urls = extractTurnUrls(obj.urls);
    if (username && credential && urls.length > 0) {
      return { urls, username, credential };
    }
  }

  return null;
}

/**
 * Fetches short-lived ephemeral ICE/TURN credentials on demand from the official
 * Cloudflare Realtime TURN API without persisting or logging secrets.
 */
export async function requestCloudflareTurnCredentials(
  input: CloudflareTurnCredentialsInput,
  options: RequestCloudflareTurnOptions = {},
): Promise<CloudflareTurnFetchResult> {
  if (options.signal?.aborted) {
    return { ok: false, code: 'cancelled' };
  }

  const validation = validateCloudflareTurnInput(input.turnKeyId, input.apiToken);
  if (!validation.valid) {
    return { ok: false, code: validation.code };
  }

  const fetchFn = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, code: 'cloudflare_network_error' };
  }

  const ttlSeconds = clampCloudflareTurnTtl(input.ttlSeconds);
  const endpoint = `${CLOUDFLARE_TURN_API_ORIGIN}/v1/turn/keys/${encodeURIComponent(validation.turnKeyId)}/credentials/generate-ice-servers`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLOUDFLARE_API_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (options.signal) {
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${validation.apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ ttl: ttlSeconds }),
      signal: controller.signal,
    });

    if (options.signal?.aborted && !timedOut) {
      return { ok: false, code: 'cancelled' };
    }

    if (
      response.status === 400 ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 404
    ) {
      return { ok: false, code: 'cloudflare_invalid_credentials' };
    }

    if (!response.ok) {
      return { ok: false, code: 'cloudflare_network_error' };
    }

    const jsonPayload: unknown = await response.json();
    const parsed = parseCloudflareIceServersPayload(jsonPayload);
    if (!parsed) {
      return { ok: false, code: 'cloudflare_network_error' };
    }

    return {
      ok: true,
      urls: parsed.urls,
      username: parsed.username,
      credential: parsed.credential,
      ttlSeconds,
    };
  } catch {
    if (options.signal?.aborted && !timedOut) {
      return { ok: false, code: 'cancelled' };
    }
    return { ok: false, code: 'cloudflare_network_error' };
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
      timeoutId = undefined;
    }
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
