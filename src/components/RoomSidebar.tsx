import {
  Check,
  Clock,
  Globe,
  Link2,
  Lock,
  LogOut,
  Moon,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import { formatOnionHost } from '../domain/onionAddress';
import type { Locale, Participant, RoomMode } from '../domain/types';
import { DEFAULT_GUEST_NAMES, LOCALE_OPTIONS, useI18n } from '../i18n';
import {
  DEFAULT_INACTIVITY_DURATION_MS,
  formatInactivityDisplay,
  type InactivityAlertLevel,
} from '../session/inactivityTimer';
import type { E2eeState } from '../session/useRoomSession';
import { useTheme } from '../theme/ThemeContext';
import { getInitials } from '../utils/formatters';
import { PulsoLogo } from './PulsoLogo';

export interface RoomSidebarProps {
  roomCode: string;
  roomMode?: RoomMode;
  onionAddress?: string | null;
  localParticipant: Participant;
  participants: Participant[];
  copiedLink: boolean;
  canCopyInvite?: boolean;
  e2eeReady: boolean;
  e2eeState?: E2eeState;
  inactivityRemainingMs?: number;
  inactivityAlertLevel?: InactivityAlertLevel;
  onRenewActivity?: () => void;
  onCopyLink: () => void;
  onOpenSas: () => void;
  onOpenSettings?: () => void;
  onLeaveRoom: () => void;
}

interface RoomSidebarContentProps extends RoomSidebarProps {
  onCloseDrawer?: () => void;
  closeButtonRef?: React.RefObject<HTMLButtonElement | null>;
}

/**
 * Shared sidebar body rendered inside both the persistent desktop sidebar
 * and the mobile slide-over drawer.
 */
export function RoomSidebarContent({
  roomCode,
  roomMode = 'normal',
  onionAddress,
  localParticipant,
  participants,
  copiedLink,
  canCopyInvite = true,
  e2eeReady,
  e2eeState,
  inactivityRemainingMs = DEFAULT_INACTIVITY_DURATION_MS,
  inactivityAlertLevel = 'normal',
  onRenewActivity,
  onCopyLink,
  onOpenSas,
  onOpenSettings,
  onLeaveRoom,
  onCloseDrawer,
  closeButtonRef,
}: RoomSidebarContentProps) {
  const { locale, setLocale, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';
  const isTorMode = roomMode === 'tor';
  const resolvedE2eeState: E2eeState = e2eeState ?? (e2eeReady ? 'verified' : 'waiting_peer');
  const isSasVerified = resolvedE2eeState === 'verified';

  const onlineCount = participants.filter((p) => p.online).length;
  const onlineText = t.room.peopleOnline(onlineCount);
  const countdown = formatInactivityDisplay(inactivityRemainingMs, t);
  const timerColorClass =
    inactivityAlertLevel === 'critical'
      ? 'text-destructive font-semibold'
      : inactivityAlertLevel === 'warning'
        ? 'text-amber-600 dark:text-amber-400 font-semibold'
        : 'text-text-secondary';
  const timerIconColorClass =
    inactivityAlertLevel === 'critical'
      ? 'text-destructive'
      : inactivityAlertLevel === 'warning'
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-text-secondary';

  return (
    <>
      <div className="flex-1 overflow-y-auto">
        <div className="min-h-[59px] px-4 border-b border-border-subtle flex items-center justify-between gap-2">
          <PulsoLogo variant="auto" size="sm" />
          {onCloseDrawer && (
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onCloseDrawer}
              aria-label={t.room.closeSidebar}
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-text-secondary hover:bg-item-hover hover:text-text-primary transition cursor-pointer"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="px-4 py-3 border-b border-border-subtle">
          <p className="text-[11px] font-medium uppercase tracking-wider text-text-secondary mb-2">
            {t.room.currentRoom}
          </p>
          <div className="flex items-center justify-between rounded-lg bg-surface-subtle px-3 py-2">
            <span className="font-mono-tabular text-sm font-medium tracking-wider text-text-primary">
              {roomCode}
            </span>
          </div>
          <div className="mt-2.5 flex items-center gap-2 text-xs text-text-secondary">
            <span className="h-2 w-2 rounded-full bg-accent-primary" aria-hidden="true" />
            <span>{onlineText}</span>
          </div>
          {isTorMode && (
            <div className="mt-2.5 space-y-1.5">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-surface-subtle px-2.5 py-0.5 text-[11px] font-medium text-text-primary">
                <Lock className="h-3 w-3 text-text-secondary" aria-hidden="true" />
                <span>{t.torMode.badge}</span>
              </span>
              {onionAddress && (
                <p
                  className="font-mono-tabular text-[11px] text-text-secondary truncate"
                  title={formatOnionHost(onionAddress)}
                >
                  {formatOnionHost(onionAddress)}
                </p>
              )}
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-b border-border-subtle">
          <p className="text-[11px] font-medium uppercase tracking-wider text-text-secondary mb-2">
            {t.room.participants}
          </p>
          <ul className="divide-y divide-border-subtle">
            {participants.slice(0, 2).map((participant) => {
              const isSelf = participant.id === localParticipant.id;
              const isDefaultAnonymous = DEFAULT_GUEST_NAMES.has(participant.displayName);
              const label = isSelf
                ? !isDefaultAnonymous
                  ? t.room.youWithName(participant.displayName)
                  : t.room.you
                : participant.displayName;
              const avatarBg = isSelf ? 'bg-accent-primary' : 'bg-sender-1';
              const statusLabel = participant.online ? t.room.statusOnline : t.room.statusOffline;

              return (
                <li
                  key={participant.id}
                  className="flex items-center justify-between gap-2 rounded-lg px-2 py-2 text-sm text-text-primary hover:bg-item-hover transition-colors"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="relative shrink-0">
                      <span
                        className={`inline-flex h-8 w-8 items-center justify-center rounded-full text-xs font-semibold text-white ${avatarBg}`}
                        aria-hidden="true"
                      >
                        {getInitials(participant.displayName)}
                      </span>
                      <span
                        role="img"
                        aria-label={statusLabel}
                        title={statusLabel}
                        className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-app-shell ${
                          participant.online ? 'bg-accent-primary' : 'bg-text-secondary/50'
                        }`}
                      />
                    </div>
                    <span className="truncate font-medium">{label}</span>
                  </div>
                  <span className="shrink-0 w-6 flex items-center justify-end">
                    {!isTorMode && participant.videoEnabled && (
                      <span
                        role="img"
                        aria-label={t.videoCall.participantVideoActive}
                        title={t.videoCall.participantVideoActive}
                        className="inline-flex shrink-0 items-center justify-center rounded-md bg-surface-subtle p-1 text-accent-primary"
                      >
                        <Video className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="px-4 py-3">
          <p className="text-[11px] font-medium uppercase tracking-wider text-text-secondary mb-1">
            {t.room.aboutRoom}
          </p>
          <p className="text-xs text-text-secondary mb-2.5">
            {t.brand.slogan}
          </p>
          <div
            data-inactivity-level={inactivityAlertLevel}
            className={`flex items-center justify-between gap-2 text-xs ${timerColorClass}`}
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <Clock className={`h-4 w-4 shrink-0 ${timerIconColorClass}`} aria-hidden="true" />
              <span className="font-mono-tabular truncate">{countdown.label}</span>
            </span>
            {onRenewActivity && (
              <button
                type="button"
                onClick={onRenewActivity}
                aria-label={t.inactivity.confirmPresence}
                title={t.inactivity.confirmPresence}
                className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-border-subtle bg-transparent hover:bg-item-hover px-1.5 py-1 text-[11px] font-medium text-text-primary transition cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                <span className="sr-only">{t.inactivity.confirmPresence}</span>
              </button>
            )}
          </div>
          {isTorMode && (
            <div className="mt-2 flex items-center gap-2 text-xs text-text-secondary">
              <VideoOff className="h-3.5 w-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
              <span>{t.torMode.textOnlyNotice}</span>
            </div>
          )}
          <button
            type="button"
            onClick={onOpenSas}
            className={`mt-2.5 w-full flex items-center gap-2 rounded-lg px-2 py-2 text-xs font-medium hover:bg-item-hover transition cursor-pointer text-left ${
              isSasVerified
                ? 'text-accent-primary'
                : resolvedE2eeState === 'awaiting_sas'
                  ? 'text-amber-700 dark:text-amber-400'
                  : 'text-text-primary'
            }`}
          >
            {resolvedE2eeState === 'awaiting_sas' ? (
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            ) : (
              <ShieldCheck
                className={`h-4 w-4 shrink-0 ${isSasVerified ? 'text-accent-primary' : 'text-text-secondary'}`}
                aria-hidden="true"
              />
            )}
            <span className="truncate">{t.e2ee.verifyAction}</span>
          </button>
        </div>
      </div>

      <div className="border-t border-border-subtle px-3 py-3 space-y-2">
        <p className="text-[11px] font-medium uppercase tracking-wider text-text-secondary px-1">
          {t.room.shortcuts}
        </p>

        <div className="space-y-0.5">
          {canCopyInvite && (
            <button
              type="button"
              onClick={onCopyLink}
              className="w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs font-medium text-text-primary hover:bg-item-hover transition cursor-pointer"
            >
              {copiedLink ? (
                <Check className="h-4 w-4 text-accent-primary" aria-hidden="true" />
              ) : (
                <Link2 className="h-4 w-4 text-text-secondary" aria-hidden="true" />
              )}
              <span>{copiedLink ? t.room.linkCopied : t.room.copyLink}</span>
            </button>
          )}

          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs font-medium text-text-primary hover:bg-item-hover transition cursor-pointer"
            >
              <Settings className="h-4 w-4 text-text-secondary" aria-hidden="true" />
              <span>{t.room.settings}</span>
            </button>
          )}

          <button
            type="button"
            onClick={onLeaveRoom}
            className="w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs font-medium text-destructive hover:bg-destructive/10 transition cursor-pointer"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            <span>{t.room.leaveRoom}</span>
          </button>
        </div>

        <div className="pt-2 border-t border-border-subtle space-y-2">
          <div className="relative flex items-center">
            <Globe
              className="h-3.5 w-3.5 text-text-secondary pointer-events-none absolute left-2.5"
              aria-hidden="true"
            />
            <select
              aria-label={t.localeSelector.label}
              value={locale}
              onChange={(e) => setLocale(e.target.value as Locale)}
              className="w-full h-9 rounded-lg border border-border-subtle bg-input pl-8 pr-2.5 text-xs font-medium text-text-primary focus:border-accent-primary focus:outline-none transition cursor-pointer"
            >
              {LOCALE_OPTIONS.map((option) => (
                <option key={option.code} value={option.code}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={isDark}
            aria-label={t.theme.dark}
            onClick={toggleTheme}
            className="w-full flex items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium text-text-primary hover:bg-item-hover transition cursor-pointer"
          >
            <span className="inline-flex items-center gap-2">
              {isDark ? (
                <Moon className="h-3.5 w-3.5 text-text-secondary" aria-hidden="true" />
              ) : (
                <Sun className="h-3.5 w-3.5 text-text-secondary" aria-hidden="true" />
              )}
              <span>{isDark ? t.theme.dark : t.theme.light}</span>
            </span>
            <span
              aria-hidden="true"
              className={`inline-flex h-4 w-7 items-center rounded-full p-0.5 transition ${
                isDark ? 'bg-accent-primary justify-end' : 'bg-text-secondary/30 justify-start'
              }`}
            >
              <span className="h-3 w-3 rounded-full bg-white" />
            </span>
          </button>
        </div>
      </div>
    </>
  );
}

export function RoomSidebar(props: RoomSidebarProps) {
  const { t } = useI18n();

  return (
    <aside
      aria-label={t.room.sidebarAriaLabel}
      className="pulso-print-hide hidden md:flex md:w-64 md:shrink-0 flex-col justify-between bg-app-shell text-text-primary border-r border-border-subtle select-none"
    >
      <RoomSidebarContent {...props} />
    </aside>
  );
}
