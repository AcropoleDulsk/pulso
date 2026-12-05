import { createHmac, randomBytes } from 'node:crypto';
import type { IceServerConfig, TurnProvider } from '../shared/protocol';

const DEFAULT_GOOGLE_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];
const DEFAULT_TURN_TTL_SECONDS = 3600;

function parseUrlList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseTtlSeconds(raw: string | undefined): number {
  if (!raw) return DEFAULT_TURN_TTL_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TURN_TTL_SECONDS;
  }
  return parsed;
}

/**
 * Builds ICE server configurations for Normal mode rooms from environment variables.
 * Uses free public Google STUN servers by default when STUN_URLS is unset,
 * and supports static TURN credentials or coturn REST HMAC-SHA1 ephemeral credentials.
 */
export function buildIceServers(
  env: Record<string, string | undefined> = process.env,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): IceServerConfig[] {
  const servers: IceServerConfig[] = [];

  if (env.STUN_URLS === undefined) {
    servers.push({ urls: [...DEFAULT_GOOGLE_STUN_URLS] });
  } else {
    const customStun = parseUrlList(env.STUN_URLS);
    if (customStun.length > 0) {
      servers.push({ urls: customStun });
    }
  }

  const turnUrls = parseUrlList(env.TURN_URLS);
  if (turnUrls.length > 0) {
    const turnSecret = env.TURN_SECRET?.trim();
    if (turnSecret) {
      const ttlSeconds = parseTtlSeconds(env.TURN_TTL_SECONDS);
      const expiryUnix = Math.floor(nowSeconds) + ttlSeconds;
      const randomTag = randomBytes(6).toString('hex');
      const username = `${expiryUnix}:${randomTag}`;
      const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
      servers.push({ urls: turnUrls, username, credential });
    } else {
      const username = env.TURN_USERNAME?.trim();
      const credential = env.TURN_CREDENTIAL?.trim();
      if (username && credential) {
        servers.push({ urls: turnUrls, username, credential });
      } else {
        servers.push({ urls: turnUrls });
      }
    }
  }

  return servers;
}

/**
 * Returns true if at least one ICE server entry configures a turn: or turns: relay URL.
 */
export function hasTurnConfigured(servers: IceServerConfig[]): boolean {
  for (const server of servers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    for (const rawUrl of urls) {
      if (typeof rawUrl === 'string' && /^turns?:/i.test(rawUrl.trim())) {
        return true;
      }
    }
  }
  return false;
}

const KNOWN_TURN_PROVIDER_SUFFIXES: ReadonlyArray<readonly [string, TurnProvider]> = [
  ['cloudflare.com', 'cloudflare'],
  ['metered.ca', 'metered'],
  ['expressturn.com', 'expressturn'],
];

function extractTurnHost(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!/^turns?:/i.test(trimmed)) {
    return null;
  }
  let rest = trimmed.replace(/^turns?:/i, '');
  if (rest.startsWith('//')) {
    rest = rest.slice(2);
  }
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const atIndex = authority.lastIndexOf('@');
  const hostPort = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  if (!hostPort) {
    return null;
  }
  let host = hostPort;
  if (host.startsWith('[')) {
    const closingBracket = host.indexOf(']');
    if (closingBracket === -1) return null;
    host = host.slice(1, closingBracket);
  } else {
    const colonIdx = host.indexOf(':');
    if (colonIdx !== -1) {
      host = host.slice(0, colonIdx);
    }
  }
  const normalized = host.trim().toLowerCase().replace(/\.+$/, '');
  return normalized.length > 0 ? normalized : null;
}

function classifyTurnHost(host: string): TurnProvider | null {
  for (const [domain, provider] of KNOWN_TURN_PROVIDER_SUFFIXES) {
    if (host === domain || host.endsWith(`.${domain}`)) {
      return provider;
    }
  }
  return null;
}

/**
 * Infers a neutral known TURN provider identifier solely when every configured `turn:`/`turns:`
 * endpoint belongs to the same recognized provider, returning `undefined` otherwise.
 */
export function detectTurnProvider(servers: IceServerConfig[]): TurnProvider | undefined {
  let detected: TurnProvider | undefined;
  let sawTurnUrl = false;

  for (const server of servers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    for (const rawUrl of urls) {
      if (typeof rawUrl !== 'string') continue;
      const host = extractTurnHost(rawUrl);
      if (host === null) {
        if (/^turns?:/i.test(rawUrl.trim())) {
          return undefined;
        }
        continue;
      }
      sawTurnUrl = true;
      const provider = classifyTurnHost(host);
      if (!provider) {
        return undefined;
      }
      if (detected !== undefined && detected !== provider) {
        return undefined;
      }
      detected = provider;
    }
  }

  return sawTurnUrl ? detected : undefined;
}
