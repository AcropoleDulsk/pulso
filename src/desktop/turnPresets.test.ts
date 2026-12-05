import { describe, expect, it } from 'vitest';
import {
  CLOUDFLARE_TURN_DEFAULT_URLS,
  DEFAULT_TURN_PRESET_ID,
  TURN_PRESETS,
  buildTurnConfigFromPreset,
  createInitialTurnPresetDrafts,
  getTurnPresetDefinition,
  parseTurnUrls,
} from './turnPresets';

describe('turnPresets', () => {
  it('defines the 4 RAM-only TURN presets with none as default and zero embedded credentials', () => {
    expect(DEFAULT_TURN_PRESET_ID).toBe('none');
    expect(TURN_PRESETS.map((preset) => [preset.id, preset.credentialMode])).toEqual([
      ['none', 'none'],
      ['cloudflare', 'static'],
      ['coturn', 'secret'],
      ['generic', 'static'],
    ]);

    expect(CLOUDFLARE_TURN_DEFAULT_URLS).toEqual([
      'turn:turn.cloudflare.com:3478?transport=udp',
      'turn:turn.cloudflare.com:3478?transport=tcp',
      'turns:turn.cloudflare.com:5349?transport=tcp',
    ]);

    expect(getTurnPresetDefinition('cloudflare').defaultUrls).toEqual(
      CLOUDFLARE_TURN_DEFAULT_URLS,
    );

    const drafts = createInitialTurnPresetDrafts();
    for (const preset of TURN_PRESETS) {
      expect(drafts[preset.id].username).toBe('');
      expect(drafts[preset.id].credential).toBe('');
      expect(drafts[preset.id].secret).toBe('');
    }
    expect(drafts.none.urlsText).toBe('');
    expect(drafts.cloudflare.urlsText).toBe(CLOUDFLARE_TURN_DEFAULT_URLS.join(', '));
    expect(drafts.coturn.urlsText).toBe('');
    expect(drafts.generic.urlsText).toBe('');
  });

  it('parses TURN URLs separated by commas or newlines and trims empty entries', () => {
    expect(
      parseTurnUrls(
        '  turn:turn.cloudflare.com:3478?transport=udp ,\n turns:turn.cloudflare.com:5349?transport=tcp \n , ',
      ),
    ).toEqual([
      'turn:turn.cloudflare.com:3478?transport=udp',
      'turns:turn.cloudflare.com:5349?transport=tcp',
    ]);
    expect(parseTurnUrls('  \n ,  ')).toEqual([]);
  });

  it('builds preset-scoped DesktopTurnConfig and strips incompatible fields', () => {
    expect(
      buildTurnConfigFromPreset('none', {
        urlsText: 'turn:turn.example.org:3478',
        username: 'alice',
        credential: 'pw',
        secret: 'shared',
      }),
    ).toBeUndefined();

    expect(
      buildTurnConfigFromPreset('cloudflare', {
        urlsText: CLOUDFLARE_TURN_DEFAULT_URLS.join(', '),
        username: '  cf-user  ',
        credential: '  cf-cred  ',
        secret: 'ignored-secret',
      }),
    ).toEqual({
      turnUrls: [...CLOUDFLARE_TURN_DEFAULT_URLS],
      turnUsername: 'cf-user',
      turnCredential: 'cf-cred',
    });

    expect(
      buildTurnConfigFromPreset('coturn', {
        urlsText: 'turn:turn.self.example:3478?transport=udp\nturns:turn.self.example:5349?transport=tcp',
        username: 'ignored-user',
        credential: 'ignored-cred',
        secret: '  coturn-hmac-secret  ',
      }),
    ).toEqual({
      turnUrls: [
        'turn:turn.self.example:3478?transport=udp',
        'turns:turn.self.example:5349?transport=tcp',
      ],
      turnSecret: 'coturn-hmac-secret',
    });

    expect(
      buildTurnConfigFromPreset('generic', {
        urlsText: 'turn:global.relay.metered.ca:80',
        username: 'metered-user',
        credential: 'metered-pass',
        secret: 'ignored-secret',
      }),
    ).toEqual({
      turnUrls: ['turn:global.relay.metered.ca:80'],
      turnUsername: 'metered-user',
      turnCredential: 'metered-pass',
    });

    expect(
      buildTurnConfigFromPreset('generic', {
        urlsText: '   ',
        username: '   ',
        credential: '',
        secret: 'ignored',
      }),
    ).toBeUndefined();
  });

  it('supports switching Cloudflare preset between manual and on-demand API credentials without embedded secrets', () => {
    const drafts = createInitialTurnPresetDrafts();
    expect(drafts.cloudflare.cloudflareAuthMode).toBe('manual');
    expect(drafts.cloudflare.cloudflareTurnKeyId).toBe('');
    expect(drafts.cloudflare.cloudflareApiToken).toBe('');

    expect(
      buildTurnConfigFromPreset('cloudflare', {
        urlsText: CLOUDFLARE_TURN_DEFAULT_URLS.join(', '),
        username: 'stale-manual-user',
        credential: 'stale-manual-cred',
        secret: 'ignored',
        cloudflareAuthMode: 'api',
        cloudflareTurnKeyId: '  cf-key-123  ',
        cloudflareApiToken: '  cf-tok-secret  ',
      }),
    ).toEqual({
      turnUrls: [...CLOUDFLARE_TURN_DEFAULT_URLS],
      cloudflareTurnKeyId: 'cf-key-123',
      cloudflareApiToken: 'cf-tok-secret',
    });

    expect(
      buildTurnConfigFromPreset('cloudflare', {
        urlsText: CLOUDFLARE_TURN_DEFAULT_URLS.join(', '),
        username: 'manual-user',
        credential: 'manual-cred',
        secret: 'ignored',
        cloudflareAuthMode: 'manual',
        cloudflareTurnKeyId: 'stale-key-id',
        cloudflareApiToken: 'stale-api-token',
      }),
    ).toEqual({
      turnUrls: [...CLOUDFLARE_TURN_DEFAULT_URLS],
      turnUsername: 'manual-user',
      turnCredential: 'manual-cred',
    });

    expect(
      buildTurnConfigFromPreset('cloudflare', {
        urlsText: '   ',
        username: '',
        credential: '',
        secret: '',
        cloudflareAuthMode: 'api',
        cloudflareTurnKeyId: '   ',
        cloudflareApiToken: '  ',
      }),
    ).toBeUndefined();
  });
});
