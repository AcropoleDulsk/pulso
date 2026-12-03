import { sanitizeHttpOrigin } from '../../shared/protocol';
import { normalizeOnionAddress } from './onionAddress';
import { formatRoomCode, isValidRoomCode } from './roomCode';
import type { RoomMode } from './types';

export interface BuildInviteUrlParams {
  origin: string;
  roomCode: string;
  secretKey?: string;
  mode?: RoomMode;
  onionAddress?: string;
  publicOrigin?: string;
  tunnelActive?: boolean;
}

export interface ParsedInviteUrl {
  roomCode: string;
  secretKey?: string;
  mode: RoomMode;
  onionAddress?: string;
}

export interface ParsedInviteInput extends ParsedInviteUrl {
  source: 'url' | 'compact' | 'code_only';
}

/**
 * Builds a compact `<ROOM_CODE>.<secret_base64url>` invite string for manual paste.
 */
export function buildCompactInvite(roomCode: string, secretKey: string): string {
  return `${formatRoomCode(roomCode)}.${secretKey.trim()}`;
}

/**
 * Builds an invite URL keeping any cryptographic secret solely inside the URL hash fragment.
 */
export function buildInviteUrl({
  origin,
  roomCode,
  secretKey,
  mode = 'normal',
  onionAddress,
  publicOrigin,
  tunnelActive = false,
}: BuildInviteUrlParams): string {
  const resolvedPublicOrigin =
    mode === 'normal' && tunnelActive ? sanitizeHttpOrigin(publicOrigin) : undefined;
  const baseOrigin =
    mode === 'tor' && onionAddress
      ? onionAddress.replace(/\/+$/, '')
      : (resolvedPublicOrigin ?? origin.replace(/\/+$/, ''));
  const formattedCode = formatRoomCode(roomCode);
  const url = new URL(`${baseOrigin}/`);
  url.searchParams.set('room', formattedCode);

  if (mode === 'tor') {
    url.searchParams.set('mode', 'tor');
  }

  if (secretKey) {
    url.hash = `k=${encodeURIComponent(secretKey)}`;
  }

  return url.toString();
}

/**
 * Parses `/?room=XXXX-XXXX#k=...` or `/s/XXXX-XXXX#k=...` invite links.
 */
export function parseInviteUrl(rawUrl: string): ParsedInviteUrl | null {
  try {
    const url = new URL(rawUrl, 'https://pulso.local');
    let rawCode = url.searchParams.get('room');

    if (!rawCode) {
      const shortMatch = url.pathname.match(/^\/s\/([^/]+)\/?$/i);
      if (shortMatch) {
        rawCode = decodeURIComponent(shortMatch[1]);
      }
    }

    if (!rawCode || !isValidRoomCode(rawCode)) {
      return null;
    }

    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    const secretKey = hashParams.get('k') ?? undefined;
    const rawOnionParam = url.searchParams.get('onion');
    const normalizedOnionParam = rawOnionParam ? normalizeOnionAddress(rawOnionParam) : null;
    const originOnion = url.hostname.endsWith('.onion') ? url.origin : undefined;
    const isTor =
      url.searchParams.get('mode') === 'tor' ||
      url.hostname.endsWith('.onion') ||
      rawOnionParam !== null;

    return {
      roomCode: formatRoomCode(rawCode),
      secretKey,
      mode: isTor ? 'tor' : 'normal',
      onionAddress: isTor ? (originOnion ?? normalizedOnionParam ?? undefined) : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Parses a pasted invite link (`?room=XXXX-XXXX#k=...`), compact invite (`XXXX-XXXX.<secret>`),
 * or bare room code (`XXXX-XXXX`, flagged as `source: 'code_only'` without secret).
 */
export function parseInviteInput(rawInput: string): ParsedInviteInput | null {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return null;
  }

  if (
    trimmed.includes('://') ||
    trimmed.includes('?room=') ||
    trimmed.includes('/s/') ||
    trimmed.includes('#k=')
  ) {
    const parsedUrl = parseInviteUrl(trimmed);
    return parsedUrl ? { ...parsedUrl, source: 'url' } : null;
  }

  const dotIdx = trimmed.indexOf('.');
  if (dotIdx > 0) {
    const rawCode = trimmed.slice(0, dotIdx).trim();
    const rawSecret = trimmed.slice(dotIdx + 1).trim();
    if (!isValidRoomCode(rawCode) || !rawSecret) {
      return null;
    }
    return {
      roomCode: formatRoomCode(rawCode),
      secretKey: rawSecret,
      mode: 'normal',
      source: 'compact',
    };
  }

  if (isValidRoomCode(trimmed)) {
    return {
      roomCode: formatRoomCode(trimmed),
      secretKey: undefined,
      mode: 'normal',
      source: 'code_only',
    };
  }

  return null;
}
