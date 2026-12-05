// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { validateCloudflareTurnInput } from '../shared/cloudflareTurnValidation';
import {
  CLOUDFLARE_TURN_API_ORIGIN,
  DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS,
  MAX_CLOUDFLARE_TURN_TTL_SECONDS,
  MIN_CLOUDFLARE_TURN_TTL_SECONDS,
  clampCloudflareTurnTtl,
  requestCloudflareTurnCredentials,
} from './cloudflareTurn';

describe('shared/cloudflareTurnValidation & server/cloudflareTurn', () => {
  it('validates TURN Key ID and API Token in RAM and rejects unsafe or empty inputs without network calls', async () => {
    expect(validateCloudflareTurnInput('  key_123-ABC  ', '  tok_secret_value  ')).toEqual({
      valid: true,
      turnKeyId: 'key_123-ABC',
      apiToken: 'tok_secret_value',
    });

    expect(validateCloudflareTurnInput('', 'tok')).toEqual({
      valid: false,
      code: 'cloudflare_invalid_credentials',
    });
    expect(validateCloudflareTurnInput('key/../../admin', 'tok')).toEqual({
      valid: false,
      code: 'cloudflare_invalid_credentials',
    });
    expect(validateCloudflareTurnInput('key?foo=bar', 'tok')).toEqual({
      valid: false,
      code: 'cloudflare_invalid_credentials',
    });
    expect(validateCloudflareTurnInput('key123', 'tok\r\nX-Injected: 1')).toEqual({
      valid: false,
      code: 'cloudflare_invalid_credentials',
    });
    expect(validateCloudflareTurnInput('key123', 'tok with spaces')).toEqual({
      valid: false,
      code: 'cloudflare_invalid_credentials',
    });

    const fetchSpy = vi.fn();
    const invalidResult = await requestCloudflareTurnCredentials(
      { turnKeyId: '../bad', apiToken: 'secret-token-never-leaked' },
      { fetchFn: fetchSpy as unknown as typeof fetch },
    );

    expect(invalidResult).toEqual({
      ok: false,
      code: 'cloudflare_invalid_credentials',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(invalidResult)).not.toContain('secret-token-never-leaked');
  });

  it('clamps TTL into [60, 86400] seconds with finite positive fallback', () => {
    expect(clampCloudflareTurnTtl(undefined)).toBe(DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS);
    expect(clampCloudflareTurnTtl(Number.NaN)).toBe(DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS);
    expect(clampCloudflareTurnTtl(0)).toBe(DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS);
    expect(clampCloudflareTurnTtl(-5)).toBe(DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS);
    expect(clampCloudflareTurnTtl(10)).toBe(MIN_CLOUDFLARE_TURN_TTL_SECONDS);
    expect(clampCloudflareTurnTtl(300.9)).toBe(300);
    expect(clampCloudflareTurnTtl(999_999)).toBe(MAX_CLOUDFLARE_TURN_TTL_SECONDS);
  });

  it('requests ephemeral credentials from Cloudflare Realtime TURN API and filters TURN URLs', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        iceServers: [
          {
            urls: ['stun:stun.cloudflare.com:3478'],
          },
          {
            urls: [
              'stun:stun.cloudflare.com:3478',
              ' turn:turn.cloudflare.com:3478?transport=udp ',
              'turn:turn.cloudflare.com:3478?transport=tcp',
              'turns:turn.cloudflare.com:5349?transport=tcp',
              'https://evil.example/not-turn',
            ],
            username: 'ephemeral-cf-user',
            credential: 'ephemeral-cf-cred',
          },
        ],
      }),
    });

    const result = await requestCloudflareTurnCredentials(
      {
        turnKeyId: '2b9c5ee75e3a45f034f2a9d688661035',
        apiToken: 'cf-api-token-xyz',
        ttlSeconds: 300,
      },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${CLOUDFLARE_TURN_API_ORIGIN}/v1/turn/keys/2b9c5ee75e3a45f034f2a9d688661035/credentials/generate-ice-servers`,
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer cf-api-token-xyz',
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ ttl: 300 }),
        signal: expect.any(AbortSignal),
      }),
    );

    expect(result).toEqual({
      ok: true,
      urls: [
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turn:turn.cloudflare.com:3478?transport=tcp',
        'turns:turn.cloudflare.com:5349?transport=tcp',
      ],
      username: 'ephemeral-cf-user',
      credential: 'ephemeral-cf-cred',
      ttlSeconds: 300,
    });
  });

  it('supports single-object iceServers response format', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        iceServers: {
          urls: 'turns:turn.cloudflare.com:5349?transport=tcp',
          username: 'single-user',
          credential: 'single-cred',
        },
      }),
    });

    const result = await requestCloudflareTurnCredentials(
      { turnKeyId: 'key_single', apiToken: 'tok_single' },
      { fetchFn: fetchMock as unknown as typeof fetch },
    );

    expect(result).toEqual({
      ok: true,
      urls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
      username: 'single-user',
      credential: 'single-cred',
      ttlSeconds: DEFAULT_CLOUDFLARE_TURN_TTL_SECONDS,
    });
  });

  it('maps 400/401/403/404 to cloudflare_invalid_credentials and 5xx/429/network/malformed JSON to cloudflare_network_error without leaking secrets', async () => {
    for (const status of [400, 401, 403, 404]) {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status });
      const res = await requestCloudflareTurnCredentials(
        { turnKeyId: 'key-secret-id', apiToken: 'api-secret-tok' },
        { fetchFn: fetchMock as unknown as typeof fetch },
      );
      expect(res).toEqual({ ok: false, code: 'cloudflare_invalid_credentials' });
      expect(JSON.stringify(res)).not.toContain('key-secret-id');
      expect(JSON.stringify(res)).not.toContain('api-secret-tok');
    }

    for (const status of [429, 500, 502, 503]) {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status });
      const res = await requestCloudflareTurnCredentials(
        { turnKeyId: 'key-secret-id', apiToken: 'api-secret-tok' },
        { fetchFn: fetchMock as unknown as typeof fetch },
      );
      expect(res).toEqual({ ok: false, code: 'cloudflare_network_error' });
    }

    const rejectingFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED api-secret-tok'));
    const netErr = await requestCloudflareTurnCredentials(
      { turnKeyId: 'key-secret-id', apiToken: 'api-secret-tok' },
      { fetchFn: rejectingFetch as unknown as typeof fetch },
    );
    expect(netErr).toEqual({ ok: false, code: 'cloudflare_network_error' });
    expect(JSON.stringify(netErr)).not.toContain('api-secret-tok');

    const malformedJsonFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] }),
    });
    expect(
      await requestCloudflareTurnCredentials(
        { turnKeyId: 'key-secret-id', apiToken: 'api-secret-tok' },
        { fetchFn: malformedJsonFetch as unknown as typeof fetch },
      ),
    ).toEqual({ ok: false, code: 'cloudflare_network_error' });
  });

  it('handles external AbortSignal cancellation and internal timeout cleanly', async () => {
    const controller = new AbortController();
    const pendingFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );

    const promise = requestCloudflareTurnCredentials(
      { turnKeyId: 'key1', apiToken: 'tok1' },
      { fetchFn: pendingFetch as unknown as typeof fetch, signal: controller.signal },
    );
    controller.abort();
    await expect(promise).resolves.toEqual({ ok: false, code: 'cancelled' });

    // Pre-aborted signal returns cancelled without calling fetch
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const fetchSpy = vi.fn();
    await expect(
      requestCloudflareTurnCredentials(
        { turnKeyId: 'key1', apiToken: 'tok1' },
        { fetchFn: fetchSpy as unknown as typeof fetch, signal: alreadyAborted.signal },
      ),
    ).resolves.toEqual({ ok: false, code: 'cancelled' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Internal timeout maps to cloudflare_network_error
    const slowFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Timed out', 'AbortError')),
            { once: true },
          );
        }),
    );
    await expect(
      requestCloudflareTurnCredentials(
        { turnKeyId: 'key1', apiToken: 'tok1' },
        { fetchFn: slowFetch as unknown as typeof fetch, timeoutMs: 15 },
      ),
    ).resolves.toEqual({ ok: false, code: 'cloudflare_network_error' });
  });
});
