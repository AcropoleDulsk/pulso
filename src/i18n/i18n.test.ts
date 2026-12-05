import { describe, expect, it } from 'vitest';
import {
  detectInitialLocale,
  formatRelativeTime,
  formatTurnProviderLabel,
  getDictionary,
  SUPPORTED_LOCALES,
} from './index';

describe('i18n core utilities', () => {
  it('detects supported locales from browser language preferences with pt-br fallback', () => {
    expect(detectInitialLocale(['pt-BR', 'en-US'])).toBe('pt-br');
    expect(detectInitialLocale(['pt'])).toBe('pt-br');
    expect(detectInitialLocale(['en-US', 'pt-BR'])).toBe('en');
    expect(detectInitialLocale(['en-GB'])).toBe('en');
    expect(detectInitialLocale(['es-ES', 'en'])).toBe('es');
    expect(detectInitialLocale(['es-419'])).toBe('es');
    expect(detectInitialLocale(['zh-CN', 'en'])).toBe('zh-CN');
    expect(detectInitialLocale(['zh-Hans'])).toBe('zh-CN');
    expect(detectInitialLocale(['fr-FR', 'de-DE'])).toBe('pt-br');
    expect(detectInitialLocale([])).toBe('pt-br');
  });

  it('provides complete dictionaries and localized default anonymous names for all 4 locales', () => {
    expect(SUPPORTED_LOCALES).toEqual(['pt-br', 'en', 'es', 'zh-CN']);

    expect(getDictionary('pt-br').defaultGuestName).toBe('Visitante');
    expect(getDictionary('en').defaultGuestName).toBe('Guest');
    expect(getDictionary('es').defaultGuestName).toBe('Invitado');
    expect(getDictionary('zh-CN').defaultGuestName).toBe('访客');

    for (const locale of SUPPORTED_LOCALES) {
      const dict = getDictionary(locale);
      expect(dict.localeCode).toBe(locale);
      expect(dict.brand.name).toBe('PULSO');
      expect(dict.entry.createButton.length).toBeGreaterThan(0);
      expect(dict.entry.torLauncherRequiredTitle.length).toBeGreaterThan(0);
      expect(dict.entry.torLauncherRequiredBody.length).toBeGreaterThan(0);
      expect(dict.entry.torLauncherCommand).toBe('npm run start:tor');
      expect(dict.entry.torRuntimeLockedNotice.length).toBeGreaterThan(0);
      expect(dict.entry.torStatusBootstrapping.length).toBeGreaterThan(0);
      expect(dict.entry.torStatusReady.length).toBeGreaterThan(0);
      expect(dict.entry.torStatusError.length).toBeGreaterThan(0);
      expect(dict.room.peopleOnline(2).length).toBeGreaterThan(0);
      expect(dict.room.statusReconnecting.length).toBeGreaterThan(0);
      expect(dict.room.reconnectingBanner.length).toBeGreaterThan(0);
      expect(dict.room.expiredReasonHardTtl.length).toBeGreaterThan(0);
      expect(dict.room.expiredReasonHostLeft.length).toBeGreaterThan(0);
      expect(dict.room.expiredReasonGraceTimeout.length).toBeGreaterThan(0);
      expect(dict.errors.rate_limited.length).toBeGreaterThan(0);
      expect(dict.errors.payload_too_large.length).toBeGreaterThan(0);
      expect(dict.errors.server_at_capacity.length).toBeGreaterThan(0);
      expect(dict.errors.mediaConnectionFailedNoTurn.length).toBeGreaterThan(0);
      expect(dict.errors.mediaConnectionFailedNoTurn).toMatch(/NAT/i);
      expect(dict.errors.mediaConnectionFailedNoTurn).toMatch(/TURN/i);
      expect(dict.errors.mediaDtlsFingerprintMismatch.length).toBeGreaterThan(0);
      expect(dict.errors.mediaE2eeUnsupported.length).toBeGreaterThan(0);
      expect(dict.videoCall.mediaE2eeVerifiedBadge.length).toBeGreaterThan(0);
      expect(dict.videoCall.mediaE2eeVerifyingBadge.length).toBeGreaterThan(0);
      expect(dict.videoCall.mediaE2eeBlockedBadge.length).toBeGreaterThan(0);
      expect(dict.videoCall.previewMediaE2eeReady.length).toBeGreaterThan(0);
      expect(dict.videoCall.previewMediaE2eeBlocked.length).toBeGreaterThan(0);
      expect(dict.tunnel.badge('Cloudflare')).toContain('Cloudflare');
      expect(dict.tunnel.transparencyNotice('Cloudflare')).toContain('Cloudflare');
      expect(dict.turn.badge('Cloudflare')).toContain('Cloudflare');
      expect(dict.turn.badge()).toMatch(/TURN/);
      expect(dict.turn.transparencyNotice('Cloudflare')).toContain('Cloudflare');
      expect(dict.turn.transparencyNotice()).toMatch(/TURN/);
      expect(dict.messages.typingIndicator('Ana').length).toBeGreaterThan(0);
      expect(dict.room.copyCompactInvite.length).toBeGreaterThan(0);
      expect(dict.room.compactInviteCopied.length).toBeGreaterThan(0);
      expect(dict.e2ee.verifiedBadge.length).toBeGreaterThan(0);
      expect(dict.e2ee.pendingBadge.length).toBeGreaterThan(0);
      expect(dict.e2ee.waitingBadge.length).toBeGreaterThan(0);
      expect(dict.e2ee.sasConfirmButton.length).toBeGreaterThan(0);
      expect(dict.e2ee.sasRejectButton.length).toBeGreaterThan(0);
      expect(dict.e2ee.pendingBanner.length).toBeGreaterThan(0);
      expect(dict.e2ee.mitmBlockedTitle.length).toBeGreaterThan(0);
      expect(dict.e2ee.mitmBlockedBody.length).toBeGreaterThan(0);
      expect(dict.e2ee.mitmBlockedAction.length).toBeGreaterThan(0);
    }

    expect(getDictionary('pt-br').tunnel.transparencyNotice('Cloudflare')).toMatch(
      /mensagens efêmeras/i,
    );
    expect(getDictionary('en').tunnel.transparencyNotice('Cloudflare')).toMatch(
      /ephemeral messages/i,
    );
    expect(getDictionary('es').tunnel.transparencyNotice('Cloudflare')).toMatch(
      /mensajes efímeros/i,
    );
    expect(getDictionary('zh-CN').tunnel.transparencyNotice('Cloudflare')).toMatch(
      /阅后即焚消息/,
    );

    expect(getDictionary('pt-br').errors.mediaConnectionFailedNoTurn).toMatch(
      /chamada de vídeo.*mensagens efêmeras/i,
    );
    expect(getDictionary('en').errors.mediaConnectionFailedNoTurn).toMatch(
      /video call.*ephemeral messages/i,
    );
    expect(getDictionary('es').errors.mediaConnectionFailedNoTurn).toMatch(
      /videollamada.*mensajes efímeros/i,
    );
    expect(getDictionary('zh-CN').errors.mediaConnectionFailedNoTurn).toMatch(
      /视频通话.*阅后即焚消息/,
    );

    expect(formatTurnProviderLabel('cloudflare')).toBe('Cloudflare');
    expect(formatTurnProviderLabel('metered')).toBe('Metered');
    expect(formatTurnProviderLabel('expressturn')).toBe('ExpressTURN');
    expect(formatTurnProviderLabel(undefined)).toBeUndefined();

    expect(getDictionary('pt-br').turn.transparencyNotice('Cloudflare')).toMatch(
      /Sala.*Modo Normal.*Chamada de Vídeo.*Anfitrião.*Convidado.*IP/i,
    );
    expect(getDictionary('en').turn.transparencyNotice('Cloudflare')).toMatch(
      /Normal Mode Room.*Video Call.*Host.*Guest.*IP/i,
    );
    expect(getDictionary('es').turn.transparencyNotice('Cloudflare')).toMatch(
      /Sala en Modo Normal.*Videollamada.*Anfitrión.*Invitado.*IP/i,
    );
    expect(getDictionary('zh-CN').turn.transparencyNotice('Cloudflare')).toMatch(
      /标准模式房间.*房主.*访客.*视频通话.*IP/,
    );
  });

  it('formats relative timestamps with Intl.RelativeTimeFormat across all 4 locales', () => {
    const now = 1_700_000_000_000;
    const twoMinutesAgo = now - 2 * 60 * 1000;

    expect(formatRelativeTime(now, now, 'pt-br')).toBe('agora');
    expect(formatRelativeTime(now, now, 'en')).toBe('now');
    expect(formatRelativeTime(now, now, 'es')).toBe('ahora');
    expect(formatRelativeTime(now, now, 'zh-CN')).toBe('现在');

    expect(formatRelativeTime(twoMinutesAgo, now, 'pt-br')).toMatch(/2\s*min/i);
    expect(formatRelativeTime(twoMinutesAgo, now, 'en')).toMatch(/2\s*min.*ago/i);
    expect(formatRelativeTime(twoMinutesAgo, now, 'es')).toMatch(/hace\s*2\s*min/i);
    expect(formatRelativeTime(twoMinutesAgo, now, 'zh-CN')).toMatch(/2分钟前/);
  });
});
