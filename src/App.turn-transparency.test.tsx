import { render, waitFor, within } from './test/render';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { RuntimeInfo } from './domain/types';
import { FakeMediaPort } from './media/FakeMediaPort';
import { confirmMutualSas, copyHostInviteUrl } from './test/roomTestHelpers';
import { InMemoryTransportHub } from './transport/InMemoryTransport';

describe('External TURN transparency badge & notice for Host and Guest', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      window.history.replaceState(null, '', '/');
    }
  });

  it('displays the external TURN transparency badge and notice in Room header and Video Preview modal to BOTH Host and Guest when turnConfigured is true in Normal Mode', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();
    const turnRuntime: RuntimeInfo = {
      runtimeMode: 'normal',
      turnConfigured: true,
      turnProvider: 'cloudflare',
    };

    const hostView = render(
      <App
        transport={hub.createTransport()}
        mediaPort={new FakeMediaPort()}
        initialLocale="pt-br"
        runtimeInfo={turnRuntime}
      />,
    );
    const guestView = render(
      <App
        transport={hub.createTransport()}
        mediaPort={new FakeMediaPort()}
        initialLocale="pt-br"
        runtimeInfo={turnRuntime}
      />,
    );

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

    await waitFor(() => {
      expect(guest.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
    });

    await confirmMutualSas(user, host, guest);

    for (const [label, participant, container] of [
      ['host', host, hostView.container],
      ['guest', guest, guestView.container],
    ] as const) {
      expect(participant.getByText(/turn externo · cloudflare/i)).toBeInTheDocument();
      const headerBadge = container.querySelector('[data-turn-active="true"]');
      expect(headerBadge, `${label} missing header TURN badge`).not.toBeNull();
      expect(headerBadge?.getAttribute('data-turn-provider')).toBe('cloudflare');

      const roomNotice = container.querySelector('[data-turn-transparency-notice="true"]');
      expect(roomNotice, `${label} missing room TURN notice`).not.toBeNull();
      expect(roomNotice).toHaveAttribute('role', 'note');
      expect(roomNotice).toHaveTextContent(/cloudflare/i);
      expect(roomNotice).toHaveTextContent(/cifrados de ponta a ponta/i);
      expect(roomNotice).toHaveTextContent(/endereços ip/i);
      expect(roomNotice).toHaveTextContent(/duração/i);
      expect(roomNotice).toHaveTextContent(/volume de pacotes/i);

      // Open Video Preview modal and verify transparency badge & notice there too
      await user.click(participant.getByRole('button', { name: /iniciar chamada de vídeo/i }));
      const dialog = await participant.findByRole('dialog');
      const previewBadge = dialog.querySelector('[data-turn-preview-badge="true"]');
      expect(previewBadge, `${label} missing preview TURN badge`).not.toBeNull();
      expect(previewBadge).toHaveTextContent(/turn externo · cloudflare/i);

      const previewNotice = dialog.querySelector('[data-turn-preview-notice="true"]');
      expect(previewNotice, `${label} missing preview TURN notice`).not.toBeNull();
      expect(previewNotice).toHaveAttribute('role', 'note');
      expect(previewNotice).toHaveTextContent(/cifrados de ponta a ponta/i);
      expect(previewNotice).toHaveTextContent(/endereços ip/i);
      expect(previewNotice).toHaveTextContent(/duração/i);
      expect(previewNotice).toHaveTextContent(/volume de pacotes/i);

      await user.click(within(dialog).getByRole('button', { name: /cancelar/i }));
      await waitFor(() => {
        expect(participant.queryByRole('dialog')).not.toBeInTheDocument();
      });
    }
  });

  it('displays neutral external TURN badge without provider suffix for custom/self-hosted TURN servers', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();
    const customTurnRuntime: RuntimeInfo = {
      runtimeMode: 'normal',
      turnConfigured: true,
    };

    const hostView = render(
      <App
        transport={hub.createTransport()}
        mediaPort={new FakeMediaPort()}
        initialLocale="pt-br"
        runtimeInfo={customTurnRuntime}
      />,
    );
    const guestView = render(
      <App
        transport={hub.createTransport()}
        mediaPort={new FakeMediaPort()}
        initialLocale="pt-br"
        runtimeInfo={customTurnRuntime}
      />,
    );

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

    await confirmMutualSas(user, host, guest);

    for (const [participant, container] of [
      [host, hostView.container],
      [guest, guestView.container],
    ] as const) {
      const headerBadge = container.querySelector('[data-turn-active="true"]');
      expect(headerBadge).not.toBeNull();
      expect(headerBadge).toHaveTextContent(/^TURN externo$/);
      expect(headerBadge).not.toHaveAttribute('data-turn-provider');

      const roomNotice = participant.getByRole('note');
      expect(roomNotice).toHaveTextContent(/turn externo ativo nesta sala no modo normal/i);
      expect(roomNotice).toHaveTextContent(/cifrados de ponta a ponta/i);
    }
  });

  it('never leaks TURN URLs, usernames, credentials, or secrets into the DOM when fetched from /api/runtime', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          runtimeMode: 'normal',
          turnConfigured: true,
          turnProvider: 'metered',
          turnUrls: ['turns:global.relay.metered.ca:443?transport=tcp'],
          username: 'leaked-turn-username',
          credential: 'leaked-turn-credential',
          TURN_SECRET: 'leaked-coturn-secret',
          cloudflareApiToken: 'leaked-cf-api-token',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const hostView = render(
      <App
        transport={hub.createTransport()}
        mediaPort={new FakeMediaPort()}
        initialLocale="pt-br"
      />,
    );
    const guestView = render(
      <App
        transport={hub.createTransport()}
        mediaPort={new FakeMediaPort()}
        initialLocale="pt-br"
      />,
    );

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

    await confirmMutualSas(user, host, guest);

    for (const [participant, container] of [
      [host, hostView.container],
      [guest, guestView.container],
    ] as const) {
      await waitFor(() => {
        expect(participant.getByText(/turn externo · metered/i)).toBeInTheDocument();
      });

      const html = container.innerHTML;
      expect(html).not.toContain('global.relay.metered.ca');
      expect(html).not.toContain('leaked-turn-username');
      expect(html).not.toContain('leaked-turn-credential');
      expect(html).not.toContain('leaked-coturn-secret');
      expect(html).not.toContain('leaked-cf-api-token');
    }
  });

  it('displays both tunnel and external TURN notices together when both are active in Normal Mode', async () => {
    const user = userEvent.setup();
    const hub = new InMemoryTransportHub();

    const view = render(
      <App
        transport={hub.createTransport()}
        mediaPort={new FakeMediaPort()}
        initialLocale="pt-br"
        runtimeInfo={{
          runtimeMode: 'normal',
          tunnelActive: true,
          tunnelProvider: 'cloudflare',
          publicOrigin: 'https://dual-notice.trycloudflare.com',
          turnConfigured: true,
          turnProvider: 'expressturn',
        }}
      />,
    );
    const host = within(view.container);

    await user.click(host.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    expect(view.container.querySelector('[data-tunnel-active="true"]')).not.toBeNull();
    expect(view.container.querySelector('[data-turn-active="true"]')).not.toBeNull();
    expect(view.container.querySelector('[data-tunnel-transparency-notice="true"]')).not.toBeNull();
    expect(view.container.querySelector('[data-turn-transparency-notice="true"]')).not.toBeNull();
    expect(host.getAllByRole('note')).toHaveLength(2);
    expect(host.getByText(/turn externo · expressturn/i)).toBeInTheDocument();
  });

  it('hides external TURN badge and notice when operating with STUN-only and completely omits them in Tor Mode', async () => {
    const user = userEvent.setup();

    for (const stunRuntime of [
      { runtimeMode: 'normal', turnConfigured: false } as RuntimeInfo,
      { runtimeMode: 'normal' } as RuntimeInfo,
    ]) {
      const hub = new InMemoryTransportHub();
      const hostView = render(
        <App
          transport={hub.createTransport()}
          mediaPort={new FakeMediaPort()}
          initialLocale="pt-br"
          runtimeInfo={stunRuntime}
        />,
      );
      const guestView = render(
        <App
          transport={hub.createTransport()}
          mediaPort={new FakeMediaPort()}
          initialLocale="pt-br"
          runtimeInfo={stunRuntime}
        />,
      );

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

      await confirmMutualSas(user, host, guest);

      for (const [participant, container] of [
        [host, hostView.container],
        [guest, guestView.container],
      ] as const) {
        expect(container.querySelector('[data-turn-active="true"]')).toBeNull();
        expect(container.querySelector('[data-turn-transparency-notice="true"]')).toBeNull();
        expect(participant.queryByRole('note')).not.toBeInTheDocument();

        await user.click(participant.getByRole('button', { name: /iniciar chamada de vídeo/i }));
        const dialog = await participant.findByRole('dialog');
        expect(dialog.querySelector('[data-turn-preview-badge="true"]')).toBeNull();
        expect(dialog.querySelector('[data-turn-preview-notice="true"]')).toBeNull();
        await user.click(within(dialog).getByRole('button', { name: /cancelar/i }));
      }

      hostView.unmount();
      guestView.unmount();
    }

    // Tor Mode: never propagates or renders external TURN badge or notice even if runtime payload is tainted
    const torHub = new InMemoryTransportHub();
    const torView = render(
      <App
        transport={torHub.createTransport()}
        mediaPort={new FakeMediaPort()}
        initialLocale="pt-br"
        runtimeInfo={
          {
            runtimeMode: 'tor',
            torStatus: 'ready',
            onionAddress: `http://${'t'.repeat(56)}.onion`,
            turnConfigured: true,
            turnProvider: 'cloudflare',
          } as RuntimeInfo
        }
      />,
    );
    const torHost = within(torView.container);
    await user.click(torHost.getByRole('button', { name: /criar nova sala/i }));
    await waitFor(() => {
      expect(torHost.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
    });

    expect(torView.container.querySelector('[data-turn-active="true"]')).toBeNull();
    expect(torView.container.querySelector('[data-turn-transparency-notice="true"]')).toBeNull();
    expect(torHost.queryByText(/turn externo/i)).not.toBeInTheDocument();
    expect(torHost.queryByRole('note')).not.toBeInTheDocument();
    expect(torHost.getByRole('button', { name: /iniciar chamada de vídeo/i })).toBeDisabled();
  });

  it('renders localized external TURN badge and notice in Room and Video Preview across en, es, and zh-CN for Guest', async () => {
    const cases = [
      {
        locale: 'en' as const,
        createBtn: /create new room/i,
        startCall: /start video call/i,
        cancelCall: /cancel/i,
        badge: /external turn · cloudflare/i,
        notice: /normal mode room.*video call.*end-to-end encrypted.*ip addresses.*duration.*packet volume/i,
      },
      {
        locale: 'es' as const,
        createBtn: /crear nueva sala/i,
        startCall: /iniciar videollamada/i,
        cancelCall: /cancelar/i,
        badge: /turn externo · cloudflare/i,
        notice: /sala en modo normal.*videollamada.*extremo a extremo.*direcciones ip.*duración.*volumen de paquetes/i,
      },
      {
        locale: 'zh-CN' as const,
        createBtn: /创建新房间/i,
        startCall: /发起视频通话/i,
        cancelCall: /取消/i,
        badge: /外部 turn · cloudflare/i,
        notice: /标准模式房间.*视频通话.*端到端加密.*ip 地址.*时长.*数据包流量/i,
      },
    ];

    for (const c of cases) {
      const user = userEvent.setup();
      const hub = new InMemoryTransportHub();
      const runtime: RuntimeInfo = {
        runtimeMode: 'normal',
        turnConfigured: true,
        turnProvider: 'cloudflare',
      };

      const hostView = render(
        <App
          transport={hub.createTransport()}
          mediaPort={new FakeMediaPort()}
          initialLocale={c.locale}
          runtimeInfo={runtime}
        />,
      );
      const host = within(hostView.container);
      await user.click(host.getByRole('button', { name: c.createBtn }));
      await waitFor(() => {
        expect(host.getAllByText(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)[0]).toBeInTheDocument();
      });
      const inviteUrl = await copyHostInviteUrl(user, host);

      const guestView = render(
        <App
          transport={hub.createTransport()}
          mediaPort={new FakeMediaPort()}
          initialUrl={inviteUrl}
          initialLocale={c.locale}
          runtimeInfo={runtime}
        />,
      );
      const guest = within(guestView.container);

      await waitFor(() => {
        expect(guest.getByText(c.badge)).toBeInTheDocument();
      });
      expect(guest.getByRole('note')).toHaveTextContent(c.notice);

      await confirmMutualSas(user, host, guest);

      await user.click(guest.getByRole('button', { name: c.startCall }));
      const dialog = await guest.findByRole('dialog');
      expect(dialog.querySelector('[data-turn-preview-badge="true"]')).toHaveTextContent(c.badge);
      expect(dialog.querySelector('[data-turn-preview-notice="true"]')).toHaveTextContent(c.notice);
      await user.click(within(dialog).getByRole('button', { name: c.cancelCall }));

      hostView.unmount();
      guestView.unmount();
    }
  });
});
