import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Globe,
  Loader2,
  LockKeyhole,
  Moon,
  Power,
  RefreshCw,
  ShieldAlert,
  Sun,
  X,
} from 'lucide-react';
import { validateCloudflareTurnInput } from '../../shared/cloudflareTurnValidation';
import { PulsoLogo } from '../components/PulsoLogo';
import type { Locale, Theme } from '../domain/types';
import { I18nProvider, LOCALE_OPTIONS, useI18n } from '../i18n';
import { ThemeProvider, useTheme } from '../theme/ThemeContext';
import { getDesktopDictionary } from './i18n';
import { createTauriDesktopBridge } from './tauriBridge';
import { hasTurnUrlScheme, hasValidTurnUrl } from './turnProbe';
import type {
  DesktopBridge,
  DesktopFlavorInfo,
  SidecarEvent,
  TorBootstrapPhase,
  TorBridgeMode,
  TurnProbeResult,
} from './types';
import {
  DEFAULT_TURN_PRESET_ID,
  TURN_PRESETS,
  buildTurnConfigFromPreset,
  createInitialTurnPresetDrafts,
  getTurnPresetDefinition,
  parseTurnUrls,
  type CloudflareTurnAuthMode,
  type TurnPresetDraft,
  type TurnPresetDraftMap,
  type TurnPresetId,
} from './turnPresets';

export interface DesktopPanelProps {
  bridge?: DesktopBridge;
  initialLocale?: Locale;
  initialTheme?: Theme;
}

type UiPhase =
  | 'idle'
  | 'starting'
  | 'bootstrapping'
  | 'ready'
  | 'stalled'
  | 'stopping'
  | 'error';

interface PanelState {
  phase: UiPhase;
  port?: number;
  localUrl?: string;
  onionAddress?: string;
  publicOrigin?: string;
  tunnelEnabled: boolean;
  tunnelActive: boolean;
  tunnelError?: string;
  torPhase: TorBootstrapPhase;
  torProgress: number;
  errorMessage?: string;
  errorCode?: string;
  stoppedFeedback?: 'purged' | 'stopped';
}

const INITIAL_STATE: PanelState = {
  phase: 'idle',
  tunnelEnabled: false,
  tunnelActive: false,
  torPhase: 'starting',
  torProgress: 0,
};

function DesktopPanelContent({ bridge }: { bridge: DesktopBridge }) {
  const { locale, setLocale, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const dt = getDesktopDictionary(locale);

  const [flavorInfo, setFlavorInfo] = useState<DesktopFlavorInfo>({
    flavor: 'local',
    appVersion: '0.1.0',
  });
  const [state, setState] = useState<PanelState>(INITIAL_STATE);
  const [bridgeMode, setBridgeMode] = useState<TorBridgeMode>('direct');
  const [customBridges, setCustomBridges] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [trayNoticeVisible, setTrayNoticeVisible] = useState(false);

  // Local flavor RAM-only TURN options + manual update check state
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [turnPreset, setTurnPreset] = useState<TurnPresetId>(DEFAULT_TURN_PRESET_ID);
  const [turnDrafts, setTurnDrafts] = useState<TurnPresetDraftMap>(() =>
    createInitialTurnPresetDrafts(),
  );
  const [testingTurn, setTestingTurn] = useState(false);
  const [turnProbeResult, setTurnProbeResult] = useState<TurnProbeResult | null>(null);
  const turnProbeAbortRef = useRef<AbortController | null>(null);
  const turnProbeEpochRef = useRef(0);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);

  const abortActiveTurnProbe = () => {
    turnProbeEpochRef.current += 1;
    turnProbeAbortRef.current?.abort();
    turnProbeAbortRef.current = null;
  };

  const cancelTurnProbe = (clearResult = true) => {
    abortActiveTurnProbe();
    setTestingTurn(false);
    if (clearResult) {
      setTurnProbeResult(null);
    }
  };

  const handleSelectTurnPreset = (presetId: TurnPresetId) => {
    cancelTurnProbe(true);
    setTurnPreset(presetId);
  };

  const updateActiveTurnDraft = (patch: Partial<TurnPresetDraft>) => {
    cancelTurnProbe(true);
    setTurnDrafts((prev) => ({
      ...prev,
      [turnPreset]: {
        ...prev[turnPreset],
        ...patch,
      },
    }));
  };

  const activeTurnPreset = getTurnPresetDefinition(turnPreset);
  const activeTurnDraft = turnDrafts[turnPreset];

  useEffect(() => {
    window.addEventListener('beforeunload', abortActiveTurnProbe);
    return () => {
      window.removeEventListener('beforeunload', abortActiveTurnProbe);
      abortActiveTurnProbe();
    };
  }, []);

  useEffect(() => {
    let active = true;
    void bridge.getFlavorInfo().then((info) => {
      if (active) {
        setFlavorInfo(info);
      }
    });

    const unsubSidecar = bridge.subscribeSidecarEvents((event: SidecarEvent) => {
      setState((prev) => {
        switch (event.event) {
          case 'listening':
            return {
              ...prev,
              phase: event.mode === 'tor' ? 'bootstrapping' : event.tunnelEnabled ? 'starting' : 'ready',
              port: event.port,
              localUrl: event.localUrl,
              tunnelEnabled: Boolean(event.tunnelEnabled),
              stoppedFeedback: undefined,
              errorMessage: undefined,
              errorCode: undefined,
            };
          case 'tor_progress':
            return {
              ...prev,
              phase: prev.phase === 'ready' ? 'ready' : 'bootstrapping',
              torPhase: event.phase,
              torProgress: event.progress,
            };
          case 'tor_stall':
            return {
              ...prev,
              phase: 'stalled',
              torProgress: event.progress,
            };
          case 'tor_ready':
            return {
              ...prev,
              phase: 'ready',
              torPhase: 'ready',
              torProgress: 100,
              onionAddress: event.onionAddress,
            };
          case 'tunnel_starting':
            return {
              ...prev,
              phase: 'starting',
              tunnelEnabled: true,
              tunnelError: undefined,
            };
          case 'tunnel_ready':
            return {
              ...prev,
              phase: 'ready',
              tunnelEnabled: true,
              tunnelActive: true,
              publicOrigin: event.publicOrigin,
              tunnelError: undefined,
            };
          case 'tunnel_error':
            return {
              ...prev,
              phase: prev.localUrl ? 'ready' : 'error',
              tunnelActive: false,
              tunnelError: event.message,
            };
          case 'stopping':
            return {
              ...prev,
              phase: 'stopping',
            };
          case 'stopped':
            return {
              ...INITIAL_STATE,
              stoppedFeedback: event.purgedDataDir ? 'purged' : 'stopped',
            };
          case 'error':
            return {
              ...prev,
              phase: 'error',
              errorMessage: event.message,
              errorCode: event.code,
            };
          default:
            return prev;
        }
      });
    });

    const unsubLifecycle = bridge.subscribeLifecycleEvents((event) => {
      if (event.event === 'window_minimized_to_tray') {
        setTrayNoticeVisible(true);
      } else if (event.event === 'instance_reset') {
        cancelTurnProbe(true);
        setState(INITIAL_STATE);
      }
    });

    return () => {
      active = false;
      unsubSidecar();
      unsubLifecycle();
    };
  }, [bridge]);

  const isTorFlavor = flavorInfo.flavor === 'tor';
  const isRunning =
    state.phase === 'starting' ||
    state.phase === 'bootstrapping' ||
    state.phase === 'ready' ||
    state.phase === 'stalled' ||
    state.phase === 'stopping';
  const canStart = state.phase === 'idle' || state.phase === 'error';

  const handleStartTor = async (event?: FormEvent) => {
    event?.preventDefault();
    setValidationError(null);

    if (bridgeMode === 'custom' && !customBridges.trim()) {
      setValidationError(dt.tor.customBridgesEmptyError);
      return;
    }

    setState({
      ...INITIAL_STATE,
      phase: 'starting',
      torPhase: 'starting',
      torProgress: 0,
    });

    try {
      await bridge.startTorInstance({
        bridgeMode,
        customBridges: bridgeMode === 'custom' ? customBridges.trim() : undefined,
      });
    } catch (err) {
      setState((prev) => ({
        ...prev,
        phase: 'error',
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const handleRestartWithSnowflake = async () => {
    setValidationError(null);
    setBridgeMode('snowflake');
    setState({
      ...INITIAL_STATE,
      phase: 'bootstrapping',
      torPhase: 'starting',
      torProgress: 0,
    });
    try {
      await bridge.restartTorWithSnowflake();
    } catch (err) {
      setState((prev) => ({
        ...prev,
        phase: 'error',
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const handleSwitchToCustomBridge = async () => {
    setValidationError(null);
    setBridgeMode('custom');
    try {
      await bridge.stopAndPurge();
    } finally {
      setState(INITIAL_STATE);
    }
  };

  const isCloudflareApiMode =
    !isTorFlavor &&
    turnPreset === 'cloudflare' &&
    activeTurnDraft.cloudflareAuthMode === 'api';

  const handleStartLocal = async (enableTunnel: boolean) => {
    cancelTurnProbe(true);
    setValidationError(null);
    if (isCloudflareApiMode) {
      const cfValidation = validateCloudflareTurnInput(
        activeTurnDraft.cloudflareTurnKeyId,
        activeTurnDraft.cloudflareApiToken,
      );
      if (!cfValidation.valid) {
        setValidationError(dt.local.cloudflareCredentialsRequiredError);
        return;
      }
    }
    const turnConfig = buildTurnConfigFromPreset(turnPreset, activeTurnDraft);

    setState({
      ...INITIAL_STATE,
      phase: 'starting',
      tunnelEnabled: enableTunnel,
    });

    try {
      await bridge.startLocalInstance({ enableTunnel, turnConfig });
    } catch (err) {
      setState((prev) => ({
        ...prev,
        phase: 'error',
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const handleStopAndPurge = async () => {
    cancelTurnProbe(true);
    setState((prev) => ({ ...prev, phase: 'stopping' }));
    try {
      const result = await bridge.stopAndPurge();
      setTrayNoticeVisible(false);
      setState({
        ...INITIAL_STATE,
        stoppedFeedback: result.purgedDataDir ? 'purged' : 'stopped',
      });
    } catch (err) {
      setState((prev) => ({
        ...prev,
        phase: 'error',
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const handleTestTurnConnectivity = async () => {
    if (isTorFlavor || !bridge.probeTurnConnectivity || testingTurn || !canStart) {
      return;
    }
    const config = buildTurnConfigFromPreset(turnPreset, activeTurnDraft);
    if (!config || (!config.turnUrls?.length && !isCloudflareApiMode)) {
      return;
    }

    cancelTurnProbe(true);
    const epoch = turnProbeEpochRef.current;
    const controller = new AbortController();
    turnProbeAbortRef.current = controller;
    setTestingTurn(true);

    try {
      const result = await bridge.probeTurnConnectivity(config, controller.signal);
      if (turnProbeEpochRef.current !== epoch || controller.signal.aborted) {
        return;
      }
      if (!result.ok && result.code === 'cancelled') {
        return;
      }
      setTurnProbeResult(result);
    } catch {
      if (turnProbeEpochRef.current === epoch && !controller.signal.aborted) {
        setTurnProbeResult({ ok: false, code: 'timeout_or_blocked' });
      }
    } finally {
      if (turnProbeEpochRef.current === epoch) {
        turnProbeAbortRef.current = null;
        setTestingTurn(false);
      }
    }
  };

  const activeTurnUrls = parseTurnUrls(activeTurnDraft.urlsText);
  const hasCloudflareApiDraft =
    isCloudflareApiMode &&
    (Boolean(activeTurnDraft.cloudflareTurnKeyId?.trim()) ||
      Boolean(activeTurnDraft.cloudflareApiToken?.trim()));
  const showTurnTestButton =
    !isTorFlavor &&
    activeTurnPreset.credentialMode !== 'none' &&
    (hasTurnUrlScheme(activeTurnUrls) || hasCloudflareApiDraft);
  const canTestTurn =
    canStart &&
    !testingTurn &&
    Boolean(bridge.probeTurnConnectivity) &&
    (activeTurnUrls.length > 0 ? hasValidTurnUrl(activeTurnUrls) : isCloudflareApiMode);

  const mapCloudflareErrorCode = (code: string | undefined): string | null => {
    switch (code) {
      case 'cloudflare_invalid_credentials':
        return dt.local.turnProbeCloudflareInvalidCredentials;
      case 'cloudflare_network_error':
        return dt.local.turnProbeCloudflareNetworkError;
      default:
        return null;
    }
  };

  const turnProbeErrorText =
    turnProbeResult && !turnProbeResult.ok
      ? (mapCloudflareErrorCode(turnProbeResult.code) ??
        (() => {
          switch (turnProbeResult.code) {
            case 'invalid_url':
              return dt.local.turnProbeInvalidUrl;
            case 'auth_failed':
              return dt.local.turnProbeAuthFailed;
            case 'unavailable':
              return dt.local.turnProbeUnavailable;
            case 'timeout_or_blocked':
              return dt.local.turnProbeTimeoutOrBlocked;
            case 'cancelled':
            case 'cloudflare_invalid_credentials':
            case 'cloudflare_network_error':
              return null;
          }
        })())
      : null;

  const resolvedErrorMessage =
    mapCloudflareErrorCode(state.errorCode) ?? state.errorMessage;

  const handleCheckUpdates = async () => {
    if (isTorFlavor || !bridge.checkUpdatesManual || checkingUpdates) return;
    setCheckingUpdates(true);
    setUpdateNotice(null);
    try {
      const result = await bridge.checkUpdatesManual();
      if (!result) {
        setUpdateNotice(dt.local.updateCheckFailedNotice);
        return;
      }
      if (result.updateAvailable) {
        setUpdateNotice(dt.local.updateAvailableNotice(result.latestVersion));
        await bridge.openInBrowser(result.releaseUrl);
      } else {
        setUpdateNotice(dt.local.upToDateNotice(result.latestVersion));
      }
    } catch {
      setUpdateNotice(dt.local.updateCheckFailedNotice);
    } finally {
      setCheckingUpdates(false);
    }
  };

  const statusText = (() => {
    switch (state.phase) {
      case 'idle':
        return dt.statusIdle;
      case 'starting':
        return state.tunnelEnabled ? dt.statusTunnelStarting : dt.statusStarting;
      case 'bootstrapping':
        return dt.statusBootstrapping;
      case 'ready':
        return dt.statusReady;
      case 'stalled':
        return dt.statusStalled;
      case 'stopping':
        return dt.statusStopping;
      case 'error':
        return dt.statusError;
    }
  })();

  const isDark = theme === 'dark';

  return (
    <main className="min-h-dvh bg-page-neutral text-text-primary px-4 py-4 sm:px-6 sm:py-5">
      <div className="mx-auto flex w-full max-w-lg flex-col gap-4">
        {/* Header */}
        <header className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <PulsoLogo size="sm" />
            <span className="inline-flex items-center rounded-full border border-border-subtle bg-app-shell px-2.5 py-0.5 text-xs font-medium text-text-secondary">
              {isTorFlavor ? dt.flavorTorTitle : dt.flavorLocalTitle}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-app-shell px-2.5 py-1.5 text-xs text-text-secondary hover:bg-item-hover">
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              <select
                aria-label={t.localeSelector.label}
                value={locale}
                onChange={(e) => setLocale(e.target.value as Locale)}
                className="bg-transparent text-xs font-medium text-text-primary focus:outline-none cursor-pointer"
              >
                {LOCALE_OPTIONS.map((opt) => (
                  <option key={opt.code} value={opt.code} className="bg-app-shell text-text-primary">
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={isDark ? t.theme.switchToLight : t.theme.switchToDark}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border-subtle bg-app-shell text-text-secondary hover:bg-item-hover hover:text-text-primary cursor-pointer"
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </header>

        {/* Tray minimize notice */}
        {trayNoticeVisible && (
          <section
            role="status"
            className="flex items-start gap-2.5 rounded-lg border border-border-subtle bg-app-shell px-3.5 py-2.5 text-xs text-text-primary"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-accent-primary" aria-hidden="true" />
            <p className="flex-1 leading-relaxed">{dt.trayMinimizedNotice}</p>
            <button
              type="button"
              aria-label={dt.dismissNotice}
              onClick={() => setTrayNoticeVisible(false)}
              className="rounded-lg p-1 text-text-secondary hover:text-text-primary hover:bg-item-hover cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </section>
        )}

        {/* Main Card */}
        <section className="rounded-xl border border-border-subtle bg-app-shell p-5">
          <p className="text-xs text-text-secondary leading-relaxed">
            {isTorFlavor ? dt.flavorTorSubtitle : dt.flavorLocalSubtitle}
          </p>

          {/* Status Strip */}
          <div className="mt-4 flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface-subtle px-3.5 py-2.5">
            <div>
              <p className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">{dt.statusLabel}</p>
              <p className="mt-0.5 text-sm font-semibold text-text-primary">{statusText}</p>
            </div>
            {state.phase === 'ready' ? (
              <CheckCircle2 className="h-5 w-5 text-accent-primary shrink-0" aria-hidden="true" />
            ) : state.phase === 'stalled' || state.phase === 'error' ? (
              <ShieldAlert className="h-5 w-5 text-amber-500 shrink-0" aria-hidden="true" />
            ) : isRunning ? (
              <Loader2 className="h-5 w-5 animate-spin text-accent-primary shrink-0" aria-hidden="true" />
            ) : (
              <LockKeyhole className="h-5 w-5 text-text-secondary shrink-0" aria-hidden="true" />
            )}
          </div>

          {/* Stopped confirmation */}
          {state.stoppedFeedback && (
            <p className="mt-3 rounded-lg border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50 dark:bg-[#12261E] px-3 py-2 text-xs font-medium text-emerald-800 dark:text-emerald-200">
              {state.stoppedFeedback === 'purged' ? dt.purgedConfirmation : dt.stoppedConfirmation}
            </p>
          )}

          {/* Error alert */}
          {(validationError || resolvedErrorMessage) && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-red-300 dark:border-red-800/60 bg-red-50 dark:bg-[#2E1619] px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200"
            >
              {validationError ?? resolvedErrorMessage}
            </div>
          )}

          {/* TOR FLAVOR */}
          {isTorFlavor ? (
            <form onSubmit={handleStartTor} className="mt-4 flex flex-col gap-3">
              <fieldset disabled={!canStart}>
                <legend className="text-xs font-semibold text-text-primary mb-2">
                  {dt.tor.connectionGroupLabel}
                </legend>
                <div
                  role="radiogroup"
                  aria-label={dt.tor.connectionGroupLabel}
                  className="flex flex-col gap-2"
                >
                  {(
                    [
                      {
                        id: 'direct',
                        label: dt.tor.modeDirectLabel,
                        hint: dt.tor.modeDirectHint,
                      },
                      {
                        id: 'snowflake',
                        label: dt.tor.modeSnowflakeLabel,
                        hint: dt.tor.modeSnowflakeHint,
                      },
                      {
                        id: 'custom',
                        label: dt.tor.modeCustomLabel,
                        hint: dt.tor.modeCustomHint,
                      },
                    ] as const
                  ).map((option) => (
                    <label
                      key={option.id}
                      className={`flex items-start gap-2.5 rounded-lg border p-3 text-left transition-colors ${bridgeMode === option.id
                          ? 'border-accent-primary bg-surface-subtle'
                          : 'border-border-subtle bg-app-shell hover:bg-item-hover'
                        } ${!canStart ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                    >
                      <input
                        type="radio"
                        name="tor-bridge-mode"
                        value={option.id}
                        checked={bridgeMode === option.id}
                        onChange={() => {
                          setBridgeMode(option.id);
                          setValidationError(null);
                        }}
                        disabled={!canStart}
                        className="mt-1 accent-accent-primary"
                      />
                      <span className="flex flex-col">
                        <span className="text-sm font-medium text-text-primary">{option.label}</span>
                        <span className="text-xs text-text-secondary">{option.hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>

              {bridgeMode === 'custom' && (
                <div className="rounded-lg border border-border-subtle bg-surface-subtle p-3 text-xs">
                  <label htmlFor="custom-bridges-input" className="block font-medium text-text-primary">
                    {dt.tor.customBridgesLabel}
                  </label>
                  <textarea
                    id="custom-bridges-input"
                    rows={3}
                    value={customBridges}
                    onChange={(e) => {
                      setCustomBridges(e.target.value);
                      setValidationError(null);
                    }}
                    disabled={!canStart}
                    placeholder={dt.tor.customBridgesPlaceholder}
                    className="mt-1.5 w-full rounded-lg border border-border-subtle bg-input px-3 py-2 text-xs font-mono-tabular text-text-primary focus:border-accent-primary focus:outline-none"
                  />
                  <p className="mt-2 font-medium text-text-secondary">{dt.tor.customBridgesHelpTitle}</p>
                  <p className="mt-0.5 text-text-secondary leading-relaxed">{dt.tor.customBridgesHelpBody}</p>
                  <p className="mt-1.5 text-text-secondary">{dt.tor.customBridgesRamNotice}</p>
                </div>
              )}

              {/* Tor Progress Stages */}
              {(state.phase === 'bootstrapping' ||
                state.phase === 'starting' ||
                state.phase === 'stalled' ||
                state.phase === 'ready') && (
                  <div className="rounded-lg border border-border-subtle bg-surface-subtle p-3">
                    <div className="flex items-center justify-between text-xs font-medium text-text-primary">
                      <span>{dt.tor.phases[state.torPhase]}</span>
                      <span className="font-mono-tabular text-text-secondary">
                        {dt.tor.progressPercent(state.torProgress)}
                      </span>
                    </div>
                    <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-border-subtle">
                      <div
                        className="h-full rounded-full bg-accent-primary transition-[width] duration-200"
                        style={{ width: `${Math.max(4, Math.min(100, state.torProgress))}%` }}
                      />
                    </div>
                  </div>
                )}

              {/* Tor Stall Alert */}
              {state.phase === 'stalled' && (
                <div
                  role="alert"
                  className="rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-[#2A2215] p-3.5 text-xs"
                >
                  <p className="font-semibold text-amber-900 dark:text-amber-200">
                    {dt.tor.stallTitle}
                  </p>
                  <p className="mt-1 text-amber-800 dark:text-amber-300 leading-relaxed">{dt.tor.stallBody}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={handleRestartWithSnowflake}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent-primary px-3 py-2 text-xs font-medium text-white hover:brightness-95 cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      {dt.tor.restartSnowflakeButton}
                    </button>
                    <button
                      type="button"
                      onClick={handleSwitchToCustomBridge}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-app-shell px-3 py-2 text-xs font-medium text-text-primary hover:bg-item-hover cursor-pointer"
                    >
                      {dt.tor.pasteCustomBridgeButton}
                    </button>
                  </div>
                </div>
              )}

              {canStart && (
                <button
                  type="submit"
                  className="mt-1 inline-flex min-h-[44px] items-center justify-center rounded-lg bg-accent-primary px-4 py-2.5 text-sm font-medium text-white hover:brightness-95 cursor-pointer"
                >
                  {dt.tor.startButton}
                </button>
              )}
            </form>
          ) : (
            /* LOCAL / TUNNEL FLAVOR */
            <div className="mt-4 flex flex-col gap-3">
              <div className="rounded-lg border border-border-subtle bg-surface-subtle p-3 text-xs">
                <p className="font-medium text-text-primary">{dt.local.trustModelTitle}</p>
                <p className="mt-1 text-text-secondary leading-relaxed">{dt.local.trustModelBody}</p>
              </div>

              {state.tunnelActive && state.publicOrigin && (
                <div className="rounded-lg border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50 dark:bg-[#12261E] p-3 text-xs">
                  <p className="font-semibold text-emerald-800 dark:text-emerald-200">
                    {dt.local.tunnelActiveBadge}
                  </p>
                  <p className="mt-1 font-mono-tabular break-all text-text-primary">
                    {dt.publicOriginLabel}: {state.publicOrigin}
                  </p>
                </div>
              )}

              {state.tunnelError && (
                <div
                  role="alert"
                  className="rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-[#2A2215] p-3 text-xs text-amber-900 dark:text-amber-200"
                >
                  {dt.local.tunnelErrorNotice(state.tunnelError)}
                </div>
              )}

              {state.phase === 'ready' && !state.tunnelEnabled && (
                <p className="text-xs text-text-secondary">{dt.local.localOnlyReadyNotice}</p>
              )}

              {/* Collapsible Advanced Options (RAM-only TURN) */}
              <div className="rounded-lg border border-border-subtle bg-app-shell">
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  onClick={() => {
                    if (advancedOpen && testingTurn) {
                      cancelTurnProbe(false);
                    }
                    setAdvancedOpen((open) => !open);
                  }}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-text-primary hover:bg-item-hover cursor-pointer"
                >
                  <span>{dt.local.advancedOptionsToggle}</span>
                  {advancedOpen ? (
                    <ChevronUp className="h-4 w-4 text-text-secondary" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-text-secondary" />
                  )}
                </button>

                {advancedOpen && (
                  <div className="border-t border-border-subtle px-3.5 py-3 flex flex-col gap-3 text-xs">
                    <div className="rounded-lg border border-border-subtle bg-surface-subtle px-3 py-2 text-text-secondary leading-relaxed flex flex-col gap-1">
                      <p>{dt.local.turnRamNotice}</p>
                      <p>{dt.local.turnMetadataNotice}</p>
                    </div>

                    <fieldset disabled={!canStart}>
                      <legend className="text-xs font-medium text-text-primary mb-2">
                        {dt.local.turnPresetGroupLabel}
                      </legend>
                      <div
                        role="radiogroup"
                        aria-label={dt.local.turnPresetGroupLabel}
                        className="flex flex-col gap-1.5"
                      >
                        {TURN_PRESETS.map((preset) => {
                          const copy = dt.local.turnPresets[preset.id];
                          const isSelected = turnPreset === preset.id;
                          return (
                            <label
                              key={preset.id}
                              className={`flex items-start gap-2.5 rounded-lg border p-2.5 text-left transition-colors ${isSelected
                                  ? 'border-accent-primary bg-surface-subtle'
                                  : 'border-border-subtle bg-app-shell hover:bg-item-hover'
                                } ${!canStart ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                            >
                              <input
                                type="radio"
                                name="turn-preset"
                                value={preset.id}
                                checked={isSelected}
                                onChange={() => handleSelectTurnPreset(preset.id)}
                                disabled={!canStart}
                                className="mt-0.5 accent-accent-primary"
                              />
                              <span className="flex flex-col">
                                <span className="text-xs font-medium text-text-primary">{copy.label}</span>
                                <span className="text-[11px] text-text-secondary leading-snug">{copy.hint}</span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>

                    {activeTurnPreset.credentialMode !== 'none' && (
                      <div className="flex flex-col gap-2.5">
                        <div>
                          <label htmlFor="turn-urls-input" className="block font-medium text-text-primary">
                            {dt.local.turnUrlsLabel}
                          </label>
                          <textarea
                            id="turn-urls-input"
                            rows={2}
                            value={activeTurnDraft.urlsText}
                            onChange={(e) => updateActiveTurnDraft({ urlsText: e.target.value })}
                            disabled={!canStart}
                            placeholder={
                              dt.local.turnPresets[turnPreset].urlsPlaceholder ??
                              dt.local.turnUrlsPlaceholder
                            }
                            className="mt-1 w-full rounded-lg border border-border-subtle bg-input px-3 py-2 text-xs font-mono-tabular text-text-primary focus:border-accent-primary focus:outline-none"
                          />
                        </div>

                        {activeTurnPreset.credentialMode === 'static' && (
                          <div className="flex flex-col gap-2.5">
                            {!isTorFlavor && turnPreset === 'cloudflare' && (
                              <fieldset disabled={!canStart}>
                                <legend className="text-xs font-medium text-text-primary mb-1.5">
                                  {dt.local.cloudflareAuthModeLabel}
                                </legend>
                                <div
                                  role="radiogroup"
                                  aria-label={dt.local.cloudflareAuthModeLabel}
                                  className="grid grid-cols-1 sm:grid-cols-2 gap-1.5"
                                >
                                  {(
                                    [
                                      {
                                        id: 'manual' as CloudflareTurnAuthMode,
                                        label: dt.local.cloudflareAuthManualLabel,
                                      },
                                      {
                                        id: 'api' as CloudflareTurnAuthMode,
                                        label: dt.local.cloudflareAuthApiLabel,
                                      },
                                    ] as const
                                  ).map((modeOption) => {
                                    const activeMode =
                                      (activeTurnDraft.cloudflareAuthMode ?? 'manual') ===
                                      modeOption.id;
                                    return (
                                      <label
                                        key={modeOption.id}
                                        className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-xs transition-colors ${
                                          activeMode
                                            ? 'border-accent-primary bg-surface-subtle font-medium text-text-primary'
                                            : 'border-border-subtle bg-app-shell text-text-secondary hover:bg-item-hover'
                                        } ${!canStart ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                                      >
                                        <input
                                          type="radio"
                                          name="cloudflare-auth-mode"
                                          value={modeOption.id}
                                          checked={activeMode}
                                          onChange={() => {
                                            setValidationError(null);
                                            updateActiveTurnDraft({
                                              cloudflareAuthMode: modeOption.id,
                                            });
                                          }}
                                          disabled={!canStart}
                                          className="accent-accent-primary"
                                        />
                                        <span>{modeOption.label}</span>
                                      </label>
                                    );
                                  })}
                                </div>
                              </fieldset>
                            )}

                            {isCloudflareApiMode ? (
                              <div className="flex flex-col gap-2">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                  <div>
                                    <label
                                      htmlFor="cloudflare-turn-key-id-input"
                                      className="block font-medium text-text-primary"
                                    >
                                      {dt.local.cloudflareTurnKeyIdLabel}
                                    </label>
                                    <input
                                      id="cloudflare-turn-key-id-input"
                                      type="text"
                                      autoComplete="off"
                                      spellCheck={false}
                                      value={activeTurnDraft.cloudflareTurnKeyId ?? ''}
                                      onChange={(e) => {
                                        setValidationError(null);
                                        updateActiveTurnDraft({
                                          cloudflareTurnKeyId: e.target.value,
                                        });
                                      }}
                                      placeholder={dt.local.cloudflareTurnKeyIdPlaceholder}
                                      disabled={!canStart}
                                      className="mt-1 w-full h-10 rounded-lg border border-border-subtle bg-input px-3 text-xs font-mono-tabular text-text-primary focus:border-accent-primary focus:outline-none"
                                    />
                                  </div>
                                  <div>
                                    <label
                                      htmlFor="cloudflare-api-token-input"
                                      className="block font-medium text-text-primary"
                                    >
                                      {dt.local.cloudflareApiTokenLabel}
                                    </label>
                                    <input
                                      id="cloudflare-api-token-input"
                                      type="password"
                                      autoComplete="off"
                                      spellCheck={false}
                                      value={activeTurnDraft.cloudflareApiToken ?? ''}
                                      onChange={(e) => {
                                        setValidationError(null);
                                        updateActiveTurnDraft({
                                          cloudflareApiToken: e.target.value,
                                        });
                                      }}
                                      placeholder={dt.local.cloudflareApiTokenPlaceholder}
                                      disabled={!canStart}
                                      className="mt-1 w-full h-10 rounded-lg border border-border-subtle bg-input px-3 text-xs font-mono-tabular text-text-primary focus:border-accent-primary focus:outline-none"
                                    />
                                  </div>
                                </div>
                                <p className="text-[11px] text-text-secondary leading-relaxed">
                                  {dt.local.cloudflareApiHint}
                                </p>
                              </div>
                            ) : (
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                <div>
                                  <label
                                    htmlFor="turn-username-input"
                                    className="block font-medium text-text-primary"
                                  >
                                    {dt.local.turnUsernameLabel}
                                  </label>
                                  <input
                                    id="turn-username-input"
                                    type="text"
                                    value={activeTurnDraft.username}
                                    onChange={(e) =>
                                      updateActiveTurnDraft({ username: e.target.value })
                                    }
                                    disabled={!canStart}
                                    className="mt-1 w-full h-10 rounded-lg border border-border-subtle bg-input px-3 text-xs text-text-primary focus:border-accent-primary focus:outline-none"
                                  />
                                </div>
                                <div>
                                  <label
                                    htmlFor="turn-credential-input"
                                    className="block font-medium text-text-primary"
                                  >
                                    {dt.local.turnCredentialLabel}
                                  </label>
                                  <input
                                    id="turn-credential-input"
                                    type="password"
                                    value={activeTurnDraft.credential}
                                    onChange={(e) =>
                                      updateActiveTurnDraft({ credential: e.target.value })
                                    }
                                    disabled={!canStart}
                                    className="mt-1 w-full h-10 rounded-lg border border-border-subtle bg-input px-3 text-xs text-text-primary focus:border-accent-primary focus:outline-none"
                                  />
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {activeTurnPreset.credentialMode === 'secret' && (
                          <div>
                            <label htmlFor="turn-secret-input" className="block font-medium text-text-primary">
                              {dt.local.turnSecretLabel}
                            </label>
                            <input
                              id="turn-secret-input"
                              type="password"
                              value={activeTurnDraft.secret}
                              onChange={(e) => updateActiveTurnDraft({ secret: e.target.value })}
                              disabled={!canStart}
                              className="mt-1 w-full h-10 rounded-lg border border-border-subtle bg-input px-3 text-xs text-text-primary focus:border-accent-primary focus:outline-none"
                            />
                          </div>
                        )}

                        {showTurnTestButton && (
                          <div className="flex flex-col gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => void handleTestTurnConnectivity()}
                              disabled={!canTestTurn}
                              className="inline-flex min-h-[36px] items-center justify-center gap-2 self-start rounded-lg border border-border-subtle bg-transparent px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-item-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                            >
                              {testingTurn && (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              )}
                              {testingTurn ? dt.local.testingTurnButton : dt.local.testTurnButton}
                            </button>

                            {turnProbeResult && turnProbeResult.ok && (
                              <p
                                role="status"
                                className="rounded-lg border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50 dark:bg-[#12261E] px-3 py-2 text-xs font-medium text-emerald-800 dark:text-emerald-200"
                              >
                                {dt.local.turnProbeSuccess(
                                  turnProbeResult.protocol,
                                  turnProbeResult.latencyMs,
                                )}
                              </p>
                            )}

                            {turnProbeErrorText && (
                              <div
                                role="alert"
                                className="rounded-lg border border-red-300 dark:border-red-800/60 bg-red-50 dark:bg-[#2E1619] px-3 py-2 text-xs text-red-800 dark:text-red-200"
                              >
                                {turnProbeErrorText}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {canStart && (
                <div className="flex flex-col sm:flex-row gap-2">
                  <button
                    type="button"
                    onClick={() => void handleStartLocal(true)}
                    className="flex-1 inline-flex min-h-[44px] items-center justify-center rounded-lg bg-accent-primary px-4 py-2.5 text-sm font-medium text-white hover:brightness-95 cursor-pointer"
                  >
                    {dt.local.startWithTunnelButton}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleStartLocal(false)}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-border-subtle bg-transparent px-4 py-2.5 text-xs font-medium text-text-primary hover:bg-item-hover cursor-pointer"
                  >
                    {dt.local.startLocalOnlyButton}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Active URLs & Lifecycle Actions */}
          {(state.localUrl || state.onionAddress) && (
            <div className="mt-4 flex flex-col gap-2 rounded-lg border border-border-subtle bg-surface-subtle p-3 text-xs">
              {state.localUrl && (
                <div>
                  <span className="font-medium text-text-secondary">{dt.localUrlLabel}: </span>
                  <span className="font-mono-tabular text-text-primary">{state.localUrl}</span>
                </div>
              )}
              {state.onionAddress && (
                <div>
                  <span className="font-medium text-text-secondary">{dt.onionUrlLabel}: </span>
                  <span className="font-mono-tabular break-all text-text-primary">{state.onionAddress}</span>
                </div>
              )}
            </div>
          )}

          {isRunning && (
            <div className="mt-4 flex flex-col sm:flex-row gap-2">
              {state.localUrl && (
                <button
                  type="button"
                  onClick={() => void bridge.openInBrowser(state.localUrl!)}
                  className="flex-1 inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-accent-primary px-4 py-2.5 text-sm font-medium text-white hover:brightness-95 cursor-pointer"
                >
                  <ExternalLink className="h-4 w-4" aria-hidden="true" />
                  {dt.openRoomInBrowser}
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleStopAndPurge()}
                disabled={state.phase === 'stopping'}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-sm font-medium text-destructive hover:bg-destructive/15 disabled:opacity-50 cursor-pointer"
              >
                <Power className="h-4 w-4" aria-hidden="true" />
                {dt.stopAndPurge}
              </button>
            </div>
          )}
        </section>

        {/* Version & Update Policy Footer */}
        <footer className="rounded-xl border border-border-subtle bg-app-shell px-4 py-3 text-xs text-text-secondary">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono-tabular font-semibold text-text-primary">
              v{flavorInfo.appVersion}
              {isTorFlavor && flavorInfo.torVersion
                ? ` · ${dt.tor.torVersionLabel(flavorInfo.torVersion)}`
                : ''}
            </span>

            {!isTorFlavor && bridge.checkUpdatesManual && (
              <button
                type="button"
                onClick={() => void handleCheckUpdates()}
                disabled={checkingUpdates}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-transparent px-3 py-1.5 text-xs font-medium text-text-primary hover:bg-item-hover disabled:opacity-50 cursor-pointer"
              >
                {checkingUpdates ? dt.local.checkingUpdates : dt.local.checkUpdatesButton}
              </button>
            )}
          </div>

          {isTorFlavor ? (
            <div className="mt-2 flex flex-col gap-1 text-text-secondary">
              <p className="font-medium text-text-primary">{dt.tor.zeroClearnetNotice}</p>
              <p>{dt.tor.manualUpdateInstruction}</p>
              <code className="rounded-lg bg-surface-subtle px-2 py-1 font-mono-tabular text-[11px] text-text-primary select-all">
                {dt.tor.manualUpdateMirrorUrl}
              </code>
            </div>
          ) : (
            updateNotice && (
              <p role="status" className="mt-2 font-medium text-text-primary">
                {updateNotice}
              </p>
            )
          )}
        </footer>
      </div>
    </main>
  );
}

export function DesktopPanel({
  bridge = createTauriDesktopBridge(),
  initialLocale,
  initialTheme,
}: DesktopPanelProps) {
  return (
    <ThemeProvider initialTheme={initialTheme}>
      <I18nProvider initialLocale={initialLocale}>
        <DesktopPanelContent bridge={bridge} />
      </I18nProvider>
    </ThemeProvider>
  );
}
