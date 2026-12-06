import { afterEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeContext';
import { render, within } from '../test/render';
import { RoomHeader } from './RoomHeader';

afterEach(() => {
  document.documentElement.classList.remove('dark', 'font-cjk');
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-locale');
  document.documentElement.lang = 'pt-BR';
});

function renderRoomHeader(
  overrides: Partial<React.ComponentProps<typeof RoomHeader>> = {},
  options: { locale?: 'pt-br' | 'en'; theme?: 'light' | 'dark' } = {},
) {
  const props: React.ComponentProps<typeof RoomHeader> = {
    roomCode: 'A1B2-C3D4',
    participants: [
      { id: 'host', displayName: 'Ana', role: 'host', online: true },
      { id: 'guest', displayName: 'João', role: 'guest', online: true },
    ],
    copiedLink: false,
    e2eeReady: true,
    e2eeState: 'verified',
    onCopyLink: vi.fn(),
    onOpenSas: vi.fn(),
    onLeaveRoom: vi.fn(),
    ...overrides,
  };

  return render(
    <I18nProvider initialLocale={options.locale ?? 'pt-br'}>
      <ThemeProvider initialTheme={options.theme ?? 'light'}>
        <RoomHeader {...props} />
      </ThemeProvider>
    </I18nProvider>,
  );
}

describe('RoomHeader anti-slop compact layout', () => {
  it('renders 59px header, 40px circular room monogram avatar, 16px title, and single-line truncated subtitle with zero purple/indigo slop', () => {
    const { container } = renderRoomHeader({
      roomCode: 'A1B2-C3D4',
      connectionStatus: 'connecting',
      tunnelActive: true,
      tunnelProvider: 'cloudflare',
      turnConfigured: true,
      turnProvider: 'metered',
      inactivityRemainingMs: 125_000,
      inactivityAlertLevel: 'warning',
    });

    const header = within(container).getByRole('banner');
    expect(header.className).toContain('h-[59px]');
    expect(header.className).toContain('min-h-[59px]');
    expect(header.className).toContain('px-4');
    expect(header.className).toContain('bg-header');
    expect(header.className).toContain('border-b');
    expect(header.className).toContain('border-border-subtle');
    expect(header.className).toContain('pulso-print-hide');
    expect(header.className).toContain('shrink-0');

    // Circular 40px x 40px monogram avatar
    const avatar = header.querySelector('div[aria-hidden="true"]');
    expect(avatar).not.toBeNull();
    expect(avatar?.textContent).toBe('A1');
    expect(avatar?.className).toContain('h-10');
    expect(avatar?.className).toContain('w-10');
    expect(avatar?.className).toContain('rounded-full');
    expect(avatar?.className).toContain('bg-accent-primary/15');
    expect(avatar?.className).toContain('text-accent-primary');

    // Title typography
    const heading = within(header).getByRole('heading', { level: 1, name: 'A1B2-C3D4' });
    expect(heading.className).toContain('font-mono-tabular');
    expect(heading.className).toContain('text-[16px]');
    expect(heading.className).toContain('font-medium');
    expect(heading.className).toContain('leading-[1.25]');
    expect(heading.className).toContain('text-text-primary');
    expect(heading.className).toContain('truncate');

    // Single-line truncated subtitle row with compact shrink-0 badges
    const statusBadge = header.querySelector('[data-connection-status="connecting"]');
    expect(statusBadge).not.toBeNull();
    expect(statusBadge?.className).toContain('shrink-0');
    expect(statusBadge?.className).not.toContain('indigo-');
    expect(statusBadge?.className).not.toContain('purple-');

    const subtitleRow = statusBadge?.parentElement;
    expect(subtitleRow?.className).toContain('text-[13px]');
    expect(subtitleRow?.className).toContain('leading-[1.2]');
    expect(subtitleRow?.className).toContain('text-text-secondary');
    expect(subtitleRow?.className).toContain('whitespace-nowrap');
    expect(subtitleRow?.className).toContain('overflow-x-auto');
    expect(subtitleRow?.className).not.toContain('overflow-hidden');
    expect(subtitleRow?.className).not.toContain('flex-wrap');
    expect(subtitleRow?.innerHTML).not.toContain('indigo-');
    expect(subtitleRow?.innerHTML).not.toContain('purple-');

    expect(header.querySelector('[data-inactivity-level="warning"]')).not.toBeNull();
    expect(header.querySelector('[data-tunnel-active="true"]')).not.toBeNull();
    expect(header.querySelector('[data-turn-active="true"]')).not.toBeNull();
  });

  it('falls back to PU monogram for non-alphanumeric roomCode and renders neutral Tor badge without purple slop', () => {
    const { container } = renderRoomHeader({
      roomCode: '---',
      roomMode: 'tor',
      tunnelActive: true,
      turnConfigured: true,
    });

    const header = within(container).getByRole('banner');
    const avatar = header.querySelector('div[aria-hidden="true"]');
    expect(avatar?.textContent).toBe('PU');

    const torBadge = header.querySelector('[data-room-mode="tor"]');
    expect(torBadge).not.toBeNull();
    expect(torBadge?.className).not.toContain('purple-');
    expect(header.querySelector('[data-tunnel-active="true"]')).toBeNull();
    expect(header.querySelector('[data-turn-active="true"]')).toBeNull();
  });

  it('renders borderless monochrome circular icon buttons (20px, strokeWidth 1.75) with sr-only accessible labels for E2EE, media E2EE, and copy link', () => {
    const onToggleMobileSidebar = vi.fn();
    const { container, rerender } = renderRoomHeader({
      onToggleMobileSidebar,
      mobileSidebarOpen: false,
      onStartVideoCall: vi.fn(),
      isCallActive: true,
      mediaE2eeActive: true,
      dtlsVerified: true,
      canCopyInvite: true,
      copiedLink: false,
      e2eeState: 'verified',
    });

    const header = within(container).getByRole('banner');

    // Mobile sidebar button is borderless circular monochrome
    const sidebarBtn = within(header).getByRole('button', { name: /abrir painel da sala/i });
    expect(sidebarBtn.className).toContain('h-10');
    expect(sidebarBtn.className).toContain('w-10');
    expect(sidebarBtn.className).toContain('rounded-full');
    expect(sidebarBtn.className).not.toContain('border');
    expect(sidebarBtn.className).not.toContain('#5B3DF5');
    const sidebarSvg = sidebarBtn.querySelector('svg');
    expect(sidebarSvg?.getAttribute('class')).toContain('h-5 w-5');
    expect(sidebarSvg?.getAttribute('stroke-width')).toBe('1.75');

    // Video call button: active call highlights icon with text-accent-primary, no colored card bg or border
    const videoBtn = within(header).getByRole('button', { name: /iniciar chamada de vídeo/i });
    expect(videoBtn.className).toContain('h-9');
    expect(videoBtn.className).toContain('w-9');
    expect(videoBtn.className).toContain('rounded-full');
    expect(videoBtn.className).toContain('text-accent-primary');
    expect(videoBtn.className).not.toContain('border');
    expect(videoBtn.className).not.toContain('bg-[#5B3DF5]');
    const videoSvg = videoBtn.querySelector('svg');
    expect(videoSvg?.getAttribute('class')).toContain('h-5 w-5');
    expect(videoSvg?.getAttribute('stroke-width')).toBe('1.75');

    // E2EE button preserves data-e2ee-state + sr-only label without card border/bg
    const e2eeBtn = header.querySelector('[data-e2ee-state="verified"]') as HTMLElement;
    expect(e2eeBtn).not.toBeNull();
    expect(e2eeBtn.className).toContain('h-9');
    expect(e2eeBtn.className).toContain('w-9');
    expect(e2eeBtn.className).toContain('rounded-full');
    expect(e2eeBtn.className).not.toContain('border');
    expect(e2eeBtn.querySelector('.sr-only')?.textContent).toMatch(
      /mensagens efêmeras e2ee \(pq\/t\)/i,
    );
    const e2eeSvg = e2eeBtn.querySelector('svg');
    expect(e2eeSvg?.getAttribute('class')).toContain('h-5 w-5');
    expect(e2eeSvg?.getAttribute('class')).toContain('text-text-primary');
    expect(e2eeSvg?.getAttribute('class')).not.toContain('text-accent-primary');
    expect(e2eeSvg?.getAttribute('stroke-width')).toBe('1.75');

    // Media E2EE indicator preserves data-media-e2ee-state + sr-only label without card border/bg
    const mediaBadge = header.querySelector('[data-media-e2ee-state="verified"]') as HTMLElement;
    expect(mediaBadge).not.toBeNull();
    expect(mediaBadge.className).toContain('h-9');
    expect(mediaBadge.className).toContain('w-9');
    expect(mediaBadge.className).toContain('rounded-full');
    expect(mediaBadge.className).not.toContain('border');
    expect(mediaBadge.querySelector('.sr-only')?.textContent).toMatch(
      /vídeo e2ee ativa \+ dtls-srtp/i,
    );
    const mediaSvg = mediaBadge.querySelector('svg');
    expect(mediaSvg?.getAttribute('class')).toContain('h-5 w-5');
    expect(mediaSvg?.getAttribute('class')).toContain('text-text-primary');
    expect(mediaSvg?.getAttribute('class')).not.toContain('text-accent-primary');
    expect(mediaSvg?.getAttribute('stroke-width')).toBe('1.75');

    // Copy link button has sr-only label and borderless circular monochrome classes
    const copyBtn = within(header).getByRole('button', { name: /copiar link de convite/i });
    expect(copyBtn.className).toContain('h-9');
    expect(copyBtn.className).toContain('w-9');
    expect(copyBtn.className).toContain('rounded-full');
    expect(copyBtn.className).not.toContain('border');
    expect(copyBtn.querySelector('.sr-only')?.textContent).toMatch(/copiar link de convite/i);
    expect(copyBtn.querySelector('svg')?.getAttribute('class')).toContain('h-5 w-5');
    expect(copyBtn.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.75');

    // Theme toggle, options menu button, and leave room button are borderless circular monochrome
    const themeBtn = within(header).getByRole('button', { name: /alternar para tema escuro/i });
    const menuBtn = within(header).getByRole('button', { name: /mais opções da sala/i });
    const leaveBtn = within(header).getByRole('button', { name: /sair da sala/i });
    for (const btn of [themeBtn, menuBtn, leaveBtn]) {
      expect(btn.className).toContain('h-9');
      expect(btn.className).toContain('w-9');
      expect(btn.className).toContain('rounded-full');
      expect(btn.className).not.toContain('border');
      expect(btn.className).not.toContain('#5B3DF5');
      expect(btn.querySelector('svg')?.getAttribute('class')).toContain('h-5 w-5');
      expect(btn.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.75');
    }

    // No purple/indigo/slop hex anywhere in closed header
    expect(header.innerHTML).not.toContain('#5B3DF5');
    expect(header.innerHTML).not.toContain('#818CF8');
    expect(header.innerHTML).not.toContain('#232638');
    expect(header.innerHTML).not.toContain('#1A1C2A');

    // Re-render with copiedLink=true and blocked video in Tor mode
    rerender(
      <I18nProvider initialLocale="pt-br">
        <ThemeProvider initialTheme="light">
          <RoomHeader
            roomCode="A1B2-C3D4"
            roomMode="tor"
            participants={[{ id: 'host', displayName: 'Ana', role: 'host', online: true }]}
            copiedLink={true}
            canCopyInvite={true}
            e2eeReady={false}
            e2eeState="awaiting_sas"
            onCopyLink={vi.fn()}
            onOpenSas={vi.fn()}
            onLeaveRoom={vi.fn()}
          />
        </ThemeProvider>
      </I18nProvider>,
    );

    const updatedHeader = within(container).getByRole('banner');
    const copiedBtn = within(updatedHeader).getByRole('button', { name: /link copiado!/i });
    expect(copiedBtn.querySelector('.sr-only')?.textContent).toMatch(/link copiado!/i);
    expect(copiedBtn.querySelector('svg')?.getAttribute('class')).toContain('text-accent-primary');

    const blockedVideoBtn = within(updatedHeader).getByRole('button', {
      name: /iniciar chamada de vídeo/i,
    });
    expect(blockedVideoBtn).toBeDisabled();
    expect(blockedVideoBtn).toHaveAttribute('aria-disabled', 'true');
    expect(blockedVideoBtn).toHaveAttribute('aria-describedby', 'tor-video-blocked-notice');
    expect(blockedVideoBtn.className).toContain('opacity-45');
    expect(blockedVideoBtn.className).toContain('cursor-not-allowed');

    const pendingE2eeSvg = updatedHeader.querySelector('[data-e2ee-state="awaiting_sas"] svg');
    expect(pendingE2eeSvg?.getAttribute('class')).toContain('text-text-secondary');
    expect(pendingE2eeSvg?.getAttribute('class')).not.toContain('text-amber-');
  });

  it('renders solid options ⋯ menu with border-border-subtle, shadow-bubble, rounded-[8px], and zero shadow-xl or #5B3DF5', async () => {
    const user = userEvent.setup();
    const onOpenSas = vi.fn();
    const onCopyLink = vi.fn();
    const onOpenSettings = vi.fn();
    const onLeaveRoom = vi.fn();

    const { container } = renderRoomHeader({
      onOpenSas,
      onCopyLink,
      onOpenSettings,
      onLeaveRoom,
      canCopyInvite: true,
    });

    const header = within(container).getByRole('banner');
    const menuTrigger = within(header).getByRole('button', { name: /mais opções da sala/i });
    await user.click(menuTrigger);

    const menu = within(header).getByRole('menu', { name: /mais opções da sala/i });
    expect(menu.className).toContain('rounded-[8px]');
    expect(menu.className).toContain('border-border-subtle');
    expect(menu.className).toContain('bg-app-shell');
    expect(menu.className).toContain('shadow-bubble');
    expect(menu.className).toContain('py-1.5');
    expect(menu.className).toContain('z-30');
    expect(menu.className).not.toContain('shadow-xl');
    expect(menu.className).not.toContain('rounded-2xl');
    expect(menu.className).not.toContain('#232638');
    expect(menu.innerHTML).not.toContain('#5B3DF5');
    expect(menu.innerHTML).not.toContain('#818CF8');
    expect(menu.innerHTML).not.toContain('#232638');

    const sasItem = within(menu).getByRole('menuitem', { name: /verificar código sas/i });
    expect(sasItem.className).toContain('text-text-primary');
    expect(sasItem.querySelector('svg')?.getAttribute('class')).toContain('text-text-secondary');
    expect(sasItem.querySelector('svg')?.getAttribute('class')).not.toContain('text-accent-primary');

    const checkedLocale = within(menu).getByRole('menuitemradio', { name: /português/i });
    expect(checkedLocale).toHaveAttribute('aria-checked', 'true');
    expect(checkedLocale.querySelector('svg')?.getAttribute('class')).toContain(
      'text-accent-primary',
    );

    const leaveItem = within(menu).getByRole('menuitem', { name: /sair da sala/i });
    expect(leaveItem.className).toContain('text-red-600');

    // Verify actions fire cleanly
    await user.click(sasItem);
    expect(onOpenSas).toHaveBeenCalledTimes(1);
    expect(within(header).queryByRole('menu')).not.toBeInTheDocument();

    await user.click(menuTrigger);
    await user.click(
      within(within(header).getByRole('menu')).getByRole('menuitem', {
        name: /copiar link de convite/i,
      }),
    );
    expect(onCopyLink).toHaveBeenCalledTimes(1);

    await user.click(menuTrigger);
    await user.click(
      within(within(header).getByRole('menu')).getByRole('menuitem', {
        name: /configurações de mídia e privacidade/i,
      }),
    );
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await user.click(menuTrigger);
    await user.click(
      within(within(header).getByRole('menu')).getByRole('menuitem', {
        name: /alternar para tema escuro/i,
      }),
    );
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    await user.click(menuTrigger);
    await user.click(
      within(within(header).getByRole('menu')).getByRole('menuitemradio', {
        name: /english/i,
      }),
    );
    expect(within(header).getByRole('button', { name: /more room options/i })).toBeInTheDocument();

    await user.click(within(header).getByRole('button', { name: /more room options/i }));
    await user.click(
      within(within(header).getByRole('menu')).getByRole('menuitem', { name: /leave room/i }),
    );
    expect(onLeaveRoom).toHaveBeenCalledTimes(1);
  });
});
