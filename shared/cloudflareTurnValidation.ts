export type CloudflareTurnErrorCode =
  | 'cloudflare_invalid_credentials'
  | 'cloudflare_network_error'
  | 'cancelled'
  | 'unavailable';

export type CloudflareTurnResolveResult =
  | {
      ok: true;
      urls: string[];
      username: string;
      credential: string;
    }
  | {
      ok: false;
      code: CloudflareTurnErrorCode;
    };

export interface CloudflareTurnCredentialsInput {
  turnKeyId?: string;
  apiToken?: string;
  ttlSeconds?: number;
}

export type CloudflareTurnValidationResult =
  | {
      valid: true;
      turnKeyId: string;
      apiToken: string;
    }
  | {
      valid: false;
      code: 'cloudflare_invalid_credentials';
    };

const CLOUDFLARE_TURN_KEY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const UNSAFE_TOKEN_CHAR_PATTERN = /[\s\u0000-\u001f\u007f]/;
const MAX_CLOUDFLARE_API_TOKEN_LENGTH = 4096;

/**
 * Validates Cloudflare Realtime TURN Key ID and API Token strictly in RAM,
 * preventing path-injection, CRLF/header-injection, or empty inputs before any API call.
 */
export function validateCloudflareTurnInput(
  turnKeyId: string | undefined,
  apiToken: string | undefined,
): CloudflareTurnValidationResult {
  const trimmedKeyId = typeof turnKeyId === 'string' ? turnKeyId.trim() : '';
  const trimmedToken = typeof apiToken === 'string' ? apiToken.trim() : '';

  if (!CLOUDFLARE_TURN_KEY_ID_PATTERN.test(trimmedKeyId)) {
    return { valid: false, code: 'cloudflare_invalid_credentials' };
  }

  if (
    !trimmedToken ||
    trimmedToken.length > MAX_CLOUDFLARE_API_TOKEN_LENGTH ||
    UNSAFE_TOKEN_CHAR_PATTERN.test(trimmedToken)
  ) {
    return { valid: false, code: 'cloudflare_invalid_credentials' };
  }

  return {
    valid: true,
    turnKeyId: trimmedKeyId,
    apiToken: trimmedToken,
  };
}
