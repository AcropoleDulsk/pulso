import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '../test/render';
import { DesktopPanel } from './DesktopPanel';
import { fetchLatestReleaseManifest } from './tauriBridge';
import type { DesktopBridge, DesktopFlavor, DesktopLifecycleEvent, SidecarEvent } from './types';

interface MockDesktopBridgeHandle {
  bridge: DesktopBridge;
  emitSidecarEvent: (event: SidecarEvent) => void;
  emitLifecycleEvent: (event: DesktopLifecycleEvent) => void;
  startTorInstance: ReturnType<typeof vi.fn>;
  restartTorWithSnowflake: ReturnType<typeof vi.fn>;
  startLocalInstance: ReturnType<typeof vi.fn>;
  stopAndPurge: ReturnType<typeof vi.fn>;
  openInBrowser: ReturnType<typeof vi.fn>;
  checkUpdatesManual: ReturnType<typeof vi.fn>;
  probeTurnConnectivity: ReturnType<typeof vi.fn>;
}

function createMockBridge(
  flavor: DesktopFlavor,
  overrides: { appVersion?: string; torVersion?: string } = {},
): MockDesktopBridgeHandle {
  const sidecarListeners = new Set<(event: SidecarEvent) => void>();
  const lifecycleListeners = new Set<(event: DesktopLifecycleEvent) => void>();

  const startTorInstance = vi.fn().mockResolvedValue(undefined);
  const restartTorWithSnowflake = vi.fn().mockResolvedValue(undefined);
  const startLocalInstance = vi.fn().mockResolvedValue(undefined);
  const stopAndPurge = vi.fn().mockResolvedValue({ purgedDataDir: flavor === 'tor' });
  const openInBrowser = vi.fn().mockResolvedValue(undefined);
  const checkUpdatesManual = vi.fn().mockResolvedValue({
    latestVersion: '0.2.0',
    releaseUrl: 'https://github.com/gugaucb/pulso/releases/tag/v0.2.0',
    updateAvailable: true,
  });
  const probeTurnConnectivity = vi.fn().mockResolvedValue({
    ok: true,
    protocol: 'TLS',
    latencyMs: 42,
  });

  const bridge: DesktopBridge = {
    getFlavorInfo: vi.fn().mockResolvedValue({
      flavor,
      appVersion: overrides.appVersion ?? '0.1.0',
      torVersion: overrides.torVersion ?? (flavor === 'tor' ? '16.0' : undefined),
    }),
    startTorInstance,
    restartTorWithSnowflake,
    startLocalInstance,
    stopAndPurge,
    openInBrowser,
    checkUpdatesManual,
    ...(flavor === 'local' ? { probeTurnConnectivity } : {}),
    subscribeSidecarEvents: (listener) => {
      sidecarListeners.add(listener);
      return () => sidecarListeners.delete(listener);
    },
    subscribeLifecycleEvents: (listener) => {
      lifecycleListeners.add(listener);
      return () => lifecycleListeners.delete(listener);
    },
  };

  return {
    bridge,
    emitSidecarEvent: (event) => {
      act(() => {
        for (const listener of sidecarListeners) listener(event);
      });
    },
    emitLifecycleEvent: (event) => {
      act(() => {
        for (const listener of lifecycleListeners) listener(event);
      });
    },
    startTorInstance,
    restartTorWithSnowflake,
    startLocalInstance,
    stopAndPurge,
    openInBrowser,
    checkUpdatesManual,
    probeTurnConnectivity,
  };
}

describe('DesktopPanel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage?.clear?.();
    window.sessionStorage?.clear?.();
  });

  it('handles PULSO Tor pre-boot bridge selection, progress stages, room launch, purge, and zero clearnet requests', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const mock = createMockBridge('tor');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);

    await waitFor(() => {
      expect(screen.getByText(/PULSO Tor/i)).toBeInTheDocument();
    });

    // Version info + zero clearnet guarantee + Tor Browser manual update hint
    expect(screen.getByText(/v0\.1\.0/)).toBeInTheDocument();
    expect(screen.getByText(/Tor 16\.0/)).toBeInTheDocument();
    expect(screen.getByText(/zero requisições na clearnet/i)).toBeInTheDocument();
    expect(screen.getByText(/Tor Browser/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /verificar atualizações/i })).not.toBeInTheDocument();

    // 3 pre-boot modes
    const modeGroup = screen.getByRole('radiogroup', { name: /modo de conexão tor/i });
    const directRadio = within(modeGroup).getByRole('radio', { name: /conexão direta/i });
    const snowflakeRadio = within(modeGroup).getByRole('radio', { name: /snowflake embutido/i });
    const customRadio = within(modeGroup).getByRole('radio', { name: /bridge personalizada/i });

    expect(directRadio).toBeChecked();

    // Switch to custom bridge mode and verify BridgeDB/@GetBridgesBot/email hints
    await user.click(customRadio);
    expect(customRadio).toBeChecked();
    expect(screen.getByText(/bridges\.torproject\.org/i)).toBeInTheDocument();
    expect(screen.getByText(/@GetBridgesBot/i)).toBeInTheDocument();
    expect(screen.getByText(/bridges@torproject\.org/i)).toBeInTheDocument();
    expect(screen.getByText(/zero persistência entre sessões/i)).toBeInTheDocument();

    // Validation when custom bridge textarea is empty
    await user.click(screen.getByRole('button', { name: /iniciar instância tor/i }));
    expect(mock.startTorInstance).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/cole ao menos uma linha de bridge/i);

    // Switch to Snowflake and start
    await user.click(snowflakeRadio);
    await user.click(screen.getByRole('button', { name: /iniciar instância tor/i }));
    expect(mock.startTorInstance).toHaveBeenCalledWith({
      bridgeMode: 'snowflake',
      customBridges: undefined,
    });

    // Emit sidecar NDJSON events
    mock.emitSidecarEvent({
      event: 'listening',
      mode: 'tor',
      port: 41234,
      localUrl: 'http://127.0.0.1:41234',
      dataDir: '/tmp/pulso-tor-abc',
    });
    mock.emitSidecarEvent({
      event: 'tor_progress',
      phase: 'conn_pt',
      progress: 15,
      bridgeMode: 'snowflake',
    });

    await waitFor(() => {
      expect(screen.getByText(/conectando à ponte anti-censura/i)).toBeInTheDocument();
      expect(screen.getByText(/15%/)).toBeInTheDocument();
    });

    mock.emitSidecarEvent({
      event: 'tor_progress',
      phase: 'hs_desc',
      progress: 100,
      bridgeMode: 'snowflake',
      hsDescAction: 'UPLOAD',
    });
    await waitFor(() => {
      expect(screen.getByText(/publicando endereço \.onion/i)).toBeInTheDocument();
    });

    const onionUrl = `http://${'a'.repeat(56)}.onion`;
    mock.emitSidecarEvent({
      event: 'tor_ready',
      onionAddress: onionUrl,
      bridgeMode: 'snowflake',
    });

    await waitFor(() => {
      expect(screen.getByText(onionUrl)).toBeInTheDocument();
    });

    // Open in browser
    await user.click(screen.getByRole('button', { name: /abrir sala no navegador/i }));
    expect(mock.openInBrowser).toHaveBeenCalledWith('http://127.0.0.1:41234');

    // Stop and purge
    await user.click(screen.getByRole('button', { name: /encerrar e purgar rastro/i }));
    expect(mock.stopAndPurge).toHaveBeenCalledTimes(1);

    mock.emitSidecarEvent({ event: 'stopped', purgedDataDir: true });
    await waitFor(() => {
      expect(screen.getByText(/rastro temporário purgado/i)).toBeInTheDocument();
    });

    // Zero clearnet requests and zero storage persistence
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);
  });

  it('passes custom bridges only in RAM and recovers from Tor stall with 1-click Snowflake restart or custom bridge switch', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('tor');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Tor/i)).toBeInTheDocument());

    // Start in direct mode
    await user.click(screen.getByRole('button', { name: /iniciar instância tor/i }));
    expect(mock.startTorInstance).toHaveBeenCalledWith({
      bridgeMode: 'direct',
      customBridges: undefined,
    });

    // Simulate stall on direct connection
    mock.emitSidecarEvent({
      event: 'tor_stall',
      reason: 'bootstrap_stalled',
      bridgeMode: 'direct',
      progress: 10,
      bootstrapReason: 'connect_failed',
    });

    await waitFor(() => {
      expect(screen.getByText(/a rede pode estar bloqueando o tor/i)).toBeInTheDocument();
    });

    // 1-click restart with Snowflake
    await user.click(
      screen.getByRole('button', { name: /reiniciar com snowflake \(anti-censura\)/i }),
    );
    expect(mock.restartTorWithSnowflake).toHaveBeenCalledTimes(1);

    // Simulate stall again and switch to custom bridge
    mock.emitSidecarEvent({
      event: 'tor_stall',
      reason: 'warn_bootstrap',
      bridgeMode: 'snowflake',
      progress: 20,
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /colar bridge personalizada/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /colar bridge personalizada/i }));
    expect(mock.stopAndPurge).toHaveBeenCalledTimes(1);

    const bridgeLine = 'obfs4 198.51.100.42:443 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA cert=test iat-mode=0';
    const textarea = await screen.findByLabelText(/linhas de bridge/i);
    await user.type(textarea, bridgeLine);
    await user.click(screen.getByRole('button', { name: /iniciar instância tor/i }));

    expect(mock.startTorInstance).toHaveBeenLastCalledWith({
      bridgeMode: 'custom',
      customBridges: bridgeLine,
    });
    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);
  });

  it('handles PULSO Local / Tunnel opt-in flow, RAM-only TURN credentials, manual update check, and tray minimize notice', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const mock = createMockBridge('local', { appVersion: '0.1.0' });

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);

    await waitFor(() => {
      expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument();
    });

    // Never performs automatic background update check on mount
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mock.checkUpdatesManual).not.toHaveBeenCalled();
    expect(screen.getByText(/modelo de confiança do túnel/i)).toBeInTheDocument();
    expect(screen.getByText(/cloudflare/i)).toBeInTheDocument();

    // Open collapsible Opções avançadas, select generic TURN preset, and enter RAM-only TURN credentials
    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    await user.click(screen.getByRole('radio', { name: /turn genérico/i }));
    await user.type(screen.getByLabelText(/urls turn/i), 'turn:turn.example.org:3478');
    await user.type(screen.getByLabelText(/usuário turn/i), 'alice');
    await user.type(screen.getByLabelText(/credencial turn/i), 'ram-secret');

    // Opt-in 1-click start with tunnel
    await user.click(screen.getByRole('button', { name: /iniciar instância com túnel/i }));
    expect(mock.startLocalInstance).toHaveBeenCalledWith({
      enableTunnel: true,
      turnConfig: {
        turnUrls: ['turn:turn.example.org:3478'],
        turnUsername: 'alice',
        turnCredential: 'ram-secret',
      },
    });

    mock.emitSidecarEvent({
      event: 'listening',
      mode: 'local',
      port: 39120,
      localUrl: 'http://127.0.0.1:39120',
      tunnelEnabled: true,
    });
    mock.emitSidecarEvent({ event: 'tunnel_starting', provider: 'cloudflare' });
    mock.emitSidecarEvent({
      event: 'tunnel_ready',
      provider: 'cloudflare',
      publicOrigin: 'https://pulso-demo.trycloudflare.com',
    });

    await waitFor(() => {
      expect(screen.getByText(/túnel cloudflare ativo/i)).toBeInTheDocument();
      expect(screen.getByText(/https:\/\/pulso-demo\.trycloudflare\.com/)).toBeInTheDocument();
    });

    // Tray minimize notice
    mock.emitLifecycleEvent({ event: 'window_minimized_to_tray' });
    await waitFor(() => {
      expect(screen.getByText(/bandeja do sistema/i)).toBeInTheDocument();
    });

    // Manual on-demand update check
    await user.click(screen.getByRole('button', { name: /verificar atualizações/i }));
    await waitFor(() => {
      expect(mock.checkUpdatesManual).toHaveBeenCalledTimes(1);
      expect(mock.openInBrowser).toHaveBeenCalledWith(
        'https://github.com/gugaucb/pulso/releases/tag/v0.2.0',
      );
      expect(screen.getByText(/nova versão v0\.2\.0 disponível/i)).toBeInTheDocument();
    });

    // Zero storage persistence for TURN secrets
    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);
  });

  it('performs exactly one GET request when fetchLatestReleaseManifest is triggered manually', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v0.3.0',
        html_url: 'https://github.com/gugaucb/pulso/releases/tag/v0.3.0',
      }),
    });

    const result = await fetchLatestReleaseManifest(
      '0.1.0',
      'https://api.github.com/repos/gugaucb/pulso/releases/latest',
      fetchMock as unknown as typeof fetch,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/gugaucb/pulso/releases/latest',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(result).toEqual({
      latestVersion: '0.3.0',
      releaseUrl: 'https://github.com/gugaucb/pulso/releases/tag/v0.3.0',
      updateAvailable: true,
    });
  });

  it('renders canonical GLOSSARY vocabulary across all 4 locales (pt-br, en, es, zh-CN)', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    const localeSelect = screen.getByLabelText(/idioma/i);

    await user.selectOptions(localeSelect, 'en');
    expect(screen.getByRole('button', { name: /start instance with tunnel/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /check for updates/i })).toBeInTheDocument();

    await user.selectOptions(localeSelect, 'es');
    expect(screen.getByRole('button', { name: /iniciar instancia con túnel/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /buscar actualizaciones/i })).toBeInTheDocument();

    await user.selectOptions(localeSelect, 'zh-CN');
    expect(screen.getByRole('button', { name: /启动实例并开启隧道/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /检查更新/i })).toBeInTheDocument();
  });

  it('defaults to Nenhum (apenas STUN P2P), hides credential fields, and displays RAM + Video Call metadata notice', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));

    const presetGroup = screen.getByRole('radiogroup', { name: /preset turn em ram/i });
    const noneRadio = within(presetGroup).getByRole('radio', { name: /nenhum \(apenas stun p2p\)/i });
    expect(noneRadio).toBeChecked();

    expect(screen.getByText(/permanecem apenas em ram/i)).toBeInTheDocument();
    expect(screen.getByText(/apenas a chamada de vídeo usa o turn configurado/i)).toBeInTheDocument();
    expect(screen.getByText(/operador do turn observa endereços ip/i)).toBeInTheDocument();

    expect(screen.queryByLabelText(/urls turn/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/usuário turn/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/credencial turn/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^segredo compartilhado turn_secret$/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /iniciar apenas local/i }));
    expect(mock.startLocalInstance).toHaveBeenCalledWith({
      enableTunnel: false,
      turnConfig: undefined,
    });
  });

  it('pre-fills editable Cloudflare Anycast URLs with zero embedded credentials and allows Host manual override', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    await user.click(screen.getByRole('radio', { name: /cloudflare realtime turn \(1\.000 gb\/mês\)/i }));

    const urlsInput = screen.getByLabelText(/urls turn/i) as HTMLTextAreaElement;
    const usernameInput = screen.getByLabelText(/usuário turn/i) as HTMLInputElement;
    const credentialInput = screen.getByLabelText(/credencial turn/i) as HTMLInputElement;

    expect(urlsInput.value).toContain('turn:turn.cloudflare.com:3478?transport=udp');
    expect(urlsInput.value).toContain('turn:turn.cloudflare.com:3478?transport=tcp');
    expect(urlsInput.value).toContain('turns:turn.cloudflare.com:5349?transport=tcp');
    expect(usernameInput.value).toBe('');
    expect(credentialInput.value).toBe('');
    expect(screen.queryByLabelText(/^segredo compartilhado turn_secret$/i)).not.toBeInTheDocument();

    // Host manually overrides pre-filled URLs and enters credentials in RAM
    await user.clear(urlsInput);
    await user.type(urlsInput, 'turns:custom.cloudflare.example:5349?transport=tcp');
    await user.type(usernameInput, 'cf-key-user');
    await user.type(credentialInput, 'cf-ram-token');

    await user.click(screen.getByRole('button', { name: /iniciar apenas local/i }));
    expect(mock.startLocalInstance).toHaveBeenCalledWith({
      enableTunnel: false,
      turnConfig: {
        turnUrls: ['turns:custom.cloudflare.example:5349?transport=tcp'],
        turnUsername: 'cf-key-user',
        turnCredential: 'cf-ram-token',
      },
    });
    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);
  });

  it('shows only TURN_SECRET for coturn preset and clears TURN payload when switching back to Nenhum', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));

    // Visit Cloudflare first, then switch to coturn to verify drafts stay isolated
    await user.click(screen.getByRole('radio', { name: /cloudflare realtime turn/i }));
    await user.click(screen.getByRole('radio', { name: /coturn próprio \(turn_secret\)/i }));

    const urlsInput = screen.getByLabelText(/urls turn/i) as HTMLTextAreaElement;
    const secretInput = screen.getByLabelText(/^segredo compartilhado turn_secret$/i) as HTMLInputElement;
    expect(urlsInput.value).toBe('');
    expect(secretInput.value).toBe('');
    expect(screen.queryByLabelText(/usuário turn/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/credencial turn/i)).not.toBeInTheDocument();

    await user.type(urlsInput, 'turn:coturn.example.org:3478?transport=udp');
    await user.type(secretInput, 'shared-hmac-ram');

    // Switch back to None -> hides fields and sends undefined
    await user.click(screen.getByRole('radio', { name: /nenhum \(apenas stun p2p\)/i }));
    expect(screen.queryByLabelText(/urls turn/i)).not.toBeInTheDocument();

    // Switch back to coturn -> preserved in RAM and starts cleanly
    await user.click(screen.getByRole('radio', { name: /coturn próprio \(turn_secret\)/i }));
    await user.click(screen.getByRole('button', { name: /iniciar apenas local/i }));

    expect(mock.startLocalInstance).toHaveBeenCalledWith({
      enableTunnel: false,
      turnConfig: {
        turnUrls: ['turn:coturn.example.org:3478?transport=udp'],
        turnSecret: 'shared-hmac-ram',
      },
    });
  });

  it('localizes TURN preset labels, RAM notice, and metadata notice across all 4 locales', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    const localeSelect = screen.getByLabelText(/idioma/i);

    await user.selectOptions(localeSelect, 'en');
    expect(screen.getByRole('radio', { name: /none \(stun p2p only\)/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /cloudflare realtime turn \(1,000 gb\/month\)/i })).toBeInTheDocument();
    expect(screen.getByText(/only video calls use the configured turn relay/i)).toBeInTheDocument();

    await user.selectOptions(localeSelect, 'es');
    expect(screen.getByRole('radio', { name: /ninguno \(solo stun p2p\)/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /cloudflare realtime turn \(1\.000 gb\/mes\)/i })).toBeInTheDocument();
    expect(screen.getByText(/solo la videollamada usa el turn configurado/i)).toBeInTheDocument();

    await user.selectOptions(localeSelect, 'zh-CN');
    expect(screen.getByRole('radio', { name: /无（仅 stun p2p）/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /cloudflare realtime turn（1,000 gb\/月）/i })).toBeInTheDocument();
    expect(screen.getByText(/仅视频通话会使用所配置的 turn 中继/i)).toBeInTheDocument();
  });

  it('never renders TURN options, presets, or inputs in PULSO Tor flavor', async () => {
    const mock = createMockBridge('tor');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Tor/i)).toBeInTheDocument());

    expect(screen.queryByRole('button', { name: /opções avançadas/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: /turn/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/cloudflare realtime turn/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/urls turn/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/turn_secret/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /testar conectividade turn/i }),
    ).not.toBeInTheDocument();
  });

  it('shows Testar conectividade TURN only when a turn:/turns: URL is entered, never auto-probes, and disables while invalid or running', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');
    let resolveProbe!: (value: { ok: true; protocol: 'UDP'; latencyMs: number }) => void;
    mock.probeTurnConnectivity.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve;
        }),
    );

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    // Zero automatic probes on mount
    expect(mock.probeTurnConnectivity).not.toHaveBeenCalled();

    // Expand advanced options -> still zero probes and button hidden under Nenhum
    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    expect(mock.probeTurnConnectivity).not.toHaveBeenCalled();
    expect(
      screen.queryByRole('button', { name: /testar conectividade turn/i }),
    ).not.toBeInTheDocument();

    // Select generic preset (empty URLs) -> button still hidden
    await user.click(screen.getByRole('radio', { name: /turn genérico/i }));
    expect(
      screen.queryByRole('button', { name: /testar conectividade turn/i }),
    ).not.toBeInTheDocument();

    // Type incomplete turn: URL -> button appears but disabled
    const urlsInput = screen.getByLabelText(/urls turn/i);
    await user.type(urlsInput, 'turn:');
    const testButton = screen.getByRole('button', { name: /testar conectividade turn/i });
    expect(testButton).toBeDisabled();
    expect(mock.probeTurnConnectivity).not.toHaveBeenCalled();

    // Complete valid URL and credentials -> button enabled, still zero auto-probes
    await user.type(urlsInput, 'relay.example.org:3478?transport=udp');
    await user.type(screen.getByLabelText(/usuário turn/i), 'alice');
    await user.type(screen.getByLabelText(/credencial turn/i), 'super-secret-token');
    expect(testButton).toBeEnabled();
    expect(mock.probeTurnConnectivity).not.toHaveBeenCalled();

    // Click triggers on-demand probe and disables button while running
    await user.click(testButton);
    expect(mock.probeTurnConnectivity).toHaveBeenCalledTimes(1);
    expect(mock.probeTurnConnectivity).toHaveBeenCalledWith(
      {
        turnUrls: ['turn:relay.example.org:3478?transport=udp'],
        turnUsername: 'alice',
        turnCredential: 'super-secret-token',
      },
      expect.any(AbortSignal),
    );
    expect(
      screen.getByRole('button', { name: /testando conectividade turn/i }),
    ).toBeDisabled();

    resolveProbe({ ok: true, protocol: 'UDP', latencyMs: 37 });
    await waitFor(() => {
      expect(
        screen.getByText(/conectividade turn confirmada: candidato relay alocado via udp em 37 ms/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /testar conectividade turn/i })).toBeEnabled();
    expect(document.body.textContent).not.toContain('super-secret-token');
  });

  it('displays localized diagnostics for auth_failed, invalid_url, and timeout_or_blocked without leaking secrets across all 4 locales', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    await user.click(screen.getByRole('radio', { name: /coturn próprio \(turn_secret\)/i }));
    await user.type(screen.getByLabelText(/urls turn/i), 'turn:coturn.example.org:3478?transport=udp');
    await user.type(screen.getByLabelText(/^segredo compartilhado turn_secret$/i), 'top-ram-secret-99');

    // Auth failure in PT-BR
    mock.probeTurnConnectivity.mockResolvedValueOnce({ ok: false, code: 'auth_failed' });
    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        /falha de autenticação no servidor turn/i,
      );
    });
    expect(document.body.textContent).not.toContain('top-ram-secret-99');

    // Timeout/block in EN
    const localeSelect = screen.getByLabelText(/idioma/i);
    await user.selectOptions(localeSelect, 'en');
    mock.probeTurnConnectivity.mockResolvedValueOnce({ ok: false, code: 'timeout_or_blocked' });
    await user.click(screen.getByRole('button', { name: /test turn connectivity/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/timed out or blocked/i);
    });

    // Invalid URL in ES
    await user.selectOptions(localeSelect, 'es');
    mock.probeTurnConnectivity.mockResolvedValueOnce({ ok: false, code: 'invalid_url' });
    await user.click(screen.getByRole('button', { name: /probar conectividad turn/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/url turn malformada/i);
    });

    // Success in ZH-CN
    await user.selectOptions(localeSelect, 'zh-CN');
    mock.probeTurnConnectivity.mockResolvedValueOnce({ ok: true, protocol: 'TLS', latencyMs: 64 });
    await user.click(screen.getByRole('button', { name: /测试 turn 连通性/i }));
    await waitFor(() => {
      expect(screen.getByText(/TURN 连通性已确认.*TLS.*64 ms/i)).toBeInTheDocument();
    });

    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);
  });

  it('aborts an in-flight TURN probe cleanly when editing fields, starting the instance, or unmounting', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');
    const capturedSignals: AbortSignal[] = [];
    mock.probeTurnConnectivity.mockImplementation(
      (_cfg: unknown, signal?: AbortSignal) =>
        new Promise((resolve) => {
          if (signal) {
            capturedSignals.push(signal);
            signal.addEventListener('abort', () => resolve({ ok: false, code: 'cancelled' }), {
              once: true,
            });
          }
        }),
    );

    const view = render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    await user.click(screen.getByRole('radio', { name: /cloudflare realtime turn/i }));
    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));

    expect(capturedSignals).toHaveLength(1);
    expect(capturedSignals[0].aborted).toBe(false);

    // Editing credential cancels active probe
    await user.type(screen.getByLabelText(/usuário turn/i), 'u');
    expect(capturedSignals[0].aborted).toBe(true);

    // Trigger another probe then start local instance -> cancels active probe cleanly
    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));
    expect(capturedSignals).toHaveLength(2);
    expect(capturedSignals[1].aborted).toBe(false);

    await user.click(screen.getByRole('button', { name: /iniciar apenas local/i }));
    expect(capturedSignals[1].aborted).toBe(true);

    // Reset back to idle, trigger another probe then unmount -> cancels cleanly
    mock.emitSidecarEvent({ event: 'stopped', purgedDataDir: false });
    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));
    expect(capturedSignals).toHaveLength(3);
    expect(capturedSignals[2].aborted).toBe(false);

    view.unmount();
    expect(capturedSignals[2].aborted).toBe(true);
  });

  it('allows toggling Cloudflare Realtime TURN between manual and API mode in RAM, validates inputs, runs combined probe, and never auto-requests', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const mock = createMockBridge('local');

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    await user.click(screen.getByRole('radio', { name: /cloudflare realtime turn/i }));

    // Zero automatic requests on preset selection
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mock.probeTurnConnectivity).not.toHaveBeenCalled();

    // Default inside Cloudflare preset is manual (Usuário TURN + Credencial TURN)
    const authModeGroup = screen.getByRole('radiogroup', { name: /modo de credencial cloudflare/i });
    const manualRadio = within(authModeGroup).getByRole('radio', {
      name: /usuário e credencial prontos/i,
    });
    const apiRadio = within(authModeGroup).getByRole('radio', {
      name: /gerar sob demanda \(turn key id \+ api token\)/i,
    });
    expect(manualRadio).toBeChecked();
    expect(screen.getByLabelText(/usuário turn/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^turn key id \(cloudflare\)$/i)).not.toBeInTheDocument();

    // Switch to API mode -> hides manual fields, shows TURN Key ID + API Token, still zero requests
    await user.click(apiRadio);
    expect(apiRadio).toBeChecked();
    expect(screen.queryByLabelText(/usuário turn/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/credencial turn/i)).not.toBeInTheDocument();
    const keyIdInput = screen.getByLabelText(/^turn key id \(cloudflare\)$/i);
    const apiTokenInput = screen.getByLabelText(/^api token \(cloudflare\)$/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mock.probeTurnConnectivity).not.toHaveBeenCalled();

    // Starting Instance without valid Key ID / API Token shows validation error without spawning
    await user.click(screen.getByRole('button', { name: /iniciar apenas local/i }));
    expect(mock.startLocalInstance).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/turn key id.*api token/i);

    // Enter Key ID and API Token -> still zero auto-requests
    await user.type(keyIdInput, 'cf_key_2b9c5ee7');
    await user.type(apiTokenInput, 'cf-secret-api-token-77');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mock.probeTurnConnectivity).not.toHaveBeenCalled();

    // On-demand probe displays Cloudflare-specific error codes and combined success without leaking secrets
    mock.probeTurnConnectivity.mockResolvedValueOnce({
      ok: false,
      code: 'cloudflare_invalid_credentials',
    });
    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));
    expect(mock.probeTurnConnectivity).toHaveBeenCalledWith(
      {
        turnUrls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turn:turn.cloudflare.com:3478?transport=tcp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
        ],
        cloudflareTurnKeyId: 'cf_key_2b9c5ee7',
        cloudflareApiToken: 'cf-secret-api-token-77',
      },
      expect.any(AbortSignal),
    );
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/turn key id ou api token/i);
    });
    expect(document.body.textContent).not.toContain('cf-secret-api-token-77');

    mock.probeTurnConnectivity.mockResolvedValueOnce({
      ok: false,
      code: 'cloudflare_network_error',
    });
    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/erro de rede ao consultar a api/i);
    });

    mock.probeTurnConnectivity.mockResolvedValueOnce({
      ok: true,
      protocol: 'TLS',
      latencyMs: 29,
    });
    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/conectividade turn confirmada: candidato relay alocado via tls em 29 ms/i),
      ).toBeInTheDocument();
    });

    // Start local Instance passes Cloudflare Key ID and API Token only in RAM
    await user.click(screen.getByRole('button', { name: /iniciar instância com túnel/i }));
    expect(mock.startLocalInstance).toHaveBeenCalledWith({
      enableTunnel: true,
      turnConfig: {
        turnUrls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turn:turn.cloudflare.com:3478?transport=tcp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
        ],
        cloudflareTurnKeyId: 'cf_key_2b9c5ee7',
        cloudflareApiToken: 'cf-secret-api-token-77',
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);
  });

  it('localizes Cloudflare API mode fields and errors across all 4 locales and excludes them completely in PULSO Tor', async () => {
    const user = userEvent.setup();
    const localMock = createMockBridge('local');
    const localView = render(<DesktopPanel bridge={localMock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    await user.click(screen.getByRole('radio', { name: /cloudflare realtime turn/i }));
    await user.click(
      screen.getByRole('radio', { name: /gerar sob demanda \(turn key id \+ api token\)/i }),
    );
    await user.type(screen.getByLabelText(/^turn key id \(cloudflare\)$/i), 'cf_key');
    await user.type(screen.getByLabelText(/^api token \(cloudflare\)$/i), 'cf_tok');

    const localeSelect = screen.getByLabelText(/idioma/i);

    await user.selectOptions(localeSelect, 'en');
    localMock.probeTurnConnectivity.mockResolvedValueOnce({
      ok: false,
      code: 'cloudflare_invalid_credentials',
    });
    await user.click(screen.getByRole('button', { name: /test turn connectivity/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/invalid cloudflare turn key id or api token/i);
    });

    await user.selectOptions(localeSelect, 'es');
    localMock.probeTurnConnectivity.mockResolvedValueOnce({
      ok: false,
      code: 'cloudflare_network_error',
    });
    await user.click(screen.getByRole('button', { name: /probar conectividad turn/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/error de red al consultar la api/i);
    });

    await user.selectOptions(localeSelect, 'zh-CN');
    expect(screen.getByLabelText(/^turn key id（cloudflare）$/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^api token（cloudflare）$/i)).toBeInTheDocument();

    // Sidecar startup error code maps cleanly to localized text
    localMock.emitSidecarEvent({
      event: 'error',
      code: 'cloudflare_invalid_credentials',
      message: 'Invalid Cloudflare TURN Key ID or API Token',
    });
    await waitFor(() => {
      expect(
        screen
          .getAllByRole('alert')
          .some((el) => /cloudflare turn key id 或 api token 无效/i.test(el.textContent ?? '')),
      ).toBe(true);
    });
    localView.unmount();

    // PULSO Tor renders zero Cloudflare TURN fields
    const torMock = createMockBridge('tor');
    render(<DesktopPanel bridge={torMock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Tor/i)).toBeInTheDocument());
    expect(screen.queryByLabelText(/turn key id/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/api token/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: /cloudflare/i })).not.toBeInTheDocument();
  });

  it('aborts an in-flight probe cleanly when editing Cloudflare Key ID/Token or switching auth mode', async () => {
    const user = userEvent.setup();
    const mock = createMockBridge('local');
    const capturedSignals: AbortSignal[] = [];
    mock.probeTurnConnectivity.mockImplementation(
      (_cfg: unknown, signal?: AbortSignal) =>
        new Promise((resolve) => {
          if (signal) {
            capturedSignals.push(signal);
            signal.addEventListener('abort', () => resolve({ ok: false, code: 'cancelled' }), {
              once: true,
            });
          }
        }),
    );

    render(<DesktopPanel bridge={mock.bridge} initialLocale="pt-br" />);
    await waitFor(() => expect(screen.getByText(/PULSO Local \/ Túnel/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /opções avançadas/i }));
    await user.click(screen.getByRole('radio', { name: /cloudflare realtime turn/i }));
    await user.click(
      screen.getByRole('radio', { name: /gerar sob demanda \(turn key id \+ api token\)/i }),
    );
    await user.type(screen.getByLabelText(/^turn key id \(cloudflare\)$/i), 'cf_key');
    await user.type(screen.getByLabelText(/^api token \(cloudflare\)$/i), 'cf_tok');

    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));
    expect(capturedSignals).toHaveLength(1);
    expect(capturedSignals[0].aborted).toBe(false);

    await user.type(screen.getByLabelText(/^turn key id \(cloudflare\)$/i), '2');
    expect(capturedSignals[0].aborted).toBe(true);

    await user.click(screen.getByRole('button', { name: /testar conectividade turn/i }));
    expect(capturedSignals).toHaveLength(2);
    expect(capturedSignals[1].aborted).toBe(false);

    await user.click(screen.getByRole('radio', { name: /usuário e credencial prontos/i }));
    expect(capturedSignals[1].aborted).toBe(true);
  });
});
