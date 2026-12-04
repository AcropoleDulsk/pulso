import { afterEach, describe, expect, it, vi } from 'vitest';
import { compareSemver, createTauriDesktopBridge } from './tauriBridge';

describe('tauriBridge', () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    vi.restoreAllMocks();
  });

  it('compares semver strings accurately', () => {
    expect(compareSemver('0.2.0', '0.1.0')).toBe(1);
    expect(compareSemver('v1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('0.1.0', '0.1.1')).toBe(-1);
  });

  it('blocks manual update fetch in Tor flavor and forwards commands to Tauri IPC', async () => {
    const invokeMock = vi.fn().mockImplementation(async (cmd: string) => {
      if (cmd === 'get_flavor_info') {
        return { flavor: 'tor', appVersion: '0.1.0', torVersion: '16.0' };
      }
      return undefined;
    });
    const listenMock = vi.fn().mockResolvedValue(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    (window as unknown as Record<string, unknown>).__TAURI__ = {
      core: { invoke: invokeMock },
      event: { listen: listenMock },
    };

    const bridge = createTauriDesktopBridge();
    const info = await bridge.getFlavorInfo();
    expect(info.flavor).toBe('tor');

    const updateResult = await bridge.checkUpdatesManual?.();
    expect(updateResult).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    await bridge.startTorInstance({ bridgeMode: 'snowflake' });
    expect(invokeMock).toHaveBeenCalledWith('start_tor_instance', {
      bridgeMode: 'snowflake',
      customBridges: null,
    });

    await bridge.openInBrowser('http://127.0.0.1:41000');
    expect(invokeMock).toHaveBeenCalledWith('open_in_browser', {
      url: 'http://127.0.0.1:41000',
    });
  });

  it('refuses TURN connectivity probe in Tor flavor without creating RTCPeerConnection and delegates in Local flavor', async () => {
    const rtcSpy = vi.fn();
    const prevRtc = globalThis.RTCPeerConnection;
    globalThis.RTCPeerConnection = rtcSpy as unknown as typeof RTCPeerConnection;

    try {
      const invokeTor = vi.fn().mockResolvedValue({
        flavor: 'tor',
        appVersion: '0.1.0',
        torVersion: '16.0',
      });
      (window as unknown as Record<string, unknown>).__TAURI__ = {
        core: { invoke: invokeTor },
        event: { listen: vi.fn().mockResolvedValue(() => {}) },
      };

      const torBridge = createTauriDesktopBridge();
      const torProbe = await torBridge.probeTurnConnectivity?.({
        turnUrls: ['turn:turn.cloudflare.com:3478?transport=udp'],
        turnUsername: 'u',
        turnCredential: 'p',
      });
      expect(torProbe).toEqual({ ok: false, code: 'unavailable' });
      expect(rtcSpy).not.toHaveBeenCalled();

      const invokeLocal = vi.fn().mockResolvedValue({
        flavor: 'local',
        appVersion: '0.1.0',
      });
      (window as unknown as Record<string, unknown>).__TAURI__ = {
        core: { invoke: invokeLocal },
        event: { listen: vi.fn().mockResolvedValue(() => {}) },
      };

      const localBridge = createTauriDesktopBridge();
      const localInvalid = await localBridge.probeTurnConnectivity?.({
        turnUrls: ['stun:stun.l.google.com:19302'],
        turnUsername: 'u',
        turnCredential: 'p',
      });
      expect(localInvalid).toEqual({ ok: false, code: 'invalid_url' });
      expect(rtcSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.RTCPeerConnection = prevRtc;
    }
  });

  it('blocks Cloudflare TURN IPC resolution in Tor flavor and delegates via Tauri IPC (never fetch) in Local flavor', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const prevRtc = globalThis.RTCPeerConnection;
    const capturedIceServers: unknown[] = [];

    class MockRtc {
      iceGatheringState = 'new';
      onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
      onicecandidateerror: ((event: unknown) => void) | null = null;
      onicegatheringstatechange: (() => void) | null = null;
      constructor(cfg: { iceServers?: unknown }) {
        capturedIceServers.push(cfg.iceServers);
      }
      createDataChannel() {
        return { close: () => {} };
      }
      async createOffer() {
        return { type: 'offer', sdp: 'v=0\r\n' };
      }
      async setLocalDescription() {
        queueMicrotask(() => {
          this.onicecandidate?.({
            candidate: {
              type: 'relay',
              relayProtocol: 'tls',
              url: 'turns:turn.cloudflare.com:5349?transport=tcp',
            },
          });
        });
      }
      close() {}
    }

    globalThis.RTCPeerConnection = MockRtc as unknown as typeof RTCPeerConnection;

    try {
      const invokeTor = vi.fn().mockResolvedValue({
        flavor: 'tor',
        appVersion: '0.1.3',
        torVersion: '16.0',
      });
      (window as unknown as Record<string, unknown>).__TAURI__ = {
        core: { invoke: invokeTor },
        event: { listen: vi.fn().mockResolvedValue(() => {}) },
      };

      const torBridge = createTauriDesktopBridge();
      const torRes = await torBridge.probeTurnConnectivity?.({
        turnUrls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
        cloudflareTurnKeyId: 'key-123',
        cloudflareApiToken: 'tok-456',
      });
      expect(torRes).toEqual({ ok: false, code: 'unavailable' });
      expect(invokeTor).not.toHaveBeenCalledWith(
        'resolve_cloudflare_turn_credentials',
        expect.anything(),
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(capturedIceServers).toHaveLength(0);

      const invokeLocal = vi.fn().mockImplementation(async (cmd: string) => {
        if (cmd === 'get_flavor_info') {
          return { flavor: 'local', appVersion: '0.1.3' };
        }
        if (cmd === 'resolve_cloudflare_turn_credentials') {
          return {
            ok: true,
            urls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
            username: 'cf-ephemeral-u',
            credential: 'cf-ephemeral-c',
          };
        }
        return undefined;
      });
      (window as unknown as Record<string, unknown>).__TAURI__ = {
        core: { invoke: invokeLocal },
        event: { listen: vi.fn().mockResolvedValue(() => {}) },
      };

      const localBridge = createTauriDesktopBridge();
      const localRes = await localBridge.probeTurnConnectivity?.({
        cloudflareTurnKeyId: 'key-123',
        cloudflareApiToken: 'tok-456',
      });
      expect(localRes).toMatchObject({ ok: true, protocol: 'TLS' });
      expect(invokeLocal).toHaveBeenCalledWith('resolve_cloudflare_turn_credentials', {
        turnConfig: {
          cloudflareTurnKeyId: 'key-123',
          cloudflareApiToken: 'tok-456',
          turnTtlSeconds: 300,
        },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(capturedIceServers).toEqual([
        [
          {
            urls: ['turns:turn.cloudflare.com:5349?transport=tcp'],
            username: 'cf-ephemeral-u',
            credential: 'cf-ephemeral-c',
          },
        ],
      ]);
    } finally {
      globalThis.RTCPeerConnection = prevRtc;
    }
  });
});
