import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronLeft, Info, MessageSquare, RefreshCw, ShieldAlert, VideoOff, X } from 'lucide-react';
import { buildCompactInvite, parseInviteUrl } from '../domain/inviteLink';
import type {
  ConnectionStatus,
  EphemeralMessage,
  Participant,
  RoomErrorCode,
  RoomMode,
  RuntimeInfo,
} from '../domain/types';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useModalA11y } from '../hooks/useModalA11y';
import { formatTurnProviderLabel, useI18n } from '../i18n';
import type { MediaErrorCode } from '../media/MediaPort';
import {
  DEFAULT_INACTIVITY_DURATION_MS,
  type InactivityAlertLevel,
} from '../session/inactivityTimer';
import type { E2eeState } from '../session/useRoomSession';
import type { RemoteCallNoticeKind, VideoCallController } from '../session/useVideoCall';
import { MessageComposer } from './MessageComposer';
import { MessageList } from './MessageList';
import { VideoPreviewModal } from './modals/VideoPreviewModal';
import { RoomHeader } from './RoomHeader';
import { RoomSidebar, RoomSidebarContent } from './RoomSidebar';
import { LeaveRoomDialog } from './modals/LeaveRoomDialog';
import { SasVerificationModal } from './modals/SasVerificationModal';
import { SettingsModal } from './modals/SettingsModal';
import { ScreenShield } from './privacy/ScreenShield';
import { SessionWatermark } from './privacy/SessionWatermark';
import { VideoCallStage } from './video/VideoCallStage';

interface RoomScreenProps {
  roomCode: string;
  roomMode?: RoomMode;
  onionAddress?: string | null;
  runtimeInfo?: RuntimeInfo;
  inviteUrl: string | null;
  connectionStatus?: ConnectionStatus;
  roomErrorCode?: RoomErrorCode | null;
  onDismissRoomError?: () => void;
  isHost: boolean;
  localParticipant: Participant;
  participants: Participant[];
  messages: EphemeralMessage[];
  videoCall?: VideoCallController;
  typingParticipantName?: string | null;
  sasCode: string | null;
  e2eeReady: boolean;
  e2eeState: E2eeState;
  localSasConfirmed: boolean;
  peerSasConfirmed: boolean;
  hasLinkSecret: boolean;
  inactivityRemainingMs?: number;
  inactivityAlertLevel?: InactivityAlertLevel;
  onRenewActivity?: () => Promise<void>;
  onSendMessage: (text: string) => Promise<void>;
  onConfirmSas: () => Promise<void>;
  onRejectSas: () => Promise<void>;
  onTypingChange?: (isTyping: boolean) => void;
  onOpenSettings?: () => void;
  onLeaveRoom: () => Promise<void>;
}

export function RoomScreen({
  roomCode,
  roomMode = 'normal',
  onionAddress,
  runtimeInfo,
  inviteUrl,
  connectionStatus,
  roomErrorCode,
  onDismissRoomError,
  isHost,
  localParticipant,
  participants,
  messages,
  videoCall,
  typingParticipantName,
  sasCode,
  e2eeReady,
  e2eeState,
  localSasConfirmed,
  peerSasConfirmed,
  hasLinkSecret,
  inactivityRemainingMs = DEFAULT_INACTIVITY_DURATION_MS,
  inactivityAlertLevel = 'normal',
  onRenewActivity,
  onSendMessage,
  onConfirmSas,
  onRejectSas,
  onTypingChange,
  onOpenSettings,
  onLeaveRoom,
}: RoomScreenProps) {
  const { t } = useI18n();
  const isTorMode = roomMode === 'tor';
  const isTunnelActive = !isTorMode && runtimeInfo?.tunnelActive === true;
  const tunnelProviderLabel =
    runtimeInfo?.tunnelProvider === 'cloudflare' || !runtimeInfo?.tunnelProvider
      ? 'Cloudflare'
      : runtimeInfo.tunnelProvider;
  const isExternalTurnActive =
    !isTorMode && runtimeInfo?.runtimeMode !== 'tor' && runtimeInfo?.turnConfigured === true;
  const turnProvider = isExternalTurnActive ? runtimeInfo?.turnProvider : undefined;
  const turnProviderLabel = formatTurnProviderLabel(turnProvider);
  const turnBadgeLabel = t.turn.badge(turnProviderLabel);
  const turnNoticeLabel = t.turn.transparencyNotice(turnProviderLabel);
  const compactCopy = useCopyFeedback();
  const linkCopy = useCopyFeedback();
  const onionCopy = useCopyFeedback();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [mobileVideoChatOpen, setMobileVideoChatOpen] = useState(false);
  const [antiPrintscreenEnabled, setAntiPrintscreenEnabled] = useState(true);
  const [watermarkEnabled, setWatermarkEnabled] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [sasModalOpen, setSasModalOpen] = useState(() => e2eeState === 'awaiting_sas');
  const prevE2eeStateRef = useRef<E2eeState>(e2eeState);
  const mobileSidebarButtonRef = useRef<HTMLButtonElement | null>(null);
  const mobileSidebarCloseRef = useRef<HTMLButtonElement | null>(null);
  const restoreDrawerFocusRef = useRef(true);

  useEffect(() => {
    const prev = prevE2eeStateRef.current;
    prevE2eeStateRef.current = e2eeState;
    if (e2eeState === 'awaiting_sas' && prev !== 'awaiting_sas') {
      setSasModalOpen(true);
    } else if (e2eeState === 'verified' && prev === 'awaiting_sas') {
      setSasModalOpen(false);
    } else if (e2eeState === 'waiting_peer' || e2eeState === 'mitm_blocked') {
      setSasModalOpen(false);
    }
  }, [e2eeState]);

  if (mobileSidebarOpen) {
    restoreDrawerFocusRef.current = true;
  }

  useModalA11y(
    mobileSidebarOpen,
    mobileSidebarCloseRef,
    () => setMobileSidebarOpen(false),
    {
      preventEscapeDefault: true,
      shouldRestoreFocus: () => restoreDrawerFocusRef.current,
    },
  );

  const parsedInvite = inviteUrl ? parseInviteUrl(inviteUrl) : null;
  const compactInvite =
    parsedInvite?.secretKey ? buildCompactInvite(roomCode, parsedInvite.secretKey) : null;
  const canCopyInvite = Boolean(inviteUrl);

  const handleCopyCompactInvite = () => {
    if (!compactInvite) return;
    compactCopy.triggerCopy(compactInvite);
  };
  const handleCopyLink = () => {
    if (!inviteUrl) return;
    linkCopy.triggerCopy(inviteUrl);
  };
  const handleCopyOnion = () => {
    if (!onionAddress) return;
    onionCopy.triggerCopy(onionAddress);
  };

  const composerDisabled = e2eeState !== 'verified';
  const composerDisabledPlaceholder =
    e2eeState === 'waiting_peer'
      ? t.e2ee.composerWaitingPeer
      : e2eeState === 'handshaking'
        ? t.e2ee.composerHandshaking
        : e2eeState === 'awaiting_sas'
          ? t.e2ee.composerAwaitingSas
          : undefined;

  const remoteParticipant = participants.find((p) => p.id !== localParticipant.id);
  const remoteName = remoteParticipant?.displayName ?? t.defaultGuestName;

  const isNatBlockedWithoutTurn =
    !isTorMode &&
    videoCall?.error === 'connection_failed' &&
    runtimeInfo?.turnConfigured === false;

  const mediaErrorMessages: Record<MediaErrorCode, string> = {
    permission_denied: t.errors.mediaPermissionDenied,
    media_unavailable: t.errors.mediaUnavailable,
    connection_failed: isNatBlockedWithoutTurn
      ? t.errors.mediaConnectionFailedNoTurn
      : t.errors.mediaConnectionFailed,
    dtls_fingerprint_mismatch: t.errors.mediaDtlsFingerprintMismatch,
    media_e2ee_unsupported: t.errors.mediaE2eeUnsupported,
    screen_share_denied: t.errors.screenShareDenied,
  };

  const noticeTextMap: Record<RemoteCallNoticeKind, string> = {
    muted: t.videoCall.peerMuted(remoteName),
    cameraOff: t.videoCall.peerCameraOff(remoteName),
    leftCall: t.videoCall.peerLeftCall(remoteName),
  };

  const isCallActive = !isTorMode && (videoCall?.isCallActive ?? false);
  const activeLayout = videoCall?.layout ?? 'hybrid';
  const isFocusLayout = isCallActive && activeLayout === 'focus';
  const isHybridLayout = isCallActive && activeLayout === 'hybrid';
  const isPipLayout = isCallActive && activeLayout === 'pip';

  const handleOpenSettings = () => {
    if (onOpenSettings) {
      onOpenSettings();
      return;
    }
    if (!isTorMode && videoCall) {
      void videoCall.refreshDevices();
    }
    setSettingsOpen(true);
  };

  const messageSection = (
    <>
      <ScreenShield
        enabled={antiPrintscreenEnabled}
        overlay={<SessionWatermark enabled={watermarkEnabled} roomCode={roomCode} />}
      >
        <MessageList
          roomCode={roomCode}
          roomMode={roomMode}
          onionAddress={onionAddress}
          isHost={isHost}
          localParticipantId={localParticipant.id}
          messages={messages}
          typingParticipantName={typingParticipantName}
          canCopyInvite={canCopyInvite}
          copiedCompactInvite={compactCopy.copied}
          copiedLink={linkCopy.copied}
          copiedOnion={onionCopy.copied}
          onCopyCompactInvite={compactInvite ? handleCopyCompactInvite : undefined}
          onShareLink={handleCopyLink}
          onCopyOnion={handleCopyOnion}
        />
      </ScreenShield>
      <MessageComposer
        onSendMessage={onSendMessage}
        onTypingChange={onTypingChange}
        compact={isHybridLayout || isFocusLayout}
        disabled={composerDisabled}
        disabledPlaceholder={composerDisabledPlaceholder}
      />
    </>
  );
  return (
    <div className="h-dvh w-full flex overflow-hidden bg-[#F8F9FC] dark:bg-[#1A1C2A] transition-colors">
      <div className="pulso-print-notice" aria-hidden="true">
        {t.privacy.printBlockedNotice}
      </div>
      <RoomSidebar
        roomCode={roomCode}
        roomMode={roomMode}
        onionAddress={onionAddress}
        localParticipant={localParticipant}
        participants={participants}
        copiedLink={linkCopy.copied}
        canCopyInvite={canCopyInvite}
        e2eeReady={e2eeReady}
        e2eeState={e2eeState}
        inactivityRemainingMs={inactivityRemainingMs}
        inactivityAlertLevel={inactivityAlertLevel}
        onRenewActivity={onRenewActivity ? () => void onRenewActivity() : undefined}
        onCopyLink={handleCopyLink}
        onOpenSas={() => setSasModalOpen(true)}
        onOpenSettings={handleOpenSettings}
        onLeaveRoom={() => setLeaveConfirmOpen(true)}
      />

      <div className="flex-1 flex flex-col min-w-0 min-h-0 relative">
        <RoomHeader
          roomCode={roomCode}
          roomMode={roomMode}
          tunnelActive={isTunnelActive}
          tunnelProvider={runtimeInfo?.tunnelProvider}
          turnConfigured={isExternalTurnActive}
          turnProvider={turnProvider}
          connectionStatus={connectionStatus}
          participants={participants}
          copiedLink={linkCopy.copied}
          canCopyInvite={canCopyInvite}
          isCallActive={isCallActive}
          mediaE2eeActive={videoCall?.snapshot.mediaE2eeActive}
          dtlsVerified={videoCall?.snapshot.dtlsVerified}
          mediaE2eeBlocked={
            !isTorMode &&
            (videoCall?.error === 'media_e2ee_unsupported' ||
              videoCall?.snapshot.mediaE2eeSupported === false)
          }
          onStartVideoCall={!isTorMode && videoCall ? () => void videoCall.openPreview() : undefined}
          e2eeReady={e2eeReady}
          e2eeState={e2eeState}
          inactivityRemainingMs={inactivityRemainingMs}
          inactivityAlertLevel={inactivityAlertLevel}
          onCopyLink={handleCopyLink}
          onOpenSas={() => setSasModalOpen(true)}
          onOpenSettings={handleOpenSettings}
          onLeaveRoom={() => setLeaveConfirmOpen(true)}
          mobileSidebarOpen={mobileSidebarOpen}
          onToggleMobileSidebar={() => setMobileSidebarOpen((prev) => !prev)}
          mobileSidebarButtonRef={mobileSidebarButtonRef}
        />

        {e2eeState === 'awaiting_sas' && (
          <div
            role="status"
            aria-live="polite"
            data-sas-pending-banner="true"
            className="pulso-print-hide mx-4 sm:mx-5 mt-2.5 flex items-center justify-between gap-3 rounded-xl border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/15 px-4 py-2.5 text-xs font-medium text-amber-900 dark:text-amber-200"
          >
            <div className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span>
                {localSasConfirmed && !peerSasConfirmed
                  ? t.e2ee.waitingPeerSasConfirmation
                  : t.e2ee.pendingBanner}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSasModalOpen(true)}
              className="shrink-0 rounded-lg bg-amber-600 hover:bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white transition cursor-pointer"
            >
              {t.e2ee.reopenSasModal}
            </button>
          </div>
        )}

        {isTunnelActive && (
          <div
            role="note"
            data-tunnel-transparency-notice="true"
            className="pulso-print-hide mx-4 sm:mx-5 mt-2.5 flex items-start gap-2 rounded-xl border border-sky-200/90 dark:border-sky-500/30 bg-sky-50/80 dark:bg-sky-500/10 px-4 py-2 text-xs text-sky-950 dark:text-sky-100"
          >
            <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-sky-600 dark:text-sky-300" aria-hidden="true" />
            <span>{t.tunnel.transparencyNotice(tunnelProviderLabel)}</span>
          </div>
        )}

        {isExternalTurnActive && (
          <div
            role="note"
            aria-label={turnBadgeLabel}
            data-turn-transparency-notice="true"
            data-turn-provider={turnProviderLabel ? turnProvider : undefined}
            className="pulso-print-hide mx-4 sm:mx-5 mt-2.5 flex items-start gap-2 rounded-xl border border-amber-200/90 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 px-4 py-2 text-xs text-amber-950 dark:text-amber-100"
          >
            <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-600 dark:text-amber-300" aria-hidden="true" />
            <span>{turnNoticeLabel}</span>
          </div>
        )}

        {connectionStatus === 'reconnecting' && (
          <div
            role="status"
            aria-live="polite"
            data-connection-status-banner="reconnecting"
            className="pulso-print-hide mx-4 sm:mx-5 mt-2.5 flex items-center gap-2 rounded-xl border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/15 px-4 py-2 text-xs font-medium text-amber-900 dark:text-amber-200"
          >
            <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span>{t.room.reconnectingBanner}</span>
          </div>
        )}

        {roomErrorCode && (
          <div
            role="alert"
            className="pulso-print-hide mx-4 sm:mx-5 mt-2.5 flex items-center justify-between gap-3 rounded-xl border border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-950/50 px-4 py-2.5 text-xs font-medium text-red-800 dark:text-red-200"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />
              <span>{t.errors[roomErrorCode]}</span>
            </div>
            {onDismissRoomError && (
              <button
                type="button"
                onClick={onDismissRoomError}
                aria-label={t.errors.dismissError}
                className="shrink-0 rounded-lg p-1 hover:bg-red-200/60 dark:hover:bg-red-500/20 transition cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {inactivityAlertLevel !== 'normal' && (
          <div
            role={inactivityAlertLevel === 'critical' ? 'alert' : 'status'}
            aria-live={inactivityAlertLevel === 'critical' ? 'assertive' : 'polite'}
            data-inactivity-banner={inactivityAlertLevel}
            className={`pulso-print-hide mx-4 sm:mx-5 mt-2.5 flex items-center justify-between gap-3 rounded-xl border px-4 py-2.5 text-xs font-medium transition-colors ${
              inactivityAlertLevel === 'critical'
                ? 'border-[#EF4444] bg-red-50 dark:bg-red-500/15 text-red-800 dark:text-red-200'
                : 'border-[#F59E0B] bg-amber-50 dark:bg-amber-500/15 text-amber-900 dark:text-amber-200'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle
                className={`h-4 w-4 shrink-0 ${
                  inactivityAlertLevel === 'critical' ? 'text-[#EF4444]' : 'text-[#F59E0B]'
                }`}
                aria-hidden="true"
              />
              <span>
                {inactivityAlertLevel === 'critical'
                  ? t.inactivity.criticalBanner
                  : t.inactivity.warningBanner}
              </span>
            </div>
            {onRenewActivity && (
              <button
                type="button"
                onClick={() => void onRenewActivity()}
                className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold text-white transition cursor-pointer ${
                  inactivityAlertLevel === 'critical'
                    ? 'bg-[#EF4444] hover:bg-red-600'
                    : 'bg-[#F59E0B] hover:bg-amber-600'
                }`}
              >
                {t.inactivity.renewActivity}
              </button>
            )}
          </div>
        )}

        {isTorMode && (
          <div className="mx-4 sm:mx-5 mt-3 rounded-xl border border-purple-200 dark:border-purple-500/30 bg-purple-50/80 dark:bg-purple-500/10 px-4 py-2.5 text-xs text-purple-950 dark:text-purple-100 space-y-1">
            <p id="tor-video-blocked-notice" className="flex items-center gap-2 font-medium">
              <VideoOff className="h-3.5 w-3.5 shrink-0 text-purple-700 dark:text-purple-300" aria-hidden="true" />
              <span>{t.videoCall.torBlockedNotice}</span>
            </p>
            <p className="flex items-start gap-2 text-[11px] text-purple-800/90 dark:text-purple-200/90 leading-relaxed">
              <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-purple-600 dark:text-purple-300" aria-hidden="true" />
              <span>{t.torMode.securityLevelNotice}</span>
            </p>
          </div>
        )}

        {!isTorMode && videoCall?.error && (
          <div
            role="alert"
            data-media-error={videoCall.error}
            data-nat-no-turn={isNatBlockedWithoutTurn ? 'true' : undefined}
            className="mx-4 sm:mx-5 mt-3 flex items-center justify-between gap-3 rounded-xl border border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/15 px-4 py-2.5 text-xs font-medium text-amber-900 dark:text-amber-200"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span>{mediaErrorMessages[videoCall.error]}</span>
            </div>
            <button
              type="button"
              onClick={videoCall.dismissError}
              aria-label={t.videoCall.dismissNotice}
              className="shrink-0 rounded-lg p-1 hover:bg-amber-200/60 dark:hover:bg-amber-500/20 transition cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {!isTorMode && videoCall && videoCall.activeNotices.length > 0 && (
          <div className="mx-4 sm:mx-5 mt-2 space-y-1.5">
            {videoCall.activeNotices.map((kind) => (
              <div
                key={kind}
                role="status"
                aria-live="polite"
                className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#232638] px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 shadow-xs"
              >
                <span>{noticeTextMap[kind]}</span>
                <button
                  type="button"
                  onClick={() => videoCall.dismissNotice(kind)}
                  aria-label={t.videoCall.dismissNotice}
                  className="shrink-0 rounded-lg p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-100 transition cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        {isFocusLayout && videoCall ? (
          <div className="flex-1 flex min-h-0 min-w-0">
            <VideoCallStage
              layout="focus"
              localName={localParticipant.displayName}
              remoteName={remoteName}
              localStream={videoCall.snapshot.localStream}
              remoteStream={videoCall.snapshot.remoteStream}
              micEnabled={videoCall.snapshot.micEnabled}
              cameraEnabled={videoCall.snapshot.cameraEnabled}
              screenSharing={videoCall.snapshot.screenSharing}
              remoteInCall={videoCall.snapshot.remoteInCall}
              remoteMicMuted={videoCall.snapshot.remoteMicMuted}
              remoteCameraOff={videoCall.snapshot.remoteCameraOff}
              mediaE2eeActive={videoCall.snapshot.mediaE2eeActive}
              dtlsVerified={videoCall.snapshot.dtlsVerified}
              onToggleMic={() => void videoCall.toggleMic()}
              onToggleCamera={() => void videoCall.toggleCamera()}
              onToggleScreenShare={() => void videoCall.toggleScreenShare()}
              onEndCall={() => void videoCall.endCall()}
              onChangeLayout={videoCall.setLayout}
            />

            {videoCall.focusChatOpen ? (
              <aside
                aria-label={t.messages.listAriaLabel}
                className="fixed inset-0 z-30 md:static md:w-80 lg:w-96 shrink-0 flex flex-col border-l border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#1A1C2A] min-h-0"
              >
                <div className="shrink-0 flex items-center justify-between px-3.5 py-2.5 border-b border-slate-200 dark:border-[#2E3248]">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {t.messages.listAriaLabel}
                  </span>
                  <button
                    type="button"
                    onClick={() => videoCall.setFocusChatOpen(false)}
                    aria-label={t.videoCall.hideMessages}
                    aria-expanded="true"
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#232638] transition cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t.videoCall.hideMessages}</span>
                  </button>
                </div>
                {messageSection}
              </aside>
            ) : (
              <div className="shrink-0 flex items-start border-l border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#1A1C2A] p-2">
                <button
                  type="button"
                  onClick={() => videoCall.setFocusChatOpen(true)}
                  aria-label={t.videoCall.showMessages}
                  aria-expanded="false"
                  className="inline-flex flex-col items-center gap-1.5 rounded-xl border border-slate-200 dark:border-[#2E3248] bg-slate-50 dark:bg-[#232638] hover:bg-slate-100 dark:hover:bg-[#2B2F45] px-2.5 py-3 text-xs font-medium text-slate-700 dark:text-slate-200 transition cursor-pointer"
                >
                  <ChevronLeft className="h-4 w-4 text-[#5B3DF5] dark:text-[#818CF8]" aria-hidden="true" />
                  <MessageSquare className="h-4 w-4 text-[#5B3DF5] dark:text-[#818CF8]" aria-hidden="true" />
                  <span className="sr-only">{t.videoCall.showMessages}</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            <div
              className={
                isHybridLayout
                  ? 'flex-1 flex flex-col md:flex-row min-h-0 min-w-0'
                  : 'flex-1 flex flex-col min-h-0 min-w-0'
              }
            >
              <div
                className={
                  isHybridLayout
                    ? mobileVideoChatOpen
                      ? 'order-2 flex-1 md:flex-none md:w-[20%] md:min-w-[230px] flex flex-col min-h-0 min-w-0 md:border-l md:border-slate-200 dark:md:border-[#2E3248]'
                      : 'hidden md:order-2 md:flex md:flex-none md:w-[20%] md:min-w-[230px] md:flex-col md:min-h-0 md:min-w-0 md:border-l md:border-slate-200 dark:md:border-[#2E3248]'
                    : 'flex-1 flex flex-col min-h-0 min-w-0'
                }
              >
                {messageSection}
              </div>

              {isHybridLayout && videoCall && (
                <VideoCallStage
                  layout="hybrid"
                  localName={localParticipant.displayName}
                  remoteName={remoteName}
                  localStream={videoCall.snapshot.localStream}
                  remoteStream={videoCall.snapshot.remoteStream}
                  micEnabled={videoCall.snapshot.micEnabled}
                  cameraEnabled={videoCall.snapshot.cameraEnabled}
                  screenSharing={videoCall.snapshot.screenSharing}
                  remoteInCall={videoCall.snapshot.remoteInCall}
                  remoteMicMuted={videoCall.snapshot.remoteMicMuted}
                  remoteCameraOff={videoCall.snapshot.remoteCameraOff}
                  mediaE2eeActive={videoCall.snapshot.mediaE2eeActive}
                  dtlsVerified={videoCall.snapshot.dtlsVerified}
                  onToggleMic={() => void videoCall.toggleMic()}
                  onToggleCamera={() => void videoCall.toggleCamera()}
                  onToggleScreenShare={() => void videoCall.toggleScreenShare()}
                  onEndCall={() => void videoCall.endCall()}
                  onChangeLayout={videoCall.setLayout}
                  mobileMessagesOpen={mobileVideoChatOpen}
                  onToggleMobileMessages={() => setMobileVideoChatOpen((prev) => !prev)}
                />
              )}
            </div>

            {isPipLayout && videoCall && (
              <VideoCallStage
                layout="pip"
                localName={localParticipant.displayName}
                remoteName={remoteName}
                localStream={videoCall.snapshot.localStream}
                remoteStream={videoCall.snapshot.remoteStream}
                micEnabled={videoCall.snapshot.micEnabled}
                cameraEnabled={videoCall.snapshot.cameraEnabled}
                screenSharing={videoCall.snapshot.screenSharing}
                remoteInCall={videoCall.snapshot.remoteInCall}
                remoteMicMuted={videoCall.snapshot.remoteMicMuted}
                remoteCameraOff={videoCall.snapshot.remoteCameraOff}
                mediaE2eeActive={videoCall.snapshot.mediaE2eeActive}
                dtlsVerified={videoCall.snapshot.dtlsVerified}
                onToggleMic={() => void videoCall.toggleMic()}
                onToggleCamera={() => void videoCall.toggleCamera()}
                onToggleScreenShare={() => void videoCall.toggleScreenShare()}
                onEndCall={() => void videoCall.endCall()}
                onChangeLayout={videoCall.setLayout}
              />
            )}
          </>
        )}
      </div>

      {mobileSidebarOpen && (
        <div
          className="pulso-print-hide fixed inset-0 z-40 flex md:hidden bg-slate-950/60 backdrop-blur-xs"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setMobileSidebarOpen(false);
            }
          }}
        >
          <div
            id="mobile-room-sidebar"
            role="dialog"
            aria-modal="true"
            aria-label={t.room.sidebarAriaLabel}
            className="w-72 max-w-[85vw] h-full flex flex-col justify-between bg-[#141522] text-slate-200 border-r border-slate-800/80 p-5 overflow-y-auto select-none shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <RoomSidebarContent
              roomCode={roomCode}
              roomMode={roomMode}
              onionAddress={onionAddress}
              localParticipant={localParticipant}
              participants={participants}
              copiedLink={linkCopy.copied}
              canCopyInvite={canCopyInvite}
              e2eeReady={e2eeReady}
              e2eeState={e2eeState}
              inactivityRemainingMs={inactivityRemainingMs}
              inactivityAlertLevel={inactivityAlertLevel}
              onRenewActivity={onRenewActivity ? () => void onRenewActivity() : undefined}
              onCopyLink={() => {
                handleCopyLink();
                setMobileSidebarOpen(false);
              }}
              onOpenSas={() => {
                restoreDrawerFocusRef.current = false;
                setMobileSidebarOpen(false);
                setSasModalOpen(true);
              }}
              onOpenSettings={() => {
                restoreDrawerFocusRef.current = false;
                setMobileSidebarOpen(false);
                handleOpenSettings();
              }}
              onLeaveRoom={() => {
                restoreDrawerFocusRef.current = false;
                setMobileSidebarOpen(false);
                setLeaveConfirmOpen(true);
              }}
              onCloseDrawer={() => setMobileSidebarOpen(false)}
              closeButtonRef={mobileSidebarCloseRef}
            />
          </div>
        </div>
      )}

      {!isTorMode && videoCall && (
        <VideoPreviewModal
          open={videoCall.previewOpen}
          localName={localParticipant.displayName}
          localStream={videoCall.snapshot.localStream}
          cameras={videoCall.snapshot.cameras}
          microphones={videoCall.snapshot.microphones}
          selectedCameraId={videoCall.snapshot.selectedCameraId}
          selectedMicrophoneId={videoCall.snapshot.selectedMicrophoneId}
          micEnabled={videoCall.snapshot.micEnabled}
          cameraEnabled={videoCall.snapshot.cameraEnabled}
          audioLevel={videoCall.snapshot.audioLevel}
          mediaE2eeSupported={videoCall.snapshot.mediaE2eeSupported}
          turnConfigured={isExternalTurnActive}
          turnProvider={turnProvider}
          onSelectCamera={(id) => void videoCall.selectCamera(id)}
          onSelectMicrophone={(id) => void videoCall.selectMicrophone(id)}
          onToggleMic={() => void videoCall.toggleMic()}
          onToggleCamera={() => void videoCall.toggleCamera()}
          onConfirm={() => void videoCall.confirmStartCall()}
          onCancel={videoCall.closePreview}
        />
      )}

      <LeaveRoomDialog
        open={leaveConfirmOpen}
        onCancel={() => setLeaveConfirmOpen(false)}
        onConfirm={() => {
          setLeaveConfirmOpen(false);
          void onLeaveRoom();
        }}
      />

      <SasVerificationModal
        open={sasModalOpen}
        sasCode={sasCode}
        hasLinkSecret={hasLinkSecret}
        e2eeState={e2eeState}
        localSasConfirmed={localSasConfirmed}
        peerSasConfirmed={peerSasConfirmed}
        onConfirmSas={onConfirmSas}
        onRejectSas={onRejectSas}
        onClose={() => setSasModalOpen(false)}
      />

      <SettingsModal
        open={settingsOpen}
        antiPrintscreenEnabled={antiPrintscreenEnabled}
        watermarkEnabled={watermarkEnabled}
        isTorMode={isTorMode}
        cameras={videoCall?.snapshot.cameras}
        microphones={videoCall?.snapshot.microphones}
        selectedCameraId={videoCall?.snapshot.selectedCameraId}
        selectedMicrophoneId={videoCall?.snapshot.selectedMicrophoneId}
        onSelectCamera={
          !isTorMode && videoCall ? (id) => void videoCall.selectCamera(id) : undefined
        }
        onSelectMicrophone={
          !isTorMode && videoCall ? (id) => void videoCall.selectMicrophone(id) : undefined
        }
        onToggleAntiPrintscreen={() => {
          setAntiPrintscreenEnabled((prev) => {
            const next = !prev;
            setLiveAnnouncement(
              next ? t.privacy.shieldEnabledAnnouncement : t.privacy.shieldDisabledAnnouncement,
            );
            return next;
          });
        }}
        onToggleWatermark={() => {
          setWatermarkEnabled((prev) => {
            const next = !prev;
            setLiveAnnouncement(
              next
                ? t.privacy.watermarkEnabledAnnouncement
                : t.privacy.watermarkDisabledAnnouncement,
            );
            return next;
          });
        }}
        onClose={() => setSettingsOpen(false)}
      />

      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </div>
    </div>
  );
}
