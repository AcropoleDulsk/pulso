import { useRef, useState } from 'react';
import {
  Check,
  Clock,
  Globe,
  Link2,
  Lock,
  LogOut,
  Menu,
  Moon,
  MoreVertical,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Video,
  VideoOff,
} from 'lucide-react';
import type { ConnectionStatus, Participant, RoomMode, RuntimeInfo } from '../domain/types';
import { useDismissable } from '../hooks/useDismissable';
import { formatTurnProviderLabel, LOCALE_OPTIONS, useI18n } from '../i18n';
import { resolveMediaE2eeBadgeState } from '../media/MediaPort';
import {
  DEFAULT_INACTIVITY_DURATION_MS,
  formatInactivityDisplay,
  type InactivityAlertLevel,
} from '../session/inactivityTimer';
import type { E2eeState } from '../session/useRoomSession';
import { useTheme } from '../theme/ThemeContext';

interface RoomHeaderProps {
  roomCode: string;
  roomMode?: RoomMode;
  tunnelActive?: boolean;
  tunnelProvider?: RuntimeInfo['tunnelProvider'];
  turnConfigured?: boolean;
  turnProvider?: RuntimeInfo['turnProvider'];
  connectionStatus?: ConnectionStatus;
  participants: Participant[];
  copiedLink: boolean;
  canCopyInvite?: boolean;
  isCallActive?: boolean;
  mediaE2eeActive?: boolean;
  dtlsVerified?: boolean;
  mediaE2eeBlocked?: boolean;
  onStartVideoCall?: () => void;
  e2eeReady: boolean;
  e2eeState?: E2eeState;
  inactivityRemainingMs?: number;
  inactivityAlertLevel?: InactivityAlertLevel;
  onCopyLink: () => void;
  onOpenSas: () => void;
  onOpenSettings?: () => void;
  onLeaveRoom: () => void;
  mobileSidebarOpen?: boolean;
  onToggleMobileSidebar?: () => void;
  mobileSidebarButtonRef?: React.RefObject<HTMLButtonElement | null>;
}

export function RoomHeader({
  roomCode,
  roomMode = 'normal',
  tunnelActive = false,
  tunnelProvider,
  turnConfigured = false,
  turnProvider,
  connectionStatus,
  participants,
  copiedLink,
  canCopyInvite = true,
  isCallActive = false,
  mediaE2eeActive = false,
  dtlsVerified = false,
  mediaE2eeBlocked = false,
  onStartVideoCall,
  e2eeReady,
  e2eeState,
  inactivityRemainingMs = DEFAULT_INACTIVITY_DURATION_MS,
  inactivityAlertLevel = 'normal',
  onCopyLink,
  onOpenSas,
  onOpenSettings,
  onLeaveRoom,
  mobileSidebarOpen = false,
  onToggleMobileSidebar,
  mobileSidebarButtonRef,
}: RoomHeaderProps) {
  const { locale, setLocale, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const isTorMode = roomMode === 'tor';
  const showExternalTurnBadge = !isTorMode && turnConfigured;
  const turnProviderLabel = showExternalTurnBadge
    ? formatTurnProviderLabel(turnProvider)
    : undefined;
  const turnBadgeLabel = t.turn.badge(turnProviderLabel);
  const turnNoticeLabel = t.turn.transparencyNotice(turnProviderLabel);
  const resolvedE2eeState: E2eeState = e2eeState ?? (e2eeReady ? 'verified' : 'waiting_peer');
  const isSasVerified = resolvedE2eeState === 'verified';
  const isVideoBlocked = isTorMode || !isSasVerified;
  const showMediaE2eeBadge = !isTorMode && (isCallActive || mediaE2eeBlocked);
  const mediaBadgeState = resolveMediaE2eeBadgeState({
    mediaE2eeActive,
    dtlsVerified,
    mediaE2eeBlocked,
  });
  const mediaBadge =
    mediaBadgeState === 'verified'
      ? {
          label: t.videoCall.mediaE2eeVerifiedBadge,
          iconClass: 'text-accent-primary',
          isVerified: true,
        }
      : mediaBadgeState === 'verifying'
        ? {
            label: t.videoCall.mediaE2eeVerifyingBadge,
            iconClass: 'text-amber-600 dark:text-amber-400',
            isVerified: false,
          }
        : {
            label: t.videoCall.mediaE2eeBlockedBadge,
            iconClass: 'text-red-600 dark:text-red-400',
            isVerified: false,
          };

  const e2eeBadge = isSasVerified
    ? {
        label: t.e2ee.verifiedBadge,
        iconClass: 'text-accent-primary',
        isPending: false,
      }
    : resolvedE2eeState === 'awaiting_sas'
      ? {
          label: t.e2ee.pendingBadge,
          iconClass: 'text-amber-600 dark:text-amber-400',
          isPending: true,
        }
      : {
          label:
            resolvedE2eeState === 'handshaking'
              ? t.entry.connecting
              : t.e2ee.waitingBadge,
          iconClass: 'text-text-secondary',
          isPending: false,
        };

  const isDark = theme === 'dark';
  const themeAriaLabel = isDark ? t.theme.switchToLight : t.theme.switchToDark;
  const roomMonogram = roomCode.replace(/[^A-Z0-9]/gi, '').slice(0, 2).toUpperCase() || 'PU';
  const countdown = formatInactivityDisplay(inactivityRemainingMs, t);
  const countdownBadgeClass =
    inactivityAlertLevel === 'critical'
      ? 'bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/40 font-semibold'
      : inactivityAlertLevel === 'warning'
        ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/40 font-semibold'
        : 'bg-black/[0.04] dark:bg-white/[0.06] text-text-secondary border-border-subtle';
  const onlineCount = participants.filter((p) => p.online).length;
  const peerPresent = onlineCount >= 2;
  const isConnecting = connectionStatus === 'connecting';
  const isReconnecting = connectionStatus === 'reconnecting';
  const isOnline = !isConnecting && !isReconnecting && peerPresent;
  const presenceLabel = isReconnecting
    ? t.room.statusReconnecting
    : isConnecting
      ? t.entry.connecting
      : peerPresent
        ? t.room.twoPeopleOnline
        : t.room.waitingForSomeone;

  const statusBadge = isReconnecting
    ? {
        dotClass: 'bg-amber-500 animate-pulse',
        pillClass: 'bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/35',
        label: t.room.statusReconnecting,
        key: 'reconnecting',
      }
    : isConnecting
      ? {
          dotClass: 'bg-accent-primary animate-pulse',
          pillClass: 'bg-accent-primary/10 text-accent-primary border-accent-primary/30',
          label: t.entry.connecting,
          key: 'connecting',
        }
      : isOnline
        ? {
            dotClass: 'bg-accent-primary',
            pillClass: 'bg-accent-primary/10 text-accent-primary border-accent-primary/30',
            label: t.room.statusOnline,
            key: 'online',
          }
        : {
            dotClass: 'bg-amber-500 animate-pulse',
            pillClass: 'bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/35',
            label: t.room.statusWaiting,
            key: 'waiting',
          };

  const iconButtonBaseClass =
    'h-9 w-9 rounded-full items-center justify-center text-text-secondary hover:text-text-primary hover:bg-black/5 dark:hover:bg-white/10 transition cursor-pointer';
  const menuItemClass =
    'w-full flex items-center gap-2.5 px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-black/5 dark:hover:bg-white/10 transition cursor-pointer text-left';

  useDismissable(menuOpen, menuContainerRef, () => setMenuOpen(false));

  return (
    <header className="h-[59px] min-h-[59px] px-4 bg-header border-b border-border-subtle flex items-center justify-between gap-2 pulso-print-hide shrink-0 transition-colors">
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        {onToggleMobileSidebar && (
          <button
            ref={mobileSidebarButtonRef}
            type="button"
            onClick={onToggleMobileSidebar}
            aria-label={t.room.openSidebar}
            aria-expanded={mobileSidebarOpen}
            aria-controls="mobile-room-sidebar"
            className="md:hidden inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-text-secondary hover:text-text-primary hover:bg-black/5 dark:hover:bg-white/10 transition cursor-pointer"
          >
            <Menu className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}
        <div
          aria-hidden="true"
          className="h-10 w-10 rounded-full shrink-0 bg-accent-primary/15 text-accent-primary font-semibold text-sm flex items-center justify-center select-none"
        >
          {roomMonogram}
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="font-mono-tabular text-[16px] font-medium leading-[1.25] text-text-primary truncate">
            {roomCode}
          </h1>
          <div className="flex items-center gap-1.5 text-[13px] font-normal leading-[1.2] text-text-secondary min-w-0 whitespace-nowrap overflow-hidden">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${statusBadge.dotClass}`}
                aria-hidden="true"
              />
              <span className="truncate">{presenceLabel}</span>
            </span>
            <span
              data-connection-status={statusBadge.key}
              className={`shrink-0 inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] font-medium leading-none ${statusBadge.pillClass}`}
            >
              {statusBadge.label}
            </span>
            <span
              data-inactivity-level={inactivityAlertLevel}
              className={`shrink-0 inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[11px] font-medium font-mono-tabular leading-none transition-colors ${countdownBadgeClass}`}
            >
              <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{countdown.label}</span>
            </span>
            {isTorMode && (
              <span
                data-room-mode="tor"
                className="shrink-0 inline-flex items-center gap-1 rounded-full border border-border-subtle bg-black/[0.04] dark:bg-white/[0.06] px-1.5 py-0.5 text-[11px] font-medium leading-none text-text-primary"
              >
                <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t.torMode.badge}</span>
              </span>
            )}
            {!isTorMode && tunnelActive && (
              <span
                data-tunnel-active="true"
                data-tunnel-provider={tunnelProvider ?? 'cloudflare'}
                className="shrink-0 inline-flex items-center gap-1 rounded-full border border-border-subtle bg-black/[0.04] dark:bg-white/[0.06] px-1.5 py-0.5 text-[11px] font-medium leading-none text-text-primary"
              >
                <Globe className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t.tunnel.badge(tunnelProvider === 'cloudflare' || !tunnelProvider ? 'Cloudflare' : tunnelProvider)}</span>
              </span>
            )}
            {showExternalTurnBadge && (
              <span
                data-turn-active="true"
                data-turn-provider={turnProviderLabel ? turnProvider : undefined}
                title={turnNoticeLabel}
                className="shrink-0 inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-amber-800 dark:text-amber-300"
              >
                <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{turnBadgeLabel}</span>
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1 sm:gap-2 shrink-0">
        {(isTorMode || onStartVideoCall) && (
          <button
            type="button"
            disabled={isVideoBlocked}
            aria-disabled={isVideoBlocked ? 'true' : undefined}
            aria-describedby={isTorMode ? 'tor-video-blocked-notice' : undefined}
            onClick={() => {
              if (!isVideoBlocked && !isCallActive && onStartVideoCall) {
                onStartVideoCall();
              }
            }}
            aria-label={t.videoCall.startCall}
            aria-pressed={isVideoBlocked ? false : isCallActive}
            title={
              isTorMode
                ? t.videoCall.torBlockedNotice
                : !isSasVerified
                  ? t.e2ee.videoBlockedUntilSas
                  : t.videoCall.startCall
            }
            className={`inline-flex h-9 w-9 rounded-full items-center justify-center transition ${
              isVideoBlocked
                ? 'text-text-secondary opacity-45 cursor-not-allowed'
                : isCallActive
                  ? 'text-accent-primary hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer'
                  : 'text-text-secondary hover:text-text-primary hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer'
            }`}
          >
            {isTorMode ? (
              <VideoOff className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Video className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>
        )}

        <button
          type="button"
          onClick={onOpenSas}
          data-e2ee-state={resolvedE2eeState}
          aria-label={e2eeBadge.label}
          title={t.e2ee.verifyAction}
          className={`hidden sm:inline-flex ${iconButtonBaseClass}`}
        >
          {e2eeBadge.isPending ? (
            <ShieldAlert className={`h-5 w-5 ${e2eeBadge.iconClass}`} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <ShieldCheck className={`h-5 w-5 ${e2eeBadge.iconClass}`} strokeWidth={1.75} aria-hidden="true" />
          )}
          <span className="sr-only">{e2eeBadge.label}</span>
        </button>

        {showMediaE2eeBadge && (
          <span
            data-media-e2ee-state={mediaBadgeState}
            aria-label={mediaBadge.label}
            title={mediaBadge.label}
            className="hidden sm:inline-flex h-9 w-9 rounded-full items-center justify-center text-text-secondary"
          >
            {mediaBadge.isVerified ? (
              <ShieldCheck className={`h-5 w-5 ${mediaBadge.iconClass}`} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <ShieldAlert className={`h-5 w-5 ${mediaBadge.iconClass}`} strokeWidth={1.75} aria-hidden="true" />
            )}
            <span className="sr-only">{mediaBadge.label}</span>
          </span>
        )}

        {canCopyInvite && (
          <button
            type="button"
            onClick={onCopyLink}
            aria-label={copiedLink ? t.room.linkCopied : t.room.copyLink}
            title={copiedLink ? t.room.linkCopied : t.room.copyLink}
            className={`hidden sm:inline-flex ${iconButtonBaseClass}`}
          >
            {copiedLink ? (
              <Check className="h-5 w-5 text-accent-primary" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Link2 className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
            )}
            <span className="sr-only">{copiedLink ? t.room.linkCopied : t.room.copyLink}</span>
          </button>
        )}

        <button
          type="button"
          onClick={toggleTheme}
          aria-label={themeAriaLabel}
          aria-pressed={isDark}
          title={themeAriaLabel}
          className={`hidden sm:inline-flex ${iconButtonBaseClass}`}
        >
          {isDark ? (
            <Sun className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Moon className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>

        <div className="relative" ref={menuContainerRef}>
          <button
            type="button"
            aria-label={t.room.optionsMenu}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((prev) => !prev)}
            className={`inline-flex ${iconButtonBaseClass}`}
          >
            <MoreVertical className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
          </button>

          {menuOpen && (
            <div
              role="menu"
              aria-label={t.room.optionsMenu}
              className="absolute right-0 mt-2 w-60 rounded-[8px] border border-border-subtle bg-app-shell shadow-bubble py-1.5 z-30"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSas();
                }}
                className={menuItemClass}
              >
                <ShieldCheck className="h-4 w-4 text-accent-primary shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span>{t.e2ee.verifyAction}</span>
              </button>

              {canCopyInvite && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onCopyLink();
                    setMenuOpen(false);
                  }}
                  className={menuItemClass}
                >
                  <Link2 className="h-4 w-4 text-text-secondary shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  <span>{copiedLink ? t.room.linkCopied : t.room.copyLink}</span>
                </button>
              )}

              {onOpenSettings && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSettings();
                  }}
                  className={menuItemClass}
                >
                  <Settings className="h-4 w-4 text-text-secondary shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  <span>{t.room.privacyAndMediaSettings}</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  toggleTheme();
                  setMenuOpen(false);
                }}
                className={menuItemClass}
              >
                {isDark ? (
                  <Sun className="h-4 w-4 text-text-secondary shrink-0" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <Moon className="h-4 w-4 text-text-secondary shrink-0" strokeWidth={1.75} aria-hidden="true" />
                )}
                <span>{themeAriaLabel}</span>
              </button>

              <div className="my-1.5 border-t border-border-subtle" />

              <div role="group" aria-label={t.localeSelector.label}>
                <div className="px-3.5 py-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-text-secondary">
                  <Globe className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  <span>{t.localeSelector.label}</span>
                </div>
                {LOCALE_OPTIONS.map((option) => {
                  const selected = locale === option.code;
                  return (
                    <button
                      key={option.code}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      onClick={() => {
                        setLocale(option.code);
                        setMenuOpen(false);
                      }}
                      className="w-full flex items-center justify-between px-3.5 py-1.5 text-xs font-medium text-text-primary hover:bg-black/5 dark:hover:bg-white/10 transition cursor-pointer text-left"
                    >
                      <span>{option.label}</span>
                      {selected && (
                        <Check className="h-4 w-4 text-accent-primary shrink-0" strokeWidth={1.75} aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>

              <div className="my-1.5 border-t border-border-subtle" />

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onLeaveRoom();
                }}
                className="w-full flex items-center gap-2.5 px-3.5 py-2 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-500/10 transition cursor-pointer text-left"
              >
                <LogOut className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span>{t.room.leaveRoom}</span>
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onLeaveRoom}
          aria-label={t.room.leaveRoom}
          title={t.room.leaveRoom}
          className="hidden sm:inline-flex h-9 w-9 rounded-full items-center justify-center text-text-secondary hover:text-red-600 dark:hover:text-red-400 hover:bg-black/5 dark:hover:bg-white/10 transition cursor-pointer"
        >
          <LogOut className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
