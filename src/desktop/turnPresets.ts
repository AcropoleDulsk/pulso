import type { DesktopTurnConfig } from './types';

export type TurnPresetId = 'none' | 'cloudflare' | 'coturn' | 'generic';
export type TurnCredentialMode = 'none' | 'static' | 'secret';
export type CloudflareTurnAuthMode = 'manual' | 'api';

export interface TurnPresetDefinition {
  readonly id: TurnPresetId;
  readonly credentialMode: TurnCredentialMode;
  readonly defaultUrls: readonly string[];
}

export interface TurnPresetDraft {
  urlsText: string;
  username: string;
  credential: string;
  secret: string;
  cloudflareAuthMode?: CloudflareTurnAuthMode;
  cloudflareTurnKeyId?: string;
  cloudflareApiToken?: string;
}

export type TurnPresetDraftMap = Record<TurnPresetId, TurnPresetDraft>;

export const DEFAULT_TURN_PRESET_ID: TurnPresetId = 'none';

export const CLOUDFLARE_TURN_DEFAULT_URLS = [
  'turn:turn.cloudflare.com:3478?transport=udp',
  'turn:turn.cloudflare.com:3478?transport=tcp',
  'turns:turn.cloudflare.com:5349?transport=tcp',
] as const;

export const TURN_PRESETS: readonly TurnPresetDefinition[] = [
  { id: 'none', credentialMode: 'none', defaultUrls: [] },
  { id: 'cloudflare', credentialMode: 'static', defaultUrls: CLOUDFLARE_TURN_DEFAULT_URLS },
  { id: 'coturn', credentialMode: 'secret', defaultUrls: [] },
  { id: 'generic', credentialMode: 'static', defaultUrls: [] },
] as const;

/**
 * Looks up the preset definition by identifier, falling back to `none`.
 */
export function getTurnPresetDefinition(id: TurnPresetId): TurnPresetDefinition {
  return TURN_PRESETS.find((preset) => preset.id === id) ?? TURN_PRESETS[0];
}

/**
 * Creates fresh in-memory preset drafts with zero embedded credentials and
 * editable default URLs where applicable (e.g., Cloudflare Anycast endpoints).
 */
export function createInitialTurnPresetDrafts(): TurnPresetDraftMap {
  return Object.fromEntries(
    TURN_PRESETS.map((preset) => [
      preset.id,
      {
        urlsText: preset.defaultUrls.join(', '),
        username: '',
        credential: '',
        secret: '',
        ...(preset.id === 'cloudflare'
          ? {
              cloudflareAuthMode: 'manual' as const,
              cloudflareTurnKeyId: '',
              cloudflareApiToken: '',
            }
          : {}),
      },
    ]),
  ) as TurnPresetDraftMap;
}

/**
 * Splits comma- or newline-delimited TURN URLs into trimmed non-empty entries.
 */
export function parseTurnUrls(urlsText: string): string[] {
  return urlsText
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Builds a RAM-only `DesktopTurnConfig` scoped strictly to the active preset's
 * compatible credential fields, returning `undefined` when disabled or empty.
 */
export function buildTurnConfigFromPreset(
  presetId: TurnPresetId,
  draft: TurnPresetDraft,
): DesktopTurnConfig | undefined {
  const preset = getTurnPresetDefinition(presetId);
  if (preset.credentialMode === 'none') {
    return undefined;
  }

  const turnUrls = parseTurnUrls(draft.urlsText);
  if (preset.id === 'cloudflare' && draft.cloudflareAuthMode === 'api') {
    const cloudflareTurnKeyId = draft.cloudflareTurnKeyId?.trim() ?? '';
    const cloudflareApiToken = draft.cloudflareApiToken?.trim() ?? '';
    if (turnUrls.length === 0 && !cloudflareTurnKeyId && !cloudflareApiToken) {
      return undefined;
    }
    return {
      ...(turnUrls.length > 0 ? { turnUrls } : {}),
      cloudflareTurnKeyId,
      cloudflareApiToken,
    };
  }

  if (preset.credentialMode === 'secret') {
    const turnSecret = draft.secret.trim();
    if (turnUrls.length === 0 && !turnSecret) {
      return undefined;
    }
    return {
      ...(turnUrls.length > 0 ? { turnUrls } : {}),
      ...(turnSecret ? { turnSecret } : {}),
    };
  }

  const turnUsername = draft.username.trim();
  const turnCredential = draft.credential.trim();
  if (turnUrls.length === 0 && !turnUsername && !turnCredential) {
    return undefined;
  }
  return {
    ...(turnUrls.length > 0 ? { turnUrls } : {}),
    ...(turnUsername ? { turnUsername } : {}),
    ...(turnCredential ? { turnCredential } : {}),
  };
}
