import { StrictMode } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from './App';
import { buildCompactInvite, parseInviteUrl } from './domain/inviteLink';
import { isValidRoomCode } from './domain/roomCode';
import {
  ROOM_CODE_REGEX,
  VALID_TEST_SECRET_B64U,
  confirmMutualSas,
  copyHostInviteUrl,
} from './test/roomTestHelpers';
import { BroadcastChannelTransport } from './transport/BroadcastChannelTransport';
import { InMemoryTransportHub } from './transport/InMemoryTransport';

describe('PULSO App integration', () => {
  it('renders the entry screen and lets Host create a 1:1 room with invite copy controls (no bare code copy)', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();
    const hostTransport = hub.createTransport();

    render(<App transport={hostTransport} initialLocale="pt-br" />);

    expect(screen.getByText('PULSO')).toBeInTheDocument();
    expect(screen.getByText('Converse. Conecte. Quando quiser.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /entre ou crie uma sala/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/link ou convite da sala/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/seu nome/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /entrar na sala/i })).toBeInTheDocument();
    expect(screen.getByText('ou')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /criar nova sala/i }));

    await waitFor(() => {
      expect(screen.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    const codeBadges = screen.getAllByText(ROOM_CODE_REGEX);
    expect(codeBadges.length).toBeGreaterThan(0);
    const createdCode = codeBadges[0].textContent?.trim() ?? '';
    expect(isValidRoomCode(createdCode)).toBe(true);

    // No isolated bare room-code copy button in header or sidebar
    expect(screen.queryByRole('button', { name: /copiar código/i })).not.toBeInTheDocument();

    const copyInviteButton = screen.getByRole('button', { name: /^copiar convite$/i });
    expect(copyInviteButton).toBeInTheDocument();
    const shareButton = screen.getByRole('button', { name: /^compartilhar$/i });
    expect(shareButton).toBeInTheDocument();
    expect(screen.getAllByText(/expira em 1h/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/aguardando alguém/i)).toBeInTheDocument();

    await user.click(copyInviteButton);
    expect(screen.getByRole('button', { name: /convite copiado!/i })).toBeInTheDocument();

    await user.click(shareButton);
    expect(screen.getAllByRole('button', { name: /link copiado!/i }).length).toBeGreaterThan(0);

    // Sidebar "Sobre a sala" also displays brand slogan
    const sidebar = screen.getByRole('complementary', { name: /barra lateral da sala/i });
    expect(within(sidebar).getByText('Converse. Conecte. Quando quiser.')).toBeInTheDocument();
  });

  it('connects Host and Guest via compact invite, requires mutual SAS, exchanges messages, and blocks a 3rd intruder', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    const hostView = render(<App transport={hub.createTransport()} initialLocale="pt-br" />);
    const guestView = render(<App transport={hub.createTransport()} initialLocale="pt-br" />);
    const intruderView = render(<App transport={hub.createTransport()} initialLocale="pt-br" />);

    const host = within(hostView.container);
    const guest = within(guestView.container);
    const intruder = within(intruderView.container);

    // Host enters custom name and creates a room
    await user.type(host.getByLabelText(/seu nome/i), 'Ana');
    await user.click(host.getByRole('button', { name: /criar nova sala/i }));

    await waitFor(() => {
      expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    const inviteUrl = await copyHostInviteUrl(user, host);
    const parsed = parseInviteUrl(inviteUrl)!;
    const compactInvite = buildCompactInvite(parsed.roomCode.toLowerCase(), parsed.secretKey!);

    // Guest pastes compact invite XXXX-XXXX.<secret> and joins with custom name
    const guestInviteInput = guest.getByLabelText(/link ou convite da sala/i) as HTMLInputElement;
    await user.click(guestInviteInput);
    await user.paste(compactInvite);
    expect(guestInviteInput.value).toBe(compactInvite);

    await user.type(guest.getByLabelText(/seu nome/i), 'João Silva');
    await user.click(guest.getByRole('button', { name: /entrar na sala/i }));

    await waitFor(() => {
      expect(host.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
      expect(guest.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
    });

    // Hard Gate: both must confirm SAS before exchanging messages
    await confirmMutualSas(user, host, guest);

    // Host sends a message via Enter
    const hostComposer = host.getByLabelText(/^mensagem efêmera$/i);
    await user.type(hostComposer, 'Oi! Tudo certo por aqui?{enter}');

    await waitFor(() => {
      expect(host.getByText('Oi! Tudo certo por aqui?')).toBeInTheDocument();
      expect(guest.getByText('Oi! Tudo certo por aqui?')).toBeInTheDocument();
    });

    // Guest replies via send button
    const guestComposer = guest.getByLabelText(/^mensagem efêmera$/i);
    await user.type(guestComposer, 'Perfeito! Vamos conversar.');
    await user.click(guest.getByRole('button', { name: /enviar mensagem efêmera/i }));

    await waitFor(() => {
      expect(host.getByText('Perfeito! Vamos conversar.')).toBeInTheDocument();
      expect(guest.getByText('Perfeito! Vamos conversar.')).toBeInTheDocument();
    });

    // Verify initials avatar & sender labels are visible
    expect(host.getAllByText('JS').length).toBeGreaterThan(0);
    expect(guest.getAllByText('Ana').length).toBeGreaterThan(0);

    // 3rd intruder tries to join the occupied 1:1 room even with a valid invite
    await user.click(intruder.getByLabelText(/link ou convite da sala/i));
    await user.paste(inviteUrl);
    await user.click(intruder.getByRole('button', { name: /entrar na sala/i }));

    await waitFor(() => {
      expect(intruder.getByRole('alert')).toHaveTextContent(/já está ocupada por 2 participantes/i);
    });

    // Intruder must not see any messages or participant names
    expect(intruder.queryByText('Oi! Tudo certo por aqui?')).not.toBeInTheDocument();
    expect(intruder.queryByText('Perfeito! Vamos conversar.')).not.toBeInTheDocument();
    expect(intruder.queryByText('João Silva')).not.toBeInTheDocument();

    // Zero-trace check
    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);
    expect(document.cookie).toBe('');
  });

  it('auto-joins a Guest directly from a shared invite link URL and clears URL immediately', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    const hostView = render(<App transport={hub.createTransport()} initialLocale="pt-br" />);
    const host = within(hostView.container);

    await user.click(host.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    const inviteUrl = await copyHostInviteUrl(user, host);
    const parsedUrl = new URL(inviteUrl);
    window.history.replaceState(
      null,
      '',
      `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`,
    );

    const guestView = render(
      <App
        transport={hub.createTransport()}
        initialUrl={inviteUrl}
        initialLocale="pt-br"
      />,
    );
    const guest = within(guestView.container);

    // URL is wiped immediately after extracting #k
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('');

    await waitFor(() => {
      expect(guest.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
      expect(host.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
    });
  });

  it('rejects bare Room Code without secret, malformed codes, and non-existent rooms with valid #k', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    render(<App transport={hub.createTransport()} initialLocale="pt-br" />);

    const codeInput = screen.getByLabelText(/link ou convite da sala/i);
    await user.type(codeInput, 'ABC');
    await user.click(screen.getByRole('button', { name: /entrar na sala/i }));

    expect(screen.getByRole('alert')).toHaveTextContent(/código da sala inválido/i);

    // Bare 8-char room code without #k secret is rejected client-side (SEC-003)
    await user.clear(codeInput);
    await user.type(codeInput, 'A7K9-M2P4');
    await user.click(screen.getByRole('button', { name: /entrar na sala/i }));

    expect(screen.getByRole('alert')).toHaveTextContent(/convite inválido ou incompleto/i);

    // Valid compact invite for non-existent room reaches server and returns room_not_found
    await user.clear(codeInput);
    await user.click(codeInput);
    await user.paste(`A7K9-M2P4.${VALID_TEST_SECRET_B64U}`);
    await user.click(screen.getByRole('button', { name: /entrar na sala/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/não encontrada/i);
    });
  });

  it('normalizes pasted Room Code with whitespace and hyphen without maxLength clipping', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    render(<App transport={hub.createTransport()} initialLocale="pt-br" />);

    const codeInput = screen.getByLabelText(/link ou convite da sala/i) as HTMLInputElement;
    await user.click(codeInput);
    await user.paste('  a7k9 - m2p4  ');

    expect(codeInput.value).toBe('A7K9-M2P4');
  });

  it('clears ?room= and #k= from browser URL when auto-join fails with room_error', async () => {
    const hub = new InMemoryTransportHub();
    const badInviteUrl = `https://pulso.example/?room=A7K9-M2P4#k=${VALID_TEST_SECRET_B64U}`;
    window.history.replaceState(null, '', `/?room=A7K9-M2P4#k=${VALID_TEST_SECRET_B64U}`);

    render(
      <App
        transport={hub.createTransport()}
        initialUrl={badInviteUrl}
        initialLocale="pt-br"
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/não encontrada/i);
    });

    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('');
  });

  it('creates a room and auto-joins cleanly under React StrictMode with BroadcastChannelTransport', async () => {
    const user = userEvent.setup();

    render(
      <StrictMode>
        <App transport={new BroadcastChannelTransport()} initialLocale="pt-br" />
      </StrictMode>,
    );

    await user.click(screen.getByRole('button', { name: /criar nova sala/i }));

    await waitFor(() => {
      expect(screen.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    const createdCode = screen.getAllByText(ROOM_CODE_REGEX)[0].textContent!.trim();
    expect(isValidRoomCode(createdCode)).toBe(true);
  });

  it('auto-joins via invite URL cleanly under React StrictMode', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    const hostView = render(<App transport={hub.createTransport()} initialLocale="pt-br" />);
    const host = within(hostView.container);

    await user.click(host.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    const inviteUrl = await copyHostInviteUrl(user, host);
    const guestView = render(
      <StrictMode>
        <App
          transport={hub.createTransport()}
          initialUrl={inviteUrl}
          initialLocale="pt-br"
        />
      </StrictMode>,
    );
    const guest = within(guestView.container);

    await waitFor(() => {
      expect(guest.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
      expect(host.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
    });
  });
});
