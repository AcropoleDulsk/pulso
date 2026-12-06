import { act, render, waitFor, within } from '../test/render';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../App';
import { FakeMediaPort } from '../media/FakeMediaPort';
import { confirmMutualSas, copyHostInviteUrl } from '../test/roomTestHelpers';
import { InMemoryTransportHub } from '../transport/InMemoryTransport';
import indexCss from '../index.css?raw';

async function setupConnectedRoom(options?: {
  confirmSas?: boolean;
  runtimeMode?: 'normal' | 'tor';
  onionAddress?: string;
}) {
  const user = userEvent.setup();
  const hub = new InMemoryTransportHub();
  const hostMedia = new FakeMediaPort();
  const guestMedia = new FakeMediaPort();

  const runtimeInfo =
    options?.runtimeMode === 'tor'
      ? {
          runtimeMode: 'tor' as const,
          onionAddress: options.onionAddress ?? `http://${'p'.repeat(56)}.onion`,
        }
      : { runtimeMode: 'normal' as const };

  const hostView = render(
    <App
      transport={hub.createTransport()}
      mediaPort={hostMedia}
      initialLocale="pt-br"
      runtimeInfo={runtimeInfo}
    />,
  );
  const guestView = render(
    <App
      transport={hub.createTransport()}
      mediaPort={guestMedia}
      initialLocale="pt-br"
      runtimeInfo={runtimeInfo}
    />,
  );

  const host = within(hostView.container);
  const guest = within(guestView.container);

  if (options?.runtimeMode === 'tor') {
    const modeGroup = host.getByRole('radiogroup', { name: /modo da sala/i });
    await user.click(within(modeGroup).getByRole('radio', { name: /modo tor/i }));
  }

  await user.type(host.getByLabelText(/seu nome/i), 'Ana');
  await user.click(host.getByRole('button', { name: /criar nova sala/i }));

  await waitFor(() => {
    expect(host.getByText(/sua sala foi criada!/i)).toBeInTheDocument();
  });

  const inviteUrl = await copyHostInviteUrl(user, host);

  await user.click(guest.getByLabelText(/link ou convite da sala/i));
  await user.paste(inviteUrl);
  await user.type(guest.getByLabelText(/seu nome/i), 'João');
  await user.click(guest.getByRole('button', { name: /entrar na sala/i }));

  await waitFor(() => {
    expect(host.getAllByText(/2 pessoas online/i).length).toBeGreaterThan(0);
  });

  if (options?.confirmSas !== false) {
    await confirmMutualSas(user, host, guest);
  }

  return { user, hub, hostView, guestView, host, guest, hostMedia };
}

describe('Ticket 01: Room anti-slop tokens, typography and base surfaces', () => {
  it('declares all DESIGN.md light and dark tokens, Tailwind v4 mappings, and .room-font-native rules while preserving Sinal Vital tokens', () => {
    // Preserve Sinal Vital tokens for out-of-scope screens
    expect(indexCss).toContain('--canvas: #f6f6fa;');
    expect(indexCss).toContain('--surface: #ffffff;');
    expect(indexCss).toContain('--accent: #5b3df5;');

    // :root tokens from DESIGN.md Section 3
    const expectedRootTokens = [
      '--bg-app-shell: #FFFFFF;',
      '--bg-chat-canvas: #EFEAE2;',
      '--bg-header: #FFFFFF;',
      '--bg-composer-bar: #FFFFFF;',
      '--bg-input: #FFFFFF;',
      '--bubble-incoming: #FFFFFF;',
      '--bubble-outgoing: #D9FDD3;',
      '--bubble-shadow: 0 1px 0.5px rgba(11, 20, 26, 0.13);',
      '--quote-bg-incoming: rgba(0, 0, 0, 0.04);',
      '--quote-bg-outgoing: rgba(0, 0, 0, 0.05);',
      '--text-primary: #111B21;',
      '--text-secondary: #667781;',
      '--text-meta: #667781;',
      '--border-subtle: rgba(11, 20, 26, 0.08);',
      '--accent-read: #53BDEB;',
      '--accent-delivered: #667781;',
      '--accent-primary: #00A884;',
      '--sender-1: #027EB5;',
      '--sender-2: #D85B2A;',
      '--sender-3: #8E44AD;',
      '--sender-4: #1F8A70;',
      '--sender-5: #C0392B;',
    ];
    for (const token of expectedRootTokens) {
      expect(indexCss).toContain(token);
    }

    // .dark overrides from DESIGN.md Section 3
    const expectedDarkTokens = [
      '--bg-app-shell: #111B21;',
      '--bg-chat-canvas: #0B141A;',
      '--bg-header: #202C33;',
      '--bg-composer-bar: #202C33;',
      '--bg-input: #2A3942;',
      '--bubble-incoming: #202C33;',
      '--bubble-outgoing: #005C4B;',
      '--bubble-shadow: 0 1px 0.5px rgba(0, 0, 0, 0.25);',
      '--quote-bg-incoming: rgba(0, 0, 0, 0.2);',
      '--quote-bg-outgoing: rgba(0, 0, 0, 0.2);',
      '--text-primary: #E9EDEF;',
      '--text-secondary: #8696A0;',
      '--text-meta: rgba(233, 237, 239, 0.6);',
      '--border-subtle: rgba(134, 150, 160, 0.15);',
    ];
    for (const token of expectedDarkTokens) {
      expect(indexCss).toContain(token);
    }

    // Tailwind v4 @theme inline mappings
    const expectedThemeMappings = [
      '--color-app-shell: var(--bg-app-shell);',
      '--color-chat-canvas: var(--bg-chat-canvas);',
      '--color-header: var(--bg-header);',
      '--color-composer-bar: var(--bg-composer-bar);',
      '--color-input: var(--bg-input);',
      '--color-bubble-incoming: var(--bubble-incoming);',
      '--color-bubble-outgoing: var(--bubble-outgoing);',
      '--color-quote-incoming: var(--quote-bg-incoming);',
      '--color-quote-outgoing: var(--quote-bg-outgoing);',
      '--color-text-primary: var(--text-primary);',
      '--color-text-secondary: var(--text-secondary);',
      '--color-text-meta: var(--text-meta);',
      '--color-border-subtle: var(--border-subtle);',
      '--color-accent-read: var(--accent-read);',
      '--color-accent-delivered: var(--accent-delivered);',
      '--color-accent-primary: var(--accent-primary);',
      '--color-sender-1: var(--sender-1);',
      '--color-sender-2: var(--sender-2);',
      '--color-sender-3: var(--sender-3);',
      '--color-sender-4: var(--sender-4);',
      '--color-sender-5: var(--sender-5);',
      '--shadow-bubble: var(--bubble-shadow);',
      '--font-room-system: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;',
    ];
    for (const mapping of expectedThemeMappings) {
      expect(indexCss).toContain(mapping);
    }

    // .room-font-native rules in @layer base
    expect(indexCss).toContain('.room-font-native');
    expect(indexCss).toContain('font-family: var(--font-room-system);');
    expect(indexCss).toContain('.font-cjk .room-font-native');
    expect(indexCss).toContain('[data-locale="zh-CN"] .room-font-native');
    expect(indexCss).toContain('.room-font-native .font-mono-tabular');
    expect(indexCss).toContain('outline: 2px solid var(--accent-primary);');
  });

  it('applies anti-slop room shell tokens, canvas surface, and solid mobile drawer without backdrop-blur or shadow-2xl', async () => {
    const { user, host, hostView } = await setupConnectedRoom();

    const roomShell = hostView.container.querySelector('.room-font-native');
    expect(roomShell).not.toBeNull();
    expect(roomShell?.className).toContain('bg-app-shell');
    expect(roomShell?.className).toContain('text-text-primary');
    expect(roomShell?.className).not.toContain('bg-[#F8F9FC]');
    expect(roomShell?.className).not.toContain('dark:bg-[#1A1C2A]');

    const mainChatColumn = host.getByRole('banner').parentElement;
    expect(mainChatColumn?.className).toContain('bg-chat-canvas');

    const header = host.getByRole('banner');
    const drawerBtn = within(header).getByRole('button', { name: /abrir painel da sala/i });
    await user.click(drawerBtn);

    const drawerDialog = await host.findByRole('dialog', { name: /barra lateral da sala/i });
    expect(drawerDialog).toHaveAttribute('id', 'mobile-room-sidebar');
    expect(drawerDialog.className).not.toContain('shadow-2xl');
    expect(drawerDialog.className).toContain('bg-app-shell');
    expect(drawerDialog.className).toContain('text-text-primary');
    expect(drawerDialog.className).toContain('border-border-subtle');

    const backdrop = drawerDialog.parentElement!;
    expect(backdrop.className).toContain('bg-overlay-backdrop');
    expect(backdrop.className).not.toContain('backdrop-blur');
  });

  it('renders Tor mode notice and awaiting_sas banner with crisp rounded-[8px] solid surfaces and zero purple slop', async () => {
    const { host, hostView } = await setupConnectedRoom({
      runtimeMode: 'tor',
      confirmSas: false,
    });

    await waitFor(() => {
      expect(hostView.container.querySelector('[data-sas-pending-banner="true"]')).not.toBeNull();
    });
    const sasPendingBanner = hostView.container.querySelector('[data-sas-pending-banner="true"]');
    expect(sasPendingBanner?.className).toContain('rounded-[8px]');

    const torNoticeText = hostView.container.querySelector('#tor-video-blocked-notice');
    expect(torNoticeText).not.toBeNull();
    const torBanner = torNoticeText?.parentElement;
    expect(torBanner?.className).toContain('rounded-[8px]');
    expect(torBanner?.className).toContain('border-border-subtle');
    expect(torBanner?.className).toContain('bg-app-shell');
    expect(torBanner?.className).toContain('text-text-primary');
    expect(torBanner?.innerHTML).not.toContain('purple-');
    expect(torBanner?.className).not.toContain('purple-');

    expect(host.getByRole('banner')).toBeInTheDocument();
  });

  it('uses solid semantic tokens on focus/hybrid video chat side panels and collapsed chat rail without purple icons', async () => {
    const { user, host, guest, hostView } = await setupConnectedRoom();

    // Start video call in hybrid layout
    await user.click(host.getByRole('button', { name: /iniciar chamada de vídeo/i }));
    const previewDialog = await host.findByRole('dialog', {
      name: /pré-visualização antes da chamada/i,
    });
    await user.click(within(previewDialog).getByRole('button', { name: /entrar com vídeo/i }));
    await host.findByRole('region', { name: /iniciar chamada de vídeo/i });

    // Hybrid chat pane border uses border-border-subtle
    const hybridChatPane = host.getByLabelText(/^mensagem efêmera$/i).closest('form')?.parentElement;
    expect(hybridChatPane?.className).toContain('md:border-border-subtle');

    // Guest joins call and mutes mic to trigger activeNotices banner on host
    await user.click(guest.getByRole('button', { name: /iniciar chamada de vídeo/i }));
    const guestPreview = await guest.findByRole('dialog', {
      name: /pré-visualização antes da chamada/i,
    });
    await user.click(within(guestPreview).getByRole('button', { name: /entrar com vídeo/i }));
    await guest.findByRole('region', { name: /iniciar chamada de vídeo/i });
    await user.click(guest.getByRole('button', { name: /silenciar microfone/i }));

    const muteNotice = await host.findByText(/joão silenciou o microfone/i);
    const noticeCard = muteNotice.closest('[role="status"]');
    expect(noticeCard?.className).toContain('rounded-[8px]');
    expect(noticeCard?.className).toContain('border-border-subtle');
    expect(noticeCard?.className).toContain('bg-app-shell');
    expect(noticeCard?.className).toContain('text-text-primary');
    expect(noticeCard?.className).toContain('shadow-bubble');

    // Switch layout to focus (collapsed chat rail by default)
    await user.click(host.getByRole('button', { name: /alternar layout/i }));
    await user.click(host.getByRole('menuitemradio', { name: /foco em vídeo/i }));
    const focusStage = hostView.container.querySelector('[data-call-layout="focus"]');
    expect(focusStage).not.toBeNull();

    const showMessagesBtn = host.getByRole('button', { name: /mostrar mensagens efêmeras/i });
    const railWrapper = showMessagesBtn.parentElement!;
    expect(railWrapper.className).toContain('border-border-subtle');
    expect(railWrapper.className).toContain('bg-app-shell');
    expect(showMessagesBtn.innerHTML).not.toContain('#5B3DF5');
    expect(showMessagesBtn.innerHTML).not.toContain('#818CF8');
    expect(showMessagesBtn.innerHTML).toContain('text-text-secondary');
    expect(showMessagesBtn.innerHTML).toContain('text-accent-primary');

    // Expand docked <aside>
    await user.click(showMessagesBtn);
    const dockedAside = hostView.container.querySelector('aside[aria-label="Mensagens efêmeras"]');
    expect(dockedAside).not.toBeNull();
    expect(dockedAside?.className).toContain('border-border-subtle');
    expect(dockedAside?.className).toContain('bg-app-shell');
    const asideHeader = dockedAside?.firstElementChild;
    expect(asideHeader?.className).toContain('bg-header');
    expect(asideHeader?.className).toContain('border-border-subtle');

    // Collapse back
    await user.click(host.getByRole('button', { name: /recolher mensagens efêmeras/i }));
    expect(hostView.container.querySelector('aside[aria-label="Mensagens efêmeras"]')).toBeNull();
  });

  it('preserves ScreenShield blur curtain, selection/contextmenu blocking, and replaces purple icon highlight with --accent-primary surface', async () => {
    const { user, host, hostView } = await setupConnectedRoom();

    await user.type(host.getByLabelText(/^mensagem efêmera$/i), 'Texto protegido{enter}');
    const msgEl = await host.findByText('Texto protegido');
    expect(msgEl.className).toContain('select-none');

    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    expect(msgEl.dispatchEvent(ctxEvent)).toBe(false);
    expect(ctxEvent.defaultPrevented).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });

    const curtainTitle = host.getByText(/conversa ocultada por privacidade/i);
    const curtain = curtainTitle.closest('[role="status"]');
    expect(curtain).not.toBeNull();
    expect(curtain?.className).toContain('backdrop-blur-md');
    expect(curtain?.className).toContain('bg-[#111B21]/80');
    expect(curtain?.className).toContain('dark:bg-[#0B141A]/85');

    // Shielded inner wrapper preserves blur-md
    const blurredWrapper = hostView.container.querySelector('[aria-hidden="true"].blur-md');
    expect(blurredWrapper).not.toBeNull();

    // Icon badge removes purple slop and uses accent-primary token surface
    const iconBadge = curtain?.querySelector('span[aria-hidden="true"]');
    expect(iconBadge).not.toBeNull();
    expect(iconBadge?.className).toContain('bg-accent-primary/15');
    expect(iconBadge?.className).toContain('border-accent-primary/35');
    expect(iconBadge?.className).toContain('text-[#E9EDEF]');
    expect(iconBadge?.className).not.toContain('#5B3DF5');
    expect(iconBadge?.className).not.toContain('text-indigo-200');

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(host.queryByText(/conversa ocultada por privacidade/i)).not.toBeInTheDocument();
  });
});
