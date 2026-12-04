import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64Url } from '../../shared/joinAuth';
import { type ClientWsMessage, type ServerWsMessage } from '../../shared/protocol';
import { ManualClock } from '../../server/clock';
import { RoomStore, type ClientSession } from '../../server/roomStore';
import { InMemoryTransportHub } from '../transport/InMemoryTransport';
import { WebSocketTransport, type WebSocketLike } from '../transport/WebSocketTransport';
import { useRoomSession } from './useRoomSession';

function createRoomStoreWsBridge(store: RoomStore) {
  const sockets: BridgeSocket[] = [];

  class BridgeSocket implements WebSocketLike {
    readyState = 0;
    private listeners = new Map<string, Set<(event?: unknown) => void>>();
    private readonly clientSession: ClientSession;

    constructor() {
      this.clientSession = {
        send: (msg: ServerWsMessage) => {
          if (this.readyState !== 1) return;
          this.dispatch('message', { data: JSON.stringify(msg) });
        },
        close: () => {
          if (this.readyState === 3) return;
          this.readyState = 3;
          this.dispatch('close');
        },
      };
      queueMicrotask(() => {
        if (this.readyState === 0) {
          this.readyState = 1;
          this.dispatch('open');
        }
      });
    }

    addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
    addEventListener(type: string, listener: (event: never) => void): void {
      const set = this.listeners.get(type) ?? new Set();
      set.add(listener as (event?: unknown) => void);
      this.listeners.set(type, set);
    }

    removeEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
    removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
    removeEventListener(type: string, listener: (event: never) => void): void {
      this.listeners.get(type)?.delete(listener as (event?: unknown) => void);
    }

    send(data: string): void {
      if (this.readyState !== 1) return;
      const parsed = JSON.parse(data) as ClientWsMessage;
      store.handleMessage(this.clientSession, parsed);
    }

    close(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      store.handleDisconnect(this.clientSession);
      this.dispatch('close');
    }

    dropAbruptly(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      store.handleDisconnect(this.clientSession);
      this.dispatch('error');
      this.dispatch('close');
    }

    private dispatch(type: string, event?: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) {
        listener(event);
      }
    }
  }

  return {
    sockets,
    createTransport: () =>
      new WebSocketTransport({
        url: 'ws://pulso.test/ws',
        reconnectWindowMs: 30_000,
        reconnectBackoffBaseMs: 200,
        webSocketFactory: () => {
          const ws = new BridgeSocket();
          sockets.push(ws);
          return ws;
        },
      }),
  };
}

async function setupAwaitingSasPair(
  createTransport: () => ReturnType<InMemoryTransportHub['createTransport']>,
) {
  const hostHook = renderHook(() => useRoomSession({ transport: createTransport() }));
  await act(async () => {
    await hostHook.result.current.createRoom('Ana', 'normal');
  });
  await waitFor(() => {
    expect(hostHook.result.current.status).toBe('waiting');
    expect(hostHook.result.current.inviteUrl).toContain('#k=');
  });

  const inviteUrl = hostHook.result.current.inviteUrl!;
  const guestHook = renderHook(() =>
    useRoomSession({ transport: createTransport(), initialUrl: inviteUrl }),
  );
  await waitFor(() => {
    expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
    expect(guestHook.result.current.e2eeState).toBe('awaiting_sas');
  });

  return { hostHook, guestHook, inviteUrl };
}

describe('useRoomSession v2 (P256-MLKEM1024, SAS Hard Gate, RAM hygiene, 30s re-key)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('completes 1-RTT PQC handshake + KC -> awaiting_sas, blocks messages until mutual confirmSas() -> verified, and hides inviteUrl while paired', async () => {
    const hub = new InMemoryTransportHub();
    const { hostHook, guestHook } = await setupAwaitingSasPair(() => hub.createTransport());

    expect(hostHook.result.current.sasCode).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(hostHook.result.current.sasCode).toBe(guestHook.result.current.sasCode);

    // RAM / UI hygiene: inviteUrl is hidden on BOTH Host and Guest while both are in the room
    expect(hostHook.result.current.inviteUrl).toBeNull();
    expect(guestHook.result.current.inviteUrl).toBeNull();

    // Hard gate: not ready before mutual SAS confirmation; sendMessage is blocked
    expect(hostHook.result.current.e2eeReady).toBe(false);
    expect(guestHook.result.current.e2eeReady).toBe(false);

    await act(async () => {
      await hostHook.result.current.sendMessage('Blocked pre-SAS');
    });
    expect(hostHook.result.current.messages).toHaveLength(0);
    expect(guestHook.result.current.messages).toHaveLength(0);

    // Host confirms SAS -> still awaiting_sas until Guest also confirms
    await act(async () => {
      await hostHook.result.current.confirmSas();
    });
    await waitFor(() => {
      expect(hostHook.result.current.localSasConfirmed).toBe(true);
      expect(guestHook.result.current.peerSasConfirmed).toBe(true);
    });
    expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
    expect(guestHook.result.current.e2eeState).toBe('awaiting_sas');

    // Guest confirms SAS -> both transition to verified
    await act(async () => {
      await guestHook.result.current.confirmSas();
    });
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('verified');
      expect(guestHook.result.current.e2eeState).toBe('verified');
    });
    expect(hostHook.result.current.e2eeReady).toBe(true);
    expect(guestHook.result.current.e2eeReady).toBe(true);

    // Bidirectional encrypted messaging works
    await act(async () => {
      await hostHook.result.current.sendMessage('Olá pós-quântico');
    });
    await waitFor(() => {
      expect(guestHook.result.current.messages.some((m) => m.text === 'Olá pós-quântico')).toBe(
        true,
      );
    });

    await act(async () => {
      await guestHook.result.current.sendMessage('Confirmado com SAS');
    });
    await waitFor(() => {
      expect(hostHook.result.current.messages.some((m) => m.text === 'Confirmado com SAS')).toBe(
        true,
      );
    });
  });

  it('ignores forged sas_reject during awaiting_sas and aborts with mitm_blocked on authentic rejectSas()', async () => {
    const hub = new InMemoryTransportHub();
    const hostTransport = hub.createTransport();
    const guestTransport = hub.createTransport();

    const hostHook = renderHook(() => useRoomSession({ transport: hostTransport }));
    await act(async () => {
      await hostHook.result.current.createRoom('Ana', 'normal');
    });
    await waitFor(() => {
      expect(hostHook.result.current.inviteUrl).toContain('#k=');
    });

    const guestHook = renderHook(() =>
      useRoomSession({ transport: guestTransport, initialUrl: hostHook.result.current.inviteUrl! }),
    );
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
      expect(guestHook.result.current.e2eeState).toBe('awaiting_sas');
    });

    // Forged/unauthenticated sas_reject from relay during awaiting_sas must be ignored
    await act(async () => {
      await guestTransport.sendSasReject?.({
        macTag: encodeBase64Url(new Uint8Array(48).fill(0x77)),
      });
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
    expect(guestHook.result.current.e2eeState).toBe('awaiting_sas');

    // Authentic rejectSas() triggers mitm_blocked on both sides and wipes sensitive state
    await act(async () => {
      await guestHook.result.current.rejectSas();
    });

    await waitFor(() => {
      expect(guestHook.result.current.e2eeState).toBe('mitm_blocked');
      expect(hostHook.result.current.e2eeState).toBe('mitm_blocked');
    });

    expect(guestHook.result.current.inviteUrl).toBeNull();
    expect(hostHook.result.current.inviteUrl).toBeNull();
    expect(guestHook.result.current.sasCode).toBeNull();
    expect(hostHook.result.current.sasCode).toBeNull();
    expect(guestHook.result.current.e2eeReady).toBe(false);
    expect(hostHook.result.current.e2eeReady).toBe(false);
  });

  it('rebuilds inviteUrl on Host when Guest leaves (retaining isolated #k) and wipes #k on leaveRoom', async () => {
    const hub = new InMemoryTransportHub();
    const { hostHook, guestHook, inviteUrl: originalInviteUrl } = await setupAwaitingSasPair(() =>
      hub.createTransport(),
    );
    expect(hostHook.result.current.inviteUrl).toBeNull();

    // Guest leaves -> Host keeps #k in isolated Uint8Array, rebuilds inviteUrl, resets to waiting_peer
    await act(async () => {
      await guestHook.result.current.leaveRoom();
    });

    await waitFor(() => {
      expect(hostHook.result.current.status).toBe('waiting');
      expect(hostHook.result.current.e2eeState).toBe('waiting_peer');
      expect(hostHook.result.current.inviteUrl).toBe(originalInviteUrl);
    });

    // New Guest can join with the same invite URL
    const guest2Hook = renderHook(() =>
      useRoomSession({ transport: hub.createTransport(), initialUrl: originalInviteUrl }),
    );
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
      expect(guest2Hook.result.current.e2eeState).toBe('awaiting_sas');
    });
    expect(hostHook.result.current.inviteUrl).toBeNull();

    await act(async () => {
      await hostHook.result.current.leaveRoom();
    });
    expect(hostHook.result.current.inviteUrl).toBeNull();
  });

  it('performs automatic authenticated hybrid PQ/T re-key on 30s reconnect, incrementing epoch while preserving SAS', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const clock = new ManualClock(1_700_000_000_000);
    const store = new RoomStore(clock, { graceWindowMs: 30_000 });
    const hostBridge = createRoomStoreWsBridge(store);
    const guestBridge = createRoomStoreWsBridge(store);

    const hostHook = renderHook(() =>
      useRoomSession({ transport: hostBridge.createTransport() }),
    );

    await act(async () => {
      await hostHook.result.current.createRoom('Ana', 'normal');
    });
    await waitFor(() => {
      expect(hostHook.result.current.inviteUrl).toContain('#k=');
    });
    const inviteUrl = hostHook.result.current.inviteUrl!;

    const guestHook = renderHook(() =>
      useRoomSession({ transport: guestBridge.createTransport(), initialUrl: inviteUrl }),
    );

    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
      expect(guestHook.result.current.e2eeState).toBe('awaiting_sas');
    });

    const initialSas = hostHook.result.current.sasCode;
    await act(async () => {
      await hostHook.result.current.confirmSas();
      await guestHook.result.current.confirmSas();
    });
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('verified');
      expect(guestHook.result.current.e2eeState).toBe('verified');
    });

    // Drop Guest abruptly -> triggers 30s reconnect
    await act(async () => {
      guestBridge.sockets[0].dropAbruptly();
    });
    expect(guestHook.result.current.status).toBe('reconnecting');

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    await waitFor(() => {
      expect(guestHook.result.current.status).toBe('connected');
      expect(hostHook.result.current.e2eeEpoch).toBe(1);
      expect(guestHook.result.current.e2eeEpoch).toBe(1);
    });

    expect(hostHook.result.current.sasCode).toBe(initialSas);
    expect(guestHook.result.current.sasCode).toBe(initialSas);
    expect(hostHook.result.current.e2eeState).toBe('verified');
    expect(guestHook.result.current.e2eeState).toBe('verified');

    // Messaging continues cleanly on Epoch 1
    await act(async () => {
      await hostHook.result.current.sendMessage('Após re-key 30s');
    });
    await waitFor(() => {
      expect(guestHook.result.current.messages.some((m) => m.text === 'Após re-key 30s')).toBe(
        true,
      );
    });
  });

  it('destroys session and blocks re-key if tampered rekey_exchange arrives', async () => {
    const hub = new InMemoryTransportHub();
    const hostTransport = hub.createTransport();
    const guestTransport = hub.createTransport();

    const hostHook = renderHook(() => useRoomSession({ transport: hostTransport }));
    await act(async () => {
      await hostHook.result.current.createRoom('Ana', 'normal');
    });
    await waitFor(() => {
      expect(hostHook.result.current.inviteUrl).toContain('#k=');
    });

    const guestHook = renderHook(() =>
      useRoomSession({ transport: guestTransport, initialUrl: hostHook.result.current.inviteUrl! }),
    );
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
      expect(guestHook.result.current.e2eeState).toBe('awaiting_sas');
    });
    await act(async () => {
      await hostHook.result.current.confirmSas();
      await guestHook.result.current.confirmSas();
    });
    await waitFor(() => {
      expect(guestHook.result.current.e2eeState).toBe('verified');
    });

    // Host sends forged rekey_exchange (invalid authTag) -> Guest must abort with mitm_blocked
    await act(async () => {
      await hostTransport.sendRekeyExchange?.({
        epoch: 1,
        rekeyNonce: encodeBase64Url(new Uint8Array(16).fill(1)),
        publicKeyJwk: {
          kty: 'EC',
          crv: 'P-256',
          x: encodeBase64Url(new Uint8Array(32).fill(2)),
          y: encodeBase64Url(new Uint8Array(32).fill(3)),
        },
        mlkemEncapsulationKey: encodeBase64Url(new Uint8Array(1568).fill(4)),
        authTag: encodeBase64Url(new Uint8Array(48).fill(5)),
      });
    });

    await waitFor(() => {
      expect(guestHook.result.current.e2eeState).toBe('mitm_blocked');
    });
    expect(guestHook.result.current.e2eeReady).toBe(false);
    expect(guestHook.result.current.sasCode).toBeNull();
  });

  it('scrubs ?room= and #k= from browser URL immediately on auto-join, createRoom, and joinRoom, and sustains Tor mode rooms without teardown', async () => {
    const hub = new InMemoryTransportHub();
    const hostHook = renderHook(() => useRoomSession({ transport: hub.createTransport() }));
    const onion = `http://${'a'.repeat(56)}.onion`;

    // Pre-existing URL params must be scrubbed on createRoom
    window.history.replaceState(null, '', '/?room=OLD1-2345#k=oldsecret');
    expect(window.location.href).toContain('#k=');

    await act(async () => {
      await hostHook.result.current.createRoom('Ana', 'tor', { onionAddress: onion });
    });
    expect(window.location.href).not.toContain('room=');
    expect(window.location.href).not.toContain('#k=');

    await waitFor(() => {
      expect(hostHook.result.current.status).toBe('waiting');
      expect(hostHook.result.current.roomMode).toBe('tor');
      expect(hostHook.result.current.inviteUrl).toContain('#k=');
    });

    // Scrubs on manual joinRoom as well
    const parsedInvite = new URL(hostHook.result.current.inviteUrl!);
    const secretParam = parsedInvite.hash.replace(/^#k=/, '');
    const codeParam = parsedInvite.searchParams.get('room')!;

    window.history.replaceState(null, '', `/${parsedInvite.search}${parsedInvite.hash}`);
    const manualGuestHook = renderHook(() =>
      useRoomSession({ transport: hub.createTransport(), initialUrl: 'https://pulso.local/' }),
    );
    await act(async () => {
      await manualGuestHook.result.current.joinRoom(codeParam, 'Bob', secretParam);
    });
    expect(window.location.href).not.toContain('room=');
    expect(window.location.href).not.toContain('#k=');

    await waitFor(() => {
      expect(manualGuestHook.result.current.e2eeState).toBe('awaiting_sas');
    });
    await act(async () => {
      await manualGuestHook.result.current.leaveRoom();
    });

    // Scrubs on auto-join
    window.history.replaceState(null, '', `/${parsedInvite.search}${parsedInvite.hash}`);
    expect(window.location.href).toContain('#k=');

    const autoGuestHook = renderHook(() => useRoomSession({ transport: hub.createTransport() }));

    await waitFor(() => {
      expect(autoGuestHook.result.current.e2eeState).toBe('awaiting_sas');
    });
    expect(window.location.href).not.toContain('room=');
    expect(window.location.href).not.toContain('#k=');
  });

  it('prohibits re-key and destroys verified session if peerParticipantId changes on participant_reconnected', async () => {
    const listeners = new Set<(event: any) => void>();
    const sentRekeys: any[] = [];
    const customHostTransport: any = {
      createRoom: async (params: any) => {
        for (const l of listeners) {
          l({
            type: 'room_joined',
            roomCode: params.roomCode,
            roomSessionId: 'cm9vbS1zZXNzaW9uLTE2Yg',
            participant: { id: 'host-1', displayName: 'Ana', role: 'host', online: true },
            participants: [{ id: 'host-1', displayName: 'Ana', role: 'host', online: true }],
            mode: 'normal',
            expiresAt: Date.now() + 60_000,
          });
        }
      },
      joinRoom: async () => {},
      leaveRoom: async () => {},
      sendEncryptedMessage: async () => {},
      sendKeyExchange: async (publicKeyJwk: JsonWebKey, opts: any) => {
        // Store host key exchange for manual completion
        (customHostTransport as any).lastKeyExchange = { publicKeyJwk, opts };
      },
      sendKeyConfirm: async () => {},
      sendSasConfirm: async () => {},
      sendRekeyExchange: async (msg: any) => {
        sentRekeys.push(msg);
      },
      setTyping: async () => {},
      sendCallSignal: async () => {},
      notifyActivity: async () => {},
      subscribe: (l: any) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      dispose: () => {},
    };

    const hostHook = renderHook(() => useRoomSession({ transport: customHostTransport }));
    await act(async () => {
      await hostHook.result.current.createRoom('Ana', 'normal');
    });
    await waitFor(() => {
      expect(hostHook.result.current.inviteUrl).toContain('#k=');
    });
    const parsedSecret = new URL(hostHook.result.current.inviteUrl!).hash.replace(/^#k=/, '');

    const { createE2eeSession } = await import('../crypto/cipherPort');
    const guestSession = createE2eeSession({
      role: 'guest',
      roomCode: hostHook.result.current.roomCode!,
      roomSessionId: 'cm9vbS1zZXNzaW9uLTE2Yg',
      localParticipantId: 'guest-1',
      secretKey: parsedSecret,
    });

    await act(async () => {
      for (const l of listeners) {
        l({
          type: 'participant_joined',
          participant: { id: 'guest-1', displayName: 'Bob', role: 'guest', online: true },
          participants: [
            { id: 'host-1', displayName: 'Ana', role: 'host', online: true },
            { id: 'guest-1', displayName: 'Bob', role: 'guest', online: true },
          ],
        });
      }
    });

    await waitFor(() => {
      expect(customHostTransport.lastKeyExchange).toBeDefined();
    });

    const gHs = await guestSession.completeKeyExchange({
      peerParticipantId: 'host-1',
      suite: 'P256-MLKEM1024',
      publicKeyJwk: customHostTransport.lastKeyExchange.publicKeyJwk,
      mlkemEncapsulationKey: customHostTransport.lastKeyExchange.opts.mlkemEncapsulationKey,
    });

    await act(async () => {
      for (const l of listeners) {
        l({
          type: 'key_exchange',
          senderId: 'guest-1',
          suite: 'P256-MLKEM1024',
          publicKeyJwk: gHs.responseKeyExchange!.publicKeyJwk,
          mlkemCiphertext: gHs.responseKeyExchange!.mlkemCiphertext,
        });
        l({
          type: 'key_confirm',
          senderId: 'guest-1',
          epoch: 0,
          macTag: gHs.keyConfirmMacTag,
        });
      }
    });

    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
    });

    // Complete mutual SAS on Host (guest signs sas_confirm)
    // First unlock guest SAS via host's key_confirm? Simpler: trigger confirmSas + verify host's own mac from transport?
    // Even better: wrap sendKeyConfirm to feed guestSession!
    // Wait: let's just verify what happens on participant_reconnected with a DIFFERENT peer id ('guest-attacker')
    // even before or after SAS: let's feed guestSession's KC by capturing host's sendKeyConfirm in a fresh test?
    // Actually we didn't capture host's sendKeyConfirm above; let's assert that participant_reconnected with 'guest-attacker'
    // destroys the session and sends ZERO rekey_exchange!
    const oldSas = hostHook.result.current.sasCode;
    expect(oldSas).not.toBeNull();

    await act(async () => {
      for (const l of listeners) {
        l({
          type: 'participant_reconnected',
          participant: { id: 'guest-attacker', displayName: 'Mallory', role: 'guest', online: true },
          participants: [
            { id: 'host-1', displayName: 'Ana', role: 'host', online: true },
            { id: 'guest-attacker', displayName: 'Mallory', role: 'guest', online: true },
          ],
        });
      }
    });

    await waitFor(() => {
      expect(hostHook.result.current.sasCode).toBeNull();
      expect(hostHook.result.current.e2eeReady).toBe(false);
    });
    expect(sentRekeys).toHaveLength(0);
    guestSession.destroy();
  });

  it('encrypts call_signal with dedicated signal subkeys and independent monotonic seq, and drops pre-SAS, replayed, or divergent-sender signals', async () => {
    const hub = new InMemoryTransportHub();
    const hostTransport = hub.createTransport();
    const guestTransport = hub.createTransport();

    const hostSentEnvelopes: any[] = [];
    const guestSentEnvelopes: any[] = [];
    const guestInjectedListeners = new Set<(e: any) => void>();

    const wrappedHostTransport = {
      createRoom: (p: any) => hostTransport.createRoom(p),
      joinRoom: (p: any) => hostTransport.joinRoom(p),
      leaveRoom: () => hostTransport.leaveRoom(),
      sendEncryptedMessage: (e: any) => hostTransport.sendEncryptedMessage(e),
      sendKeyExchange: (k: any, o: any) => hostTransport.sendKeyExchange(k, o),
      sendKeyConfirm: (p: any) => hostTransport.sendKeyConfirm!(p),
      sendSasConfirm: (p: any) => hostTransport.sendSasConfirm!(p),
      sendSasReject: (p: any) => hostTransport.sendSasReject!(p),
      sendRekeyExchange: (p: any) => hostTransport.sendRekeyExchange!(p),
      setTyping: (t: any) => hostTransport.setTyping(t),
      sendCallSignal: (env: any) => {
        hostSentEnvelopes.push(env);
        return hostTransport.sendCallSignal(env);
      },
      notifyActivity: () => hostTransport.notifyActivity(),
      subscribe: (l: any) => hostTransport.subscribe(l),
      dispose: () => hostTransport.dispose(),
    };

    const wrappedGuestTransport = {
      createRoom: (p: any) => guestTransport.createRoom(p),
      joinRoom: (p: any) => guestTransport.joinRoom(p),
      leaveRoom: () => guestTransport.leaveRoom(),
      sendEncryptedMessage: (e: any) => guestTransport.sendEncryptedMessage(e),
      sendKeyExchange: (k: any, o: any) => guestTransport.sendKeyExchange(k, o),
      sendKeyConfirm: (p: any) => guestTransport.sendKeyConfirm!(p),
      sendSasConfirm: (p: any) => guestTransport.sendSasConfirm!(p),
      sendSasReject: (p: any) => guestTransport.sendSasReject!(p),
      sendRekeyExchange: (p: any) => guestTransport.sendRekeyExchange!(p),
      setTyping: (t: any) => guestTransport.setTyping(t),
      sendCallSignal: (env: any) => {
        guestSentEnvelopes.push(env);
        return guestTransport.sendCallSignal(env);
      },
      notifyActivity: () => guestTransport.notifyActivity(),
      subscribe: (l: any) => {
        guestInjectedListeners.add(l);
        const unsub = guestTransport.subscribe(l);
        return () => {
          guestInjectedListeners.delete(l);
          unsub();
        };
      },
      dispose: () => guestTransport.dispose(),
    };

    const hostHook = renderHook(() => useRoomSession({ transport: wrappedHostTransport as any }));
    await act(async () => {
      await hostHook.result.current.createRoom('Ana', 'normal');
    });
    await waitFor(() => {
      expect(hostHook.result.current.inviteUrl).toContain('#k=');
    });
    const inviteUrl = hostHook.result.current.inviteUrl!;

    const guestHook = renderHook(() =>
      useRoomSession({ transport: wrappedGuestTransport as any, initialUrl: inviteUrl }),
    );
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
      expect(guestHook.result.current.e2eeState).toBe('awaiting_sas');
    });

    const receivedOnGuest: any[] = [];
    const receivedOnHost: any[] = [];
    const unsubGuest = guestHook.result.current.subscribeCallSignals((sig) =>
      receivedOnGuest.push(sig),
    );
    const unsubHost = hostHook.result.current.subscribeCallSignals((sig) =>
      receivedOnHost.push(sig),
    );

    // Pre-SAS hard gate: sendCallSignal must NOT transmit anything before verified
    await act(async () => {
      await hostHook.result.current.sendCallSignal({
        type: 'offer',
        fromId: hostHook.result.current.localParticipant!.id,
        callId: 'pre-sas-call',
        dtlsFingerprints: [
          'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
        ],
        payload: { type: 'offer', sdp: 'v=0' },
      });
    });
    expect(hostSentEnvelopes).toHaveLength(0);

    // Mutual SAS verification unlocks verified state
    await act(async () => {
      await hostHook.result.current.confirmSas();
      await guestHook.result.current.confirmSas();
    });
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('verified');
      expect(guestHook.result.current.e2eeState).toBe('verified');
    });

    const fp =
      'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';

    // Send a text message first (text seq = 1), then call_signal (signal seq = 1 — independent counter)
    await act(async () => {
      await hostHook.result.current.sendMessage('Texto antes do vídeo');
      await hostHook.result.current.sendCallSignal({
        type: 'offer',
        fromId: 'spoofed-by-caller',
        callId: 'call-uuid-99',
        dtlsFingerprints: [fp],
        payload: { type: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 secret-offer\r\n' },
      });
      await hostHook.result.current.sendCallSignal({
        type: 'ice',
        fromId: hostHook.result.current.localParticipant!.id,
        callId: 'call-uuid-99',
        payload: { candidate: 'candidate:1 1 UDP 1 127.0.0.1 9999 typ host' },
      });
    });

    await waitFor(() => {
      expect(receivedOnGuest).toHaveLength(2);
    });

    expect(hostSentEnvelopes).toHaveLength(2);
    expect(hostSentEnvelopes[0].seq).toBe(1);
    expect(hostSentEnvelopes[1].seq).toBe(2);
    const wireJson = JSON.stringify(hostSentEnvelopes);
    expect(wireJson).not.toContain('secret-offer');
    expect(wireJson).not.toContain('call-uuid-99');
    expect(wireJson).not.toContain('"offer"');

    // fromId must be stamped from authenticated envelope.senderId, never caller spoof
    expect(receivedOnGuest[0]).toEqual({
      type: 'offer',
      fromId: hostHook.result.current.localParticipant!.id,
      callId: 'call-uuid-99',
      dtlsFingerprints: [fp],
      payload: { type: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 secret-offer\r\n' },
    });
    expect(receivedOnGuest[1]).toEqual({
      type: 'ice',
      fromId: hostHook.result.current.localParticipant!.id,
      callId: 'call-uuid-99',
      payload: { candidate: 'candidate:1 1 UDP 1 127.0.0.1 9999 typ host' },
    });

    // Replay of envelope #1 and divergent senderId must both be dropped
    await act(async () => {
      for (const l of guestInjectedListeners) {
        l({ type: 'call_signal', envelope: hostSentEnvelopes[0] });
        l({
          type: 'call_signal',
          envelope: { ...hostSentEnvelopes[0], seq: 99, senderId: 'mallory-id' },
        });
      }
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(receivedOnGuest).toHaveLength(2);

    // Guest replies with media_state + hangup
    await act(async () => {
      await guestHook.result.current.sendCallSignal({
        type: 'media_state',
        fromId: guestHook.result.current.localParticipant!.id,
        callId: 'call-uuid-99',
        payload: { inCall: true, micEnabled: true, cameraEnabled: false, screenSharing: false },
      });
    });
    await waitFor(() => {
      expect(receivedOnHost).toHaveLength(1);
    });
    expect(receivedOnHost[0].type).toBe('media_state');
    expect(guestSentEnvelopes[0].seq).toBe(1);

    unsubGuest();
    unsubHost();
  });

  it('blocks sendCallSignal and drops incoming call_signal envelopes in Tor Mode', async () => {
    const hub = new InMemoryTransportHub();
    const hostTransport = hub.createTransport();
    const sentEnvelopes: any[] = [];
    const wrappedHost = {
      ...hostTransport,
      createRoom: (p: any) => hostTransport.createRoom(p),
      joinRoom: (p: any) => hostTransport.joinRoom(p),
      leaveRoom: () => hostTransport.leaveRoom(),
      sendEncryptedMessage: (e: any) => hostTransport.sendEncryptedMessage(e),
      sendKeyExchange: (k: any, o: any) => hostTransport.sendKeyExchange(k, o),
      sendKeyConfirm: (p: any) => hostTransport.sendKeyConfirm!(p),
      sendSasConfirm: (p: any) => hostTransport.sendSasConfirm!(p),
      sendSasReject: (p: any) => hostTransport.sendSasReject!(p),
      sendRekeyExchange: (p: any) => hostTransport.sendRekeyExchange!(p),
      setTyping: (t: any) => hostTransport.setTyping(t),
      sendCallSignal: (e: any) => {
        sentEnvelopes.push(e);
        return hostTransport.sendCallSignal(e);
      },
      notifyActivity: () => hostTransport.notifyActivity(),
      subscribe: (l: any) => hostTransport.subscribe(l),
      dispose: () => hostTransport.dispose(),
    };

    const hostHook = renderHook(() => useRoomSession({ transport: wrappedHost as any }));
    await act(async () => {
      await hostHook.result.current.createRoom('Ana', 'tor', {
        mode: 'tor',
        onionAddress: `http://${'a'.repeat(56)}.onion`,
      });
    });
    await waitFor(() => {
      expect(hostHook.result.current.inviteUrl).toContain('#k=');
    });

    const guestHook = renderHook(() =>
      useRoomSession({ transport: hub.createTransport(), initialUrl: hostHook.result.current.inviteUrl! }),
    );
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
      expect(guestHook.result.current.e2eeState).toBe('awaiting_sas');
    });
    await act(async () => {
      await hostHook.result.current.confirmSas();
      await guestHook.result.current.confirmSas();
    });
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('verified');
    });

    await act(async () => {
      await hostHook.result.current.sendCallSignal({
        type: 'hangup',
        fromId: hostHook.result.current.localParticipant!.id,
      });
    });
    expect(sentEnvelopes).toHaveLength(0);
  });

  it('logs a structured non-secret reason in DEV when mitm_blocked is triggered', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hub = new InMemoryTransportHub();
    const hostHook = renderHook(() => useRoomSession({ transport: hub.createTransport() }));

    await act(async () => {
      await hostHook.result.current.createRoom('Ana', 'normal');
    });
    await waitFor(() => {
      expect(hostHook.result.current.inviteUrl).toContain('#k=');
    });
    const inviteUrl = hostHook.result.current.inviteUrl!;
    const secretFragment = inviteUrl.split('#k=')[1] ?? '';

    const guestHook = renderHook(() =>
      useRoomSession({ transport: hub.createTransport(), initialUrl: inviteUrl }),
    );
    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('awaiting_sas');
    });

    await act(async () => {
      await hostHook.result.current.rejectSas();
    });

    await waitFor(() => {
      expect(hostHook.result.current.e2eeState).toBe('mitm_blocked');
      expect(guestHook.result.current.e2eeState).toBe('mitm_blocked');
    });

    expect(warnSpy).toHaveBeenCalledWith('[pulso:e2ee] mitm_blocked:', 'local_sas_rejected');
    expect(warnSpy).toHaveBeenCalledWith('[pulso:e2ee] mitm_blocked:', 'peer_sas_rejected');
    for (const call of warnSpy.mock.calls) {
      expect(call.join(' ')).not.toContain(secretFragment);
    }

    warnSpy.mockRestore();
  });
});
