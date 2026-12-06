import { useRef, useState } from 'react';
import {
  Check,
  LayoutGrid,
  MessageSquare,
  Mic,
  MicOff,
  MonitorUp,
  PhoneOff,
  ShieldAlert,
  ShieldCheck,
  Video,
  VideoOff,
} from 'lucide-react';
import type { CallLayout } from '../../domain/types';
import { useDismissable } from '../../hooks/useDismissable';
import { useI18n } from '../../i18n';
import { resolveMediaE2eeBadgeState } from '../../media/MediaPort';
import { getInitials } from '../../utils/formatters';
import { MediaVideoElement } from './MediaVideoElement';

interface VideoCallStageProps {
  layout: CallLayout;
  localName: string;
  remoteName: string;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  micEnabled: boolean;
  cameraEnabled: boolean;
  screenSharing: boolean;
  remoteInCall: boolean;
  remoteMicMuted: boolean;
  remoteCameraOff: boolean;
  mediaE2eeActive?: boolean;
  dtlsVerified?: boolean;
  onToggleMic: () => void;
  onToggleCamera: () => void;
  onToggleScreenShare: () => void;
  onEndCall: () => void;
  onChangeLayout: (layout: CallLayout) => void;
  mobileMessagesOpen?: boolean;
  onToggleMobileMessages?: () => void;
}

export function VideoCallStage({
  layout,
  localName,
  remoteName,
  localStream,
  remoteStream,
  micEnabled,
  cameraEnabled,
  screenSharing,
  remoteInCall,
  remoteMicMuted,
  remoteCameraOff,
  mediaE2eeActive = false,
  dtlsVerified = false,
  onToggleMic,
  onToggleCamera,
  onToggleScreenShare,
  onEndCall,
  onChangeLayout,
  mobileMessagesOpen = false,
  onToggleMobileMessages,
}: VideoCallStageProps) {
  const { t } = useI18n();
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const layoutMenuRef = useRef<HTMLDivElement | null>(null);

  useDismissable(layoutMenuOpen, layoutMenuRef, () => setLayoutMenuOpen(false));

  const isPip = layout === 'pip';
  const isFocus = layout === 'focus';

  const containerClass = isPip
    ? 'fixed bottom-20 right-4 z-30 w-56 sm:w-80 aspect-video rounded-xl overflow-hidden bg-[#0B141A] border border-white/10 shadow-modal'
    : isFocus
      ? 'relative flex-1 min-h-0 min-w-0 rounded-xl overflow-hidden bg-[#0B141A] border border-white/10 shadow-bubble m-2 sm:m-4'
      : mobileMessagesOpen
        ? 'order-1 relative shrink-0 h-44 md:h-auto md:flex-1 md:w-[80%] md:min-h-0 md:min-w-0 rounded-xl overflow-hidden bg-[#0B141A] border border-white/10 mx-2 mt-2 md:m-3'
        : 'order-1 relative flex-1 min-h-0 md:w-[80%] md:min-w-0 rounded-xl overflow-hidden bg-[#0B141A] border border-white/10 mx-2 my-2 md:m-3';

  const layoutOptions: { id: CallLayout; label: string }[] = [
    { id: 'hybrid', label: t.videoCall.layoutHybrid },
    { id: 'pip', label: t.videoCall.layoutPip },
    { id: 'focus', label: t.videoCall.layoutFocus },
  ];

  const showRemoteVideo = remoteInCall && !remoteCameraOff && Boolean(remoteStream);
  const mediaBadgeState = resolveMediaE2eeBadgeState({ mediaE2eeActive, dtlsVerified });
  const mediaBadgeLabel =
    mediaBadgeState === 'verified'
      ? t.videoCall.mediaE2eeVerifiedBadge
      : mediaBadgeState === 'verifying'
        ? t.videoCall.mediaE2eeVerifyingBadge
        : t.videoCall.mediaE2eeBlockedBadge;
  const mediaBadgeClass =
    mediaBadgeState === 'verified'
      ? 'border-accent-primary/45 text-[#E9EDEF]'
      : mediaBadgeState === 'verifying'
        ? 'border-amber-400/40 text-amber-200'
        : 'border-destructive/50 text-red-200';

  return (
    <section
      aria-label={t.videoCall.startCall}
      data-call-layout={layout}
      className={`pulso-print-hide ${containerClass}`}
    >
      {/* Remote video feed */}
      <div className="absolute inset-0 flex items-center justify-center bg-[#111B21]">
        {showRemoteVideo ? (
          <MediaVideoElement
            stream={remoteStream}
            label={remoteName}
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex flex-col items-center justify-center gap-2 px-4 text-center">
            <span
              className={`inline-flex items-center justify-center rounded-full bg-sender-1 font-semibold text-white ${
                isPip ? 'h-10 w-10 text-xs' : 'h-16 w-16 text-lg'
              }`}
              aria-hidden="true"
            >
              {getInitials(remoteName)}
            </span>
            <p className={`font-medium text-[#E9EDEF] ${isPip ? 'text-xs' : 'text-sm'}`}>
              {remoteName}
            </p>
            {!isPip && (
              <p className="text-xs text-[#8696A0]">
                {remoteInCall
                  ? remoteCameraOff
                    ? t.videoCall.remoteCameraOffLabel
                    : t.videoCall.youWithCameraOn
                  : t.videoCall.waitingRemoteVideo}
              </p>
            )}
            {remoteInCall && remoteMicMuted && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#202C33] border border-white/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-300">
                <MicOff className="h-3 w-3" aria-hidden="true" />
                <span>{t.videoCall.remoteMutedBadge}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Top-left local camera/screen pill & media E2EE status */}
      {!isPip && (
        <div className="absolute top-3 left-3 z-10 flex items-center gap-2 flex-wrap">
          {screenSharing ? (
            <span className="inline-flex items-center gap-2 rounded-full bg-[#111B21]/90 border border-accent-primary/45 px-3 py-1.5 text-xs font-medium text-[#E9EDEF]">
              <span className="h-2 w-2 rounded-full bg-accent-primary" aria-hidden="true" />
              <span>{t.videoCall.screenSharingBadge}</span>
            </span>
          ) : cameraEnabled ? (
            <span className="inline-flex items-center gap-2 rounded-full bg-[#111B21]/90 border border-accent-primary/35 px-3 py-1.5 text-xs font-medium text-[#E9EDEF]">
              <span className="h-2 w-2 rounded-full bg-accent-primary" aria-hidden="true" />
              <span>{t.videoCall.youWithCameraOn}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-2 rounded-full bg-[#111B21]/90 border border-white/10 px-3 py-1.5 text-xs font-medium text-[#8696A0]">
              <VideoOff className="h-3.5 w-3.5 text-[#8696A0]" aria-hidden="true" />
              <span>{t.videoCall.youWithCameraOff}</span>
            </span>
          )}
          <span
            data-media-e2ee-state={mediaBadgeState}
            className={`inline-flex items-center gap-1.5 rounded-full bg-[#111B21]/90 border px-3 py-1.5 text-xs font-medium ${mediaBadgeClass}`}
          >
            {mediaBadgeState === 'verified' ? (
              <ShieldCheck className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
            ) : (
              <ShieldAlert
                className={`h-3.5 w-3.5 ${mediaBadgeState === 'verifying' ? 'text-amber-400' : 'text-destructive'}`}
                aria-hidden="true"
              />
            )}
            <span>{mediaBadgeLabel}</span>
          </span>
        </div>
      )}

      {/* Top-right local preview mini-PiP */}
      <div
        className={`absolute top-2.5 right-2.5 z-10 overflow-hidden rounded-lg border border-white/15 bg-[#202C33] shadow-bubble flex items-center justify-center ${
          isPip ? 'w-16 h-11' : 'w-28 sm:w-36 aspect-video'
        }`}
      >
        {cameraEnabled || screenSharing ? (
          <>
            <MediaVideoElement
              stream={localStream}
              muted
              label={localName}
              className="h-full w-full object-cover"
            />
            {!localStream && (
              <div className="absolute inset-0 flex items-center justify-center bg-[#202C33]">
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-accent-primary text-[11px] font-semibold text-white">
                  {getInitials(localName)}
                </span>
              </div>
            )}
          </>
        ) : (
          <VideoOff className="h-4 w-4 text-[#8696A0]" aria-hidden="true" />
        )}
      </div>

      {/* Bottom-center 5 floating controls */}
      <div
        className={`absolute left-1/2 -translate-x-1/2 z-20 flex items-center rounded-full bg-[#111B21]/95 border border-white/10 shadow-modal ${
          isPip ? 'bottom-2 gap-1.5 px-2.5 py-1.5' : 'bottom-3 gap-2.5 px-3.5 py-2'
        }`}
      >
        <button
          type="button"
          onClick={onToggleMic}
          aria-label={micEnabled ? t.videoCall.muteMic : t.videoCall.unmuteMic}
          aria-pressed={!micEnabled}
          className={`inline-flex items-center justify-center rounded-full text-white transition cursor-pointer ${
            isPip ? 'h-7 w-7' : 'h-9 w-9'
          } ${
            micEnabled
              ? 'bg-[#2A3942] hover:bg-[#374854]'
              : 'bg-destructive hover:brightness-95'
          }`}
        >
          {micEnabled ? (
            <Mic className={isPip ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
          ) : (
            <MicOff className={isPip ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          onClick={onToggleCamera}
          aria-label={cameraEnabled ? t.videoCall.disableCamera : t.videoCall.enableCamera}
          aria-pressed={!cameraEnabled}
          className={`inline-flex items-center justify-center rounded-full text-white transition cursor-pointer ${
            isPip ? 'h-7 w-7' : 'h-9 w-9'
          } ${
            cameraEnabled
              ? 'bg-[#2A3942] hover:bg-[#374854]'
              : 'bg-destructive hover:brightness-95'
          }`}
        >
          {cameraEnabled ? (
            <Video className={isPip ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
          ) : (
            <VideoOff className={isPip ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          onClick={onToggleScreenShare}
          aria-label={screenSharing ? t.videoCall.stopScreenShare : t.videoCall.shareScreen}
          aria-pressed={screenSharing}
          className={`inline-flex items-center justify-center rounded-full text-white transition cursor-pointer ${
            isPip ? 'h-7 w-7' : 'h-9 w-9'
          } ${
            screenSharing
              ? 'bg-accent-primary hover:brightness-95'
              : 'bg-[#2A3942] hover:bg-[#374854]'
          }`}
        >
          <MonitorUp className={isPip ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={onEndCall}
          aria-label={t.videoCall.endCall}
          className={`inline-flex items-center justify-center rounded-full bg-destructive hover:brightness-95 text-white transition cursor-pointer ${
            isPip ? 'h-7 w-7' : 'h-9 w-9'
          }`}
        >
          <PhoneOff className={isPip ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
        </button>

        <div className="relative" ref={layoutMenuRef}>
          <button
            type="button"
            onClick={() => setLayoutMenuOpen((prev) => !prev)}
            aria-label={t.videoCall.switchLayout}
            aria-haspopup="menu"
            aria-expanded={layoutMenuOpen}
            className={`inline-flex items-center justify-center rounded-full bg-[#2A3942] hover:bg-[#374854] text-white transition cursor-pointer ${
              isPip ? 'h-7 w-7' : 'h-9 w-9'
            }`}
          >
            <LayoutGrid className={isPip ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
          </button>

          {layoutMenuOpen && (
            <div
              role="menu"
              aria-label={t.videoCall.switchLayout}
              className="absolute bottom-full right-0 mb-2 w-48 rounded-lg border border-white/10 bg-[#202C33] shadow-modal py-1 z-30"
            >
              {layoutOptions.map((option) => {
                const selected = layout === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => {
                      onChangeLayout(option.id);
                      setLayoutMenuOpen(false);
                    }}
                    className="w-full flex items-center justify-between px-3 py-1.5 text-xs font-medium text-[#E9EDEF] hover:bg-[#2A3942] transition cursor-pointer text-left"
                  >
                    <span>{option.label}</span>
                    {selected && (
                      <Check className="h-3.5 w-3.5 text-accent-primary" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {layout === 'hybrid' && onToggleMobileMessages && (
          <button
            type="button"
            onClick={onToggleMobileMessages}
            aria-label={
              mobileMessagesOpen
                ? t.videoCall.backToVideo
                : t.videoCall.mobileToggleMessages
            }
            aria-expanded={mobileMessagesOpen}
            className={`md:hidden inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-white transition cursor-pointer ${
              mobileMessagesOpen
                ? 'bg-accent-primary hover:brightness-95'
                : 'bg-[#2A3942] hover:bg-[#374854]'
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="sr-only sm:not-sr-only">
              {mobileMessagesOpen
                ? t.videoCall.backToVideo
                : t.videoCall.mobileToggleMessages}
            </span>
          </button>
        )}
      </div>
    </section>
  );
}
