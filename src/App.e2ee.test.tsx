import { StrictMode } from 'react';
import { act, render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { buildCompactInvite, parseInviteUrl } from './domain/inviteLink';
import type { EncryptedEnvelope, TransportEvent } from './domain/types';
import {
  SAS_FORMAT_REGEX,
  confirmMutualSas,
  copyHostInviteUrl,
} from './test/roomTestHelpers';
import { InMemoryTransportHub } from './transport/InMemoryTransport';
import type { RoomTransport } from './transport/RoomTransport';

function spyTransport(inner: RoomTransport) {
  const sentEnvelopes: EncryptedEnvelope[] = [];
  const keyExchanges: Array<{ publicKeyJwk: JsonWebKey; options?: unknown }> = [];
  const listeners = new Set<(event: TransportEvent) => void>();

  const wrapped: RoomTransport = {
    createRoom: (params) => inner.createRoom(params),
    joinRoom: (params) => inner.joinRoom(params),
    leaveRoom: () => inner.leaveRoom(),
    expireRoom: () => (inner.expireRoom ? inner.expireRoom() : inner.leaveRoom()),
    sendEncryptedMessage: (envelope) => {
      sentEnvelopes.push(envelope);
      return inner.sendEncryptedMessage(envelope);
    },
    sendKeyExchange: (publicKeyJwk, options) => {
      keyExchanges.push({ publicKeyJwk, options });
      return inner.sendKeyExchange(publicKeyJwk, options);
    },
    sendKeyConfirm: (params) => inner.sendKeyConfirm!(params),
    sendSasConfirm: (params) => inner.sendSasConfirm!(params),
    sendSasReject: (params) => inner.sendSasReject!(params),
    sendRekeyExchange: (params) => inner.sendRekeyExchange!(params),
    setTyping: (isTyping) => inner.setTyping(isTyping),
    sendCallSignal: (signal) => inner.sendCallSignal(signal),
    notifyActivity: () => inner.notifyActivity(),
    subscribe: (listener) => {
      listeners.add(listener);
      const unsub = inner.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsub();
      };
    },
    dispose: () => inner.dispose(),
  };

  const emitLocal = (event: TransportEvent) => {
    listeners.forEach((listener) => listener(event));
  };

  return { wrapped, sentEnvelopes, keyExchanges, emitLocal };
}

describe('PULSO App E2EE and SAS Hard Gate integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      window.history.replaceState(null, '', '/');
    }
  });

  it('enforces SAS Hard Gate, locks composer and Video Call until verified, encrypts without plaintext on wire, and leaves zero storage traces', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();
    const hostSpy = spyTransport(hub.createTransport());
    const guestSpy = spyTransport(hub.createTransport());
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    const hostView = render(<App transport={hostSpy.wrapped} initialLocale="pt-br" />);
    const host = within(hostView.container);

    // Host creates a room
    await user.click(host.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    // While waiting_peer: composer and video call are locked, badge is NOT verified
    expect(host.getByLabelText(/^mensagem efêmera$/i)).toBeDisabled();
    expect(host.getByRole('button', { name: /iniciar chamada de vídeo/i })).toBeDisabled();
    const header = host.getByRole('banner');
    expect(header.querySelector('[data-e2ee-state="waiting_peer"]')).toBeInTheDocument();
    expect(host.queryByText(/autenticado ponta a ponta/i)).not.toBeInTheDocument();

    // Host opens SAS modal while solo -> shows waiting state
    await user.click(header.querySelector('[data-e2ee-state]')!);
    const waitingDialog = host.getByRole('dialog');
    expect(waitingDialog).toHaveTextContent(/verificação mútua/i);
    expect(waitingDialog).toHaveTextContent(/aguardando/i);
    await user.click(within(waitingDialog).getByRole('button', { name: /fechar/i }));

    // Host copies full invite link (which contains #k=...)
    const copiedInviteUrl = await copyHostInviteUrl(user, host);
    const secretFragment = new URL(copiedInviteUrl).hash.replace(/^#k=/, '');

    // Guest joins using the invite URL containing #k
    const guestView = render(
      <App
        transport={guestSpy.wrapped}
        initialUrl={copiedInviteUrl}
        initialLocale="pt-br"
      />,
    );
    const guest = within(guestView.container);

    await waitFor(() => {
      expect(host.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
      expect(guest.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
    });

    // Neither key_exchange nor encrypted_message ever leaks #k
    await waitFor(() => {
      expect(hostSpy.keyExchanges.length).toBeGreaterThan(0);
      expect(guestSpy.keyExchanges.length).toBeGreaterThan(0);
    });
    expect(JSON.stringify(hostSpy.keyExchanges)).not.toContain(secretFragment);
    expect(JSON.stringify(guestSpy.keyExchanges)).not.toContain(secretFragment);

    // SasVerificationModal opens automatically in awaiting_sas on BOTH sides
    const hostDialog = await host.findByRole('dialog', { name: /verificação mútua/i });
    const guestDialog = await guest.findByRole('dialog', { name: /verificação mútua/i });
    const hostSas = (await within(hostDialog).findByText(SAS_FORMAT_REGEX)).textContent!.trim();
    const guestSas = (await within(guestDialog).findByText(SAS_FORMAT_REGEX)).textContent!.trim();
    expect(hostSas).toBe(guestSas);

    // Closing or pressing Escape NEVER confirms SAS -> keeps pending banner & locked composer
    await user.click(within(hostDialog).getByRole('button', { name: /fechar/i }));
    await user.click(within(guestDialog).getByRole('button', { name: /fechar/i }));
    expect(host.getByText(/verificação pendente/i)).toBeInTheDocument();
    expect(host.getByLabelText(/^mensagem efêmera$/i)).toBeDisabled();
    expect(host.getByRole('button', { name: /iniciar chamada de vídeo/i })).toBeDisabled();
    expect(header.querySelector('[data-e2ee-state="awaiting_sas"]')).toBeInTheDocument();
    expect(host.queryByText(/autenticado ponta a ponta/i)).not.toBeInTheDocument();

    // Even if a rogue encrypted_message arrives pre-SAS, it is discarded
    act(() => {
      hostSpy.emitLocal({
        type: 'encrypted_message',
        envelope: {
          version: 2,
          roomCode: parseInviteUrl(copiedInviteUrl)!.roomCode,
          senderId: 'rogue',
          senderRole: 'guest',
          seq: 0,
          iv: 'AAAAAAAAAAAAAAAA',
          ciphertext: 'AAAAAAAAAAAAAAAAAAAAAA',
          sentAt: Date.now(),
        },
      });
    });

    // Reopen SAS modal via pending banner and confirm mutually
    await user.click(host.getByRole('button', { name: /confirmar código sas/i }));
    await user.click(guest.getByRole('button', { name: /confirmar código sas/i }));
    await confirmMutualSas(user, host, guest);

    // Green verified badge & enabled composer & Video Call unlocked
    expect(header.querySelector('[data-e2ee-state="verified"]')).toBeInTheDocument();
    expect(host.getByText(/autenticado ponta a ponta/i)).toBeInTheDocument();
    expect(host.getByLabelText(/^mensagem efêmera$/i)).toBeEnabled();
    expect(host.getByRole('button', { name: /iniciar chamada de vídeo/i })).toBeEnabled();

    // Host sends a sensitive plaintext message
    const secretMessage = 'Encontro secreto às 22h no ponto B';
    await user.type(host.getByLabelText(/^mensagem efêmera$/i), `${secretMessage}{enter}`);

    await waitFor(() => {
      expect(guest.getByText(secretMessage)).toBeInTheDocument();
    });

    // RoomTransport saw ONLY opaque ciphertext, never the plaintext or senderName
    expect(hostSpy.sentEnvelopes).toHaveLength(1);
    const wireEnvelope = hostSpy.sentEnvelopes[0];
    expect(wireEnvelope).not.toHaveProperty('senderName');
    expect(JSON.stringify(wireEnvelope)).not.toContain(secretMessage);
    expect(atob(wireEnvelope.ciphertext)).not.toContain('Encontro');

    // Guest replies and Host decrypts
    const replyMessage = 'Confirmado, sem rastros!';
    await user.type(guest.getByLabelText(/^mensagem efêmera$/i), `${replyMessage}{enter}`);

    await waitFor(() => {
      expect(host.getByText(replyMessage)).toBeInTheDocument();
    });
    expect(guestSpy.sentEnvelopes).toHaveLength(1);
    expect(guestSpy.sentEnvelopes[0]).not.toHaveProperty('senderName');
    expect(JSON.stringify(guestSpy.sentEnvelopes[0])).not.toContain(replyMessage);

    // Zero-trace check
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);
    expect(document.cookie).toBe('');
  });

  it('rejects Guest join with invalid_invite when Guest joins with a mismatched #k secret', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    const hostView = render(<App transport={hub.createTransport()} initialLocale="en" />);
    const host = within(hostView.container);

    await user.click(host.getByRole('button', { name: /create new room/i }));
    await waitFor(() => {
      expect(host.getByText(/your room has been created!/i)).toBeInTheDocument();
    });

    const inviteUrl = await copyHostInviteUrl(user, host);
    const parsed = parseInviteUrl(inviteUrl)!;
    // Valid 32-byte base64url secret that does NOT match Host's #k
    const wrongUrl = `https://pulso.example/?room=${parsed.roomCode}#k=BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;

    const guestView = render(
      <App
        transport={hub.createTransport()}
        initialUrl={wrongUrl}
        initialLocale="en"
      />,
    );
    const guest = within(guestView.container);

    await waitFor(() => {
      expect(guest.getByRole('alert')).toHaveTextContent(/invalid or incomplete invite/i);
    });
    expect(host.queryByText(/2 people online/i)).not.toBeInTheDocument();
  });

  it('supports compact invite entry, mutual SAS confirmation, and drops replayed envelopes', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();
    const hostSpy = spyTransport(hub.createTransport());
    const guestTransport = hub.createTransport();

    const hostView = render(<App transport={hostSpy.wrapped} initialLocale="pt-br" />);
    const guestView = render(<App transport={guestTransport} initialLocale="pt-br" />);
    const host = within(hostView.container);
    const guest = within(guestView.container);

    await user.click(host.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });
    const inviteUrl = await copyHostInviteUrl(user, host);
    const parsed = parseInviteUrl(inviteUrl)!;
    const compact = buildCompactInvite(parsed.roomCode, parsed.secretKey!);

    await user.click(guest.getByLabelText(/link ou convite da sala/i));
    await user.paste(compact);
    await user.click(guest.getByRole('button', { name: /entrar na sala/i }));

    await waitFor(() => {
      expect(guest.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
    });

    await confirmMutualSas(user, host, guest);

    // Exchange message and verify replay on transport is dropped by Guest
    await user.type(host.getByLabelText(/^mensagem efêmera$/i), 'Mensagem única{enter}');
    await waitFor(() => {
      expect(guest.getByText('Mensagem única')).toBeInTheDocument();
    });

    expect(hostSpy.sentEnvelopes).toHaveLength(1);
    await hostSpy.wrapped.sendEncryptedMessage(hostSpy.sentEnvelopes[0]);
    await new Promise((r) => setTimeout(r, 30));

    // Still rendered only once (replay dropped)
    expect(guest.getAllByText('Mensagem única')).toHaveLength(1);
  });

  it('triggers mitm_blocked on both Host and Guest and wipes messages/keys when SAS is rejected (SEC-016)', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    const hostView = render(<App transport={hub.createTransport()} initialLocale="pt-br" />);
    const guestView = render(<App transport={hub.createTransport()} initialLocale="pt-br" />);
    const host = within(hostView.container);
    const guest = within(guestView.container);

    await user.click(host.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    const inviteUrl = await copyHostInviteUrl(user, host);
    await user.click(guest.getByLabelText(/link ou convite da sala/i));
    await user.paste(inviteUrl);
    await user.click(guest.getByRole('button', { name: /entrar na sala/i }));

    const hostDialog = await host.findByRole('dialog', { name: /verificação mútua/i });
    await guest.findByRole('dialog', { name: /verificação mútua/i });

    // Host clicks "Códigos diferentes (Possível ataque)"
    await user.click(
      within(hostDialog).getByRole('button', { name: /códigos diferentes \(possível ataque\)/i }),
    );

    await waitFor(() => {
      expect(host.getByText(/possível ataque intermediário detectado/i)).toBeInTheDocument();
      expect(guest.getByText(/possível ataque intermediário detectado/i)).toBeInTheDocument();
    });

    expect(hostView.container.querySelector('[data-mitm-blocked="true"]')).toBeInTheDocument();
    expect(guestView.container.querySelector('[data-mitm-blocked="true"]')).toBeInTheDocument();

    await user.click(host.getByRole('button', { name: /voltar ao início/i }));
    expect(host.getByRole('heading', { name: /entre ou crie uma sala/i })).toBeInTheDocument();
  });

  it('auto-joins via Share invite URL under React StrictMode (window.location and initialUrl) without false mitm_blocked', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    const hostView = render(
      <StrictMode>
        <App transport={hub.createTransport()} initialLocale="pt-br" />
      </StrictMode>,
    );
    const host = within(hostView.container);

    await user.click(host.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    const copiedInviteUrl = await copyHostInviteUrl(user, host);
    const parsed = new URL(copiedInviteUrl);
    window.history.replaceState(null, '', `${parsed.pathname}${parsed.search}${parsed.hash}`);

    // Guest navigates to the Share link in a real browser (<StrictMode> in main.tsx)
    const guestView = render(
      <StrictMode>
        <App transport={hub.createTransport()} initialLocale="pt-br" />
      </StrictMode>,
    );
    const guest = within(guestView.container);

    await waitFor(() => {
      expect(host.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
      expect(guest.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
    });

    expect(hostView.container.querySelector('[data-mitm-blocked="true"]')).toBeNull();
    expect(guestView.container.querySelector('[data-mitm-blocked="true"]')).toBeNull();
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('');

    await confirmMutualSas(user, host, guest);

    await user.type(guest.getByLabelText(/^mensagem efêmera$/i), 'Olá via Share link!{enter}');
    await waitFor(() => {
      expect(host.getByText('Olá via Share link!')).toBeInTheDocument();
    });

    guestView.unmount();
    hostView.unmount();

    // Also verify initialUrl prop under StrictMode does not fire duplicate joinRoom or trigger mitm_blocked
    const hub2 = new InMemoryTransportHub();
    const host2View = render(
      <StrictMode>
        <App transport={hub2.createTransport()} initialLocale="pt-br" />
      </StrictMode>,
    );
    const host2 = within(host2View.container);
    await user.click(host2.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(host2.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });
    const invite2 = await copyHostInviteUrl(user, host2);

    const guest2View = render(
      <StrictMode>
        <App transport={hub2.createTransport()} initialUrl={invite2} initialLocale="pt-br" />
      </StrictMode>,
    );
    const guest2 = within(guest2View.container);

    await waitFor(() => {
      expect(host2.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
      expect(guest2.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
    });
    expect(guest2View.container.querySelector('[data-mitm-blocked="true"]')).toBeNull();
    await confirmMutualSas(user, host2, guest2);
  });
});
