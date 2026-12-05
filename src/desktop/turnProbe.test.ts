import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TURN_PROBE_TIMEOUT_MS,
  generateEphemeralTurnCredentials,
  hasTurnUrlScheme,
  hasValidTurnUrl,
  probeTurnConnectivity,
  validateTurnUrl,
  validateTurnUrls,
  type TurnProbeCandidateLike,
  type TurnProbeDataChannelLike,
  type TurnProbeIceErrorEventLike,
  type TurnProbePeerConnectionLike,
} from './turnProbe';

describe('turnProbe URL validation', () => {
  it('validates RFC 7065 turn: and turns: URLs and rejects unsupported or malformed URLs', () => {
    expect(validateTurnUrl('turn:turn.cloudflare.com:3478?transport=udp')).toBe(true);
    expect(validateTurnUrl('turns:turn.cloudflare.com:5349?transport=tcp')).toBe(true);
    expect(validateTurnUrl('TURN:turn.example.org')).toBe(true);
    expect(validateTurnUrl('turn:[2001:db8::1]:3478?transport=udp')).toBe(true);
    expect(validateTurnUrl('turns:192.0.2.10:5349')).toBe(true);

    expect(validateTurnUrl('')).toBe(false);
    expect(validateTurnUrl('   ')).toBe(false);
    expect(validateTurnUrl('turn:')).toBe(false);
    expect(validateTurnUrl('stun:stun.l.google.com:19302')).toBe(false);
    expect(validateTurnUrl('https://turn.example.com')).toBe(false);
    expect(validateTurnUrl('turn://turn.example.com:3478')).toBe(false);
    expect(validateTurnUrl('turn:user@turn.example.com:3478')).toBe(false);
    expect(validateTurnUrl('turn:turn.example.com:0')).toBe(false);
    expect(validateTurnUrl('turn:turn.example.com:70000')).toBe(false);
    expect(validateTurnUrl('turn:turn.example.com:03478')).toBe(false);
    expect(validateTurnUrl('turn:turn.example.com:3478?transport=sctp')).toBe(false);
    expect(validateTurnUrl('turn:bad..host:3478')).toBe(false);
    expect(validateTurnUrl('turn:turn.example.com/path')).toBe(false);

    expect(hasTurnUrlScheme(['stun:stun.l.google.com:19302'])).toBe(false);
    expect(hasTurnUrlScheme(['turn:'])).toBe(true);
    expect(hasValidTurnUrl(['turn:'])).toBe(false);
    expect(hasValidTurnUrl(['turn:', 'turns:turn.cloudflare.com:5349?transport=tcp'])).toBe(true);

    expect(validateTurnUrls([])).toEqual({ valid: false });
    expect(validateTurnUrls(['turn:turn.example.org:3478', 'stun:bad'])).toEqual({ valid: false });
    expect(
      validateTurnUrls([' turn:turn.example.org:3478 ', 'turns:turn.example.org:5349?transport=tcp']),
    ).toEqual({
      valid: true,
      urls: ['turn:turn.example.org:3478', 'turns:turn.example.org:5349?transport=tcp'],
    });
  });

  it('derives coturn-compatible ephemeral HMAC-SHA1 credentials strictly in RAM', async () => {
    const fixedNow = 1_700_000_000;
    const result = await generateEphemeralTurnCredentials('shared-coturn-secret', {
      ttlSeconds: 300,
      nowSeconds: fixedNow,
      randomTag: 'a1b2c3d4e5f6',
    });

    const expectedUsername = '1700000300:a1b2c3d4e5f6';
    const expectedCredential = createHmac('sha1', 'shared-coturn-secret')
      .update(expectedUsername)
      .digest('base64');

    expect(result).toEqual({
      username: expectedUsername,
      credential: expectedCredential,
    });

    // Random tag path produces <unix_expiry>:<12-hex-chars>
    const randomResult = await generateEphemeralTurnCredentials('another-secret', {
      nowSeconds: fixedNow,
    });
    expect(randomResult.username).toMatch(/^1700000300:[0-9a-f]{12}$/);
    const expectedRandomCred = createHmac('sha1', 'another-secret')
      .update(randomResult.username)
      .digest('base64');
    expect(randomResult.credential).toBe(expectedRandomCred);
  });
});

class FakePeerConnection implements TurnProbePeerConnectionLike {
  iceGatheringState: 'new' | 'gathering' | 'complete' = 'new';
  onicecandidate: ((event: { candidate: TurnProbeCandidateLike | null }) => void) | null = null;
  onicecandidateerror: ((event: TurnProbeIceErrorEventLike) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  closed = false;
  dataChannelClosed = false;
  readonly createdConfigs: Array<{
    iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
    iceTransportPolicy?: string;
  }>;
  private dc: TurnProbeDataChannelLike = {
    close: () => {
      this.dataChannelClosed = true;
    },
  };

  constructor(
    config: {
      iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
      iceTransportPolicy?: string;
    },
    private readonly onOfferSet?: (pc: FakePeerConnection) => void,
  ) {
    this.createdConfigs = [config];
  }

  createDataChannel(): TurnProbeDataChannelLike {
    return this.dc;
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: 'offer', sdp: 'v=0\r\n' };
  }

  async setLocalDescription(): Promise<void> {
    this.iceGatheringState = 'gathering';
    this.onOfferSet?.(this);
  }

  emitCandidate(candidate: TurnProbeCandidateLike | null): void {
    this.onicecandidate?.({ candidate });
  }

  emitIceError(event: TurnProbeIceErrorEventLike): void {
    this.onicecandidateerror?.(event);
  }

  completeGathering(): void {
    this.iceGatheringState = 'complete';
    this.onicegatheringstatechange?.();
    this.onicecandidate?.({ candidate: null });
  }

  close(): void {
    this.closed = true;
  }
}

describe('probeTurnConnectivity', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('uses an 8-10s bounded default timeout and ignores non-relay candidates until a real relay candidate arrives', async () => {
    expect(DEFAULT_TURN_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(8_000);
    expect(DEFAULT_TURN_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(10_000);

    let capturedPc: FakePeerConnection | undefined;
    let clock = 100;

    const resultPromise = probeTurnConnectivity(
      {
        turnUrls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
        turnUsername: 'cf-user',
        turnCredential: 'cf-pass',
      },
      {
        nowMs: () => clock,
        createPeerConnection: (cfg) => {
          capturedPc = new FakePeerConnection(cfg, (pc) => {
            // Host and srflx candidates MUST NOT satisfy the probe
            pc.emitCandidate({
              type: 'host',
              protocol: 'udp',
              candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host',
            });
            pc.emitCandidate({
              type: 'srflx',
              protocol: 'udp',
              candidate: 'candidate:2 1 udp 1686052607 203.0.113.5 50001 typ srflx',
            });
            clock = 148;
            pc.emitCandidate({
              type: 'relay',
              protocol: 'tcp',
              relayProtocol: 'tls',
              url: 'turns:turn.cloudflare.com:5349?transport=tcp',
              candidate: 'candidate:3 1 udp 16777215 198.51.100.10 5349 typ relay raddr 0.0.0.0',
            });
          });
          return capturedPc;
        },
      },
    );

    const result = await resultPromise;
    expect(result).toEqual({
      ok: true,
      protocol: 'TLS',
      latencyMs: 48,
    });
    expect(capturedPc?.createdConfigs[0]).toEqual({
      iceServers: [
        {
          urls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
          username: 'cf-user',
          credential: 'cf-pass',
        },
      ],
      iceTransportPolicy: 'relay',
    });
    expect(capturedPc?.dataChannelClosed).toBe(true);
    expect(capturedPc?.closed).toBe(true);
    expect(capturedPc?.onicecandidate).toBeNull();
    expect(capturedPc?.onicecandidateerror).toBeNull();
    expect(capturedPc?.onicegatheringstatechange).toBeNull();
  });

  it('generates ephemeral HMAC-SHA1 credentials from TURN_SECRET and resolves UDP and TCP relay protocols', async () => {
    let capturedPc: FakePeerConnection | undefined;

    const result = await probeTurnConnectivity(
      {
        turnUrls: ['turn:coturn.example.org:3478?transport=udp'],
        turnSecret: 'coturn-secret-ram',
      },
      {
        createPeerConnection: (cfg) => {
          capturedPc = new FakePeerConnection(cfg, (pc) => {
            pc.emitCandidate({
              type: 'relay',
              protocol: 'udp',
              relayProtocol: 'udp',
              candidate: 'candidate:1 1 udp 16777215 198.51.100.10 3478 typ relay',
            });
          });
          return capturedPc;
        },
      },
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.protocol).toBe('UDP');
    }
    const server = capturedPc?.createdConfigs[0].iceServers?.[0];
    expect(server?.username).toMatch(/^\d+:[0-9a-f]{12}$/);
    expect(server?.credential).toBe(
      createHmac('sha1', 'coturn-secret-ram').update(server!.username!).digest('base64'),
    );

    // Also test TCP inference via url/relayProtocol
    const tcpResult = await probeTurnConnectivity(
      {
        turnUrls: ['turn:coturn.example.org:3478?transport=tcp'],
        turnUsername: 'u',
        turnCredential: 'p',
      },
      {
        createPeerConnection: (cfg) =>
          new FakePeerConnection(cfg, (pc) => {
            pc.emitCandidate({
              type: 'relay',
              url: 'turn:coturn.example.org:3478?transport=tcp',
              candidate: 'candidate:1 1 udp 16777215 198.51.100.10 3478 typ relay',
            });
          }),
      },
    );
    expect(tcpResult.ok).toBe(true);
    if (tcpResult.ok) {
      expect(tcpResult.protocol).toBe('TCP');
    }
  });

  it('rejects malformed or unsupported URLs without creating RTCPeerConnection', async () => {
    const createPc = vi.fn();
    const res1 = await probeTurnConnectivity(
      { turnUrls: ['stun:stun.l.google.com:19302'], turnUsername: 'u', turnCredential: 'p' },
      { createPeerConnection: createPc },
    );
    const res2 = await probeTurnConnectivity(
      { turnUrls: ['turn://bad.example.org:3478'], turnUsername: 'u', turnCredential: 'p' },
      { createPeerConnection: createPc },
    );

    expect(res1).toEqual({ ok: false, code: 'invalid_url' });
    expect(res2).toEqual({ ok: false, code: 'invalid_url' });
    expect(createPc).not.toHaveBeenCalled();
  });

  it('returns auth_failed when credentials are missing or rejected by TURN server (401/403/438)', async () => {
    const createPc = vi.fn();
    const missingCreds = await probeTurnConnectivity(
      { turnUrls: ['turn:turn.example.org:3478?transport=udp'] },
      { createPeerConnection: createPc },
    );
    expect(missingCreds).toEqual({ ok: false, code: 'auth_failed' });
    expect(createPc).not.toHaveBeenCalled();

    let capturedPc: FakePeerConnection | undefined;
    const rejected = await probeTurnConnectivity(
      {
        turnUrls: ['turn:turn.example.org:3478?transport=udp'],
        turnUsername: 'bad',
        turnCredential: 'wrong',
      },
      {
        createPeerConnection: (cfg) => {
          capturedPc = new FakePeerConnection(cfg, (pc) => {
            pc.emitIceError({ errorCode: 401, errorText: 'Unauthorized' });
            pc.completeGathering();
          });
          return capturedPc;
        },
      },
    );

    expect(rejected).toEqual({ ok: false, code: 'auth_failed' });
    expect(capturedPc?.closed).toBe(true);
    expect(capturedPc?.dataChannelClosed).toBe(true);
  });

  it('does not abort early on a single URL 401 if a fallback URL allocates a relay candidate', async () => {
    const res = await probeTurnConnectivity(
      {
        turnUrls: [
          'turn:primary.example.org:3478?transport=udp',
          'turns:backup.example.org:5349?transport=tcp',
        ],
        turnUsername: 'u',
        turnCredential: 'p',
      },
      {
        createPeerConnection: (cfg) =>
          new FakePeerConnection(cfg, (pc) => {
            pc.emitIceError({ errorCode: 401, errorText: 'Unauthorized' });
            pc.emitCandidate({
              type: 'relay',
              relayProtocol: 'tls',
              candidate: 'candidate:4 1 udp 16777215 198.51.100.20 5349 typ relay',
            });
          }),
      },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.protocol).toBe('TLS');
    }
  });

  it('returns timeout_or_blocked when timeout expires without relay and performs symmetric cleanup', async () => {
    vi.useFakeTimers();
    let capturedPc: FakePeerConnection | undefined;

    const promise = probeTurnConnectivity(
      {
        turnUrls: ['turn:blocked.example.org:3478?transport=udp'],
        turnUsername: 'u',
        turnCredential: 'p',
      },
      {
        createPeerConnection: (cfg) => {
          capturedPc = new FakePeerConnection(cfg);
          return capturedPc;
        },
      },
    );

    await vi.advanceTimersByTimeAsync(DEFAULT_TURN_PROBE_TIMEOUT_MS);
    const res = await promise;
    expect(res).toEqual({ ok: false, code: 'timeout_or_blocked' });
    expect(capturedPc?.closed).toBe(true);
    expect(capturedPc?.dataChannelClosed).toBe(true);
  });

  it('cancels cleanly via AbortSignal and cleans up resources', async () => {
    const controller = new AbortController();
    let capturedPc: FakePeerConnection | undefined;

    const promise = probeTurnConnectivity(
      {
        turnUrls: ['turn:slow.example.org:3478?transport=udp'],
        turnUsername: 'u',
        turnCredential: 'p',
      },
      {
        signal: controller.signal,
        createPeerConnection: (cfg) => {
          capturedPc = new FakePeerConnection(cfg);
          return capturedPc;
        },
      },
    );

    await vi.waitFor(() => {
      expect(capturedPc).toBeDefined();
    });
    controller.abort();

    const res = await promise;
    expect(res).toEqual({ ok: false, code: 'cancelled' });
    expect(capturedPc?.closed).toBe(true);
    expect(capturedPc?.dataChannelClosed).toBe(true);
  });

  it('returns unavailable when RTCPeerConnection is missing', async () => {
    const prev = globalThis.RTCPeerConnection;
    // @ts-expect-error simulating missing RTCPeerConnection in test
    delete globalThis.RTCPeerConnection;
    try {
      const res = await probeTurnConnectivity({
        turnUrls: ['turn:turn.example.org:3478?transport=udp'],
        turnUsername: 'u',
        turnCredential: 'p',
      });
      expect(res).toEqual({ ok: false, code: 'unavailable' });
    } finally {
      globalThis.RTCPeerConnection = prev;
    }
  });

  it('performs two-step Cloudflare probe: validates RAM inputs, fetches ephemeral credentials, then allocates relay candidate', async () => {
    // Invalid Key ID or Token fails in RAM before resolver or RTCPeerConnection
    const resolverSpy = vi.fn();
    const pcSpy = vi.fn();

    expect(
      await probeTurnConnectivity(
        {
          turnUrls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
          cloudflareTurnKeyId: '../bad',
          cloudflareApiToken: 'tok',
        },
        {
          resolveCloudflareCredentials: resolverSpy,
          createPeerConnection: pcSpy,
        },
      ),
    ).toEqual({ ok: false, code: 'cloudflare_invalid_credentials' });
    expect(resolverSpy).not.toHaveBeenCalled();
    expect(pcSpy).not.toHaveBeenCalled();

    // Invalid custom URL fails before calling Cloudflare resolver
    expect(
      await probeTurnConnectivity(
        {
          turnUrls: ['https://not-turn.example'],
          cloudflareTurnKeyId: 'valid_key',
          cloudflareApiToken: 'valid_tok',
        },
        {
          resolveCloudflareCredentials: resolverSpy,
          createPeerConnection: pcSpy,
        },
      ),
    ).toEqual({ ok: false, code: 'invalid_url' });
    expect(resolverSpy).not.toHaveBeenCalled();

    // Cloudflare API error stops before creating RTCPeerConnection
    const failResolver = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'cloudflare_invalid_credentials' })
      .mockResolvedValueOnce({ ok: false, code: 'cloudflare_network_error' });

    expect(
      await probeTurnConnectivity(
        {
          cloudflareTurnKeyId: 'valid_key',
          cloudflareApiToken: 'wrong_tok',
        },
        {
          resolveCloudflareCredentials: failResolver,
          createPeerConnection: pcSpy,
        },
      ),
    ).toEqual({ ok: false, code: 'cloudflare_invalid_credentials' });

    expect(
      await probeTurnConnectivity(
        {
          cloudflareTurnKeyId: 'valid_key',
          cloudflareApiToken: 'valid_tok',
        },
        {
          resolveCloudflareCredentials: failResolver,
          createPeerConnection: pcSpy,
        },
      ),
    ).toEqual({ ok: false, code: 'cloudflare_network_error' });
    expect(pcSpy).not.toHaveBeenCalled();

    // Successful Step 1 (API) -> Step 2 (WebRTC relay allocation using API-returned URLs)
    let capturedPc: FakePeerConnection | undefined;
    let now = 200;
    const okResolver = vi.fn().mockResolvedValue({
      ok: true,
      urls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
      username: 'cf-ephem-user',
      credential: 'cf-ephem-cred',
    });

    const successResult = await probeTurnConnectivity(
      {
        cloudflareTurnKeyId: 'valid_key',
        cloudflareApiToken: 'valid_tok',
      },
      {
        nowMs: () => now,
        resolveCloudflareCredentials: okResolver,
        createPeerConnection: (cfg) => {
          capturedPc = new FakePeerConnection(cfg, (pc) => {
            queueMicrotask(() => {
              now = 238;
              pc.emitCandidate({
                type: 'relay',
                relayProtocol: 'tls',
                url: 'turns:turn.cloudflare.com:5349?transport=tcp',
              });
            });
          });
          return capturedPc;
        },
      },
    );

    expect(okResolver).toHaveBeenCalledTimes(1);
    expect(capturedPc?.createdConfigs[0]).toEqual({
      iceServers: [
        {
          urls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
          username: 'cf-ephem-user',
          credential: 'cf-ephem-cred',
        },
      ],
      iceTransportPolicy: 'relay',
    });
    expect(successResult).toEqual({ ok: true, protocol: 'TLS', latencyMs: 38 });
    expect(capturedPc?.closed).toBe(true);

    // Abort during Step 1 cancels cleanly without starting Step 2
    const controller = new AbortController();
    const slowResolver = vi.fn(
      (_cfg: unknown, signal?: AbortSignal) =>
        new Promise<{ ok: false; code: 'cancelled' }>((resolve) => {
          signal?.addEventListener('abort', () => resolve({ ok: false, code: 'cancelled' }), {
            once: true,
          });
        }),
    );
    const abortPromise = probeTurnConnectivity(
      {
        cloudflareTurnKeyId: 'valid_key',
        cloudflareApiToken: 'valid_tok',
      },
      {
        signal: controller.signal,
        resolveCloudflareCredentials: slowResolver,
        createPeerConnection: pcSpy,
      },
    );
    controller.abort();
    await expect(abortPromise).resolves.toEqual({ ok: false, code: 'cancelled' });
    expect(pcSpy).not.toHaveBeenCalled();
  });
});
