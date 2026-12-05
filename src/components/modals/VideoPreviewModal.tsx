import { useRef } from 'react';
import { Info, Mic, MicOff, Server, ShieldAlert, ShieldCheck, Video, VideoOff, X } from 'lucide-react';
import type { RuntimeInfo } from '../../domain/types';
import { useModalA11y } from '../../hooks/useModalA11y';
import { formatTurnProviderLabel, useI18n } from '../../i18n';
import type { MediaDeviceOption } from '../../media/MediaPort';
import { getInitials } from '../../utils/formatters';
import { MediaVideoElement } from '../video/MediaVideoElement';

interface VideoPreviewModalProps {
  open: boolean;
  localName: string;
  localStream: MediaStream | null;
  cameras: MediaDeviceOption[];
  microphones: MediaDeviceOption[];
  selectedCameraId: string | null;
  selectedMicrophoneId: string | null;
  micEnabled: boolean;
  cameraEnabled: boolean;
  audioLevel: number;
  mediaE2eeSupported?: boolean;
  turnConfigured?: boolean;
  turnProvider?: RuntimeInfo['turnProvider'];
  onSelectCamera: (deviceId: string) => void;
  onSelectMicrophone: (deviceId: string) => void;
  onToggleMic: () => void;
  onToggleCamera: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

export function VideoPreviewModal({
  open,
  localName,
  localStream,
  cameras,
  microphones,
  selectedCameraId,
  selectedMicrophoneId,
  micEnabled,
  cameraEnabled,
  audioLevel,
  mediaE2eeSupported = true,
  turnConfigured = false,
  turnProvider,
  onSelectCamera,
  onSelectMicrophone,
  onToggleMic,
  onToggleCamera,
  onConfirm,
  onCancel,
}: VideoPreviewModalProps) {
  const { t } = useI18n();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalA11y(open, closeBtnRef, onCancel);

  if (!open) return null;

  const normalizedLevel = micEnabled ? Math.max(0, Math.min(100, audioLevel)) : 0;
  const turnProviderLabel = turnConfigured ? formatTurnProviderLabel(turnProvider) : undefined;
  const turnBadgeLabel = t.turn.badge(turnProviderLabel);
  const turnNoticeLabel = t.turn.transparencyNotice(turnProviderLabel);

  return (
    <div className="pulso-print-hide fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-sm p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="video-preview-modal-title"
        className="w-full max-w-lg rounded-2xl border border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#1E2133] shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-[#2E3248]">
          <h2
            id="video-preview-modal-title"
            className="text-base font-semibold text-[#111827] dark:text-slate-100"
          >
            {t.videoCall.previewTitle}
          </h2>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onCancel}
            aria-label={t.e2ee.close}
            className="rounded-lg p-1.5 text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-[#2A2E45] transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B3DF5]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="relative aspect-video w-full rounded-xl overflow-hidden bg-[#141522] flex items-center justify-center">
            {cameraEnabled ? (
              <>
                <MediaVideoElement
                  stream={localStream}
                  muted
                  label={t.videoCall.youWithCameraOn}
                  className="h-full w-full object-cover"
                />
                {!localStream && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-[#1B1D2C] to-[#282B42]">
                    <span className="inline-flex h-16 w-16 items-center justify-center rounded-full bg-[#5B3DF5] text-lg font-bold text-white">
                      {getInitials(localName)}
                    </span>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/20 border border-emerald-400/30 px-3 py-1 text-xs font-medium text-emerald-300">
                      <span className="h-2 w-2 rounded-full bg-[#22C55E]" aria-hidden="true" />
                      <span>{t.videoCall.youWithCameraOn}</span>
                    </span>
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 text-slate-300">
                <VideoOff className="h-8 w-8 text-slate-400" aria-hidden="true" />
                <span className="text-xs font-medium">{t.videoCall.youWithCameraOff}</span>
              </div>
            )}

            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-2">
              <button
                type="button"
                onClick={onToggleMic}
                aria-label={micEnabled ? t.videoCall.muteMic : t.videoCall.unmuteMic}
                aria-pressed={!micEnabled}
                className={`inline-flex h-9 w-9 items-center justify-center rounded-full text-white transition cursor-pointer ${
                  micEnabled
                    ? 'bg-slate-900/75 hover:bg-slate-900'
                    : 'bg-red-500 hover:bg-red-600'
                }`}
              >
                {micEnabled ? (
                  <Mic className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <MicOff className="h-4 w-4" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                onClick={onToggleCamera}
                aria-label={cameraEnabled ? t.videoCall.disableCamera : t.videoCall.enableCamera}
                aria-pressed={!cameraEnabled}
                className={`inline-flex h-9 w-9 items-center justify-center rounded-full text-white transition cursor-pointer ${
                  cameraEnabled
                    ? 'bg-slate-900/75 hover:bg-slate-900'
                    : 'bg-red-500 hover:bg-red-600'
                }`}
              >
                {cameraEnabled ? (
                  <Video className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <VideoOff className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs font-medium text-slate-600 dark:text-slate-300">
              <span>{t.videoCall.audioLevelLabel}</span>
              <span>{normalizedLevel}%</span>
            </div>
            <div
              role="progressbar"
              aria-label={t.videoCall.audioLevelLabel}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={normalizedLevel}
              className="h-2 w-full rounded-full bg-slate-200 dark:bg-[#2B2F45] overflow-hidden"
            >
              <div
                className="h-full rounded-full bg-[#22C55E] transition-all duration-150"
                style={{ width: `${normalizedLevel}%` }}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="preview-camera-select"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                {t.videoCall.cameraSelectLabel}
              </label>
              <select
                id="preview-camera-select"
                value={selectedCameraId ?? ''}
                onChange={(e) => onSelectCamera(e.target.value)}
                disabled={cameras.length === 0}
                className="w-full rounded-xl border border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#232638] px-3 py-2 text-xs text-[#111827] dark:text-slate-100 focus:border-[#5B3DF5] focus:outline-none"
              >
                {cameras.map((cam) => (
                  <option key={cam.deviceId} value={cam.deviceId}>
                    {cam.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="preview-mic-select"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
              >
                {t.videoCall.microphoneSelectLabel}
              </label>
              <select
                id="preview-mic-select"
                value={selectedMicrophoneId ?? ''}
                onChange={(e) => onSelectMicrophone(e.target.value)}
                disabled={microphones.length === 0}
                className="w-full rounded-xl border border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#232638] px-3 py-2 text-xs text-[#111827] dark:text-slate-100 focus:border-[#5B3DF5] focus:outline-none"
              >
                {microphones.map((mic) => (
                  <option key={mic.deviceId} value={mic.deviceId}>
                    {mic.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div
            data-media-e2ee-preview={mediaE2eeSupported ? 'ready' : 'blocked'}
            className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
              mediaE2eeSupported
                ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/70 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
                : 'border-red-200 dark:border-red-500/35 bg-red-50/80 dark:bg-red-500/10 text-red-800 dark:text-red-200'
            }`}
          >
            {mediaE2eeSupported ? (
              <ShieldCheck className="h-4 w-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            ) : (
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" aria-hidden="true" />
            )}
            <span>
              {mediaE2eeSupported
                ? t.videoCall.previewMediaE2eeReady
                : t.videoCall.previewMediaE2eeBlocked}
            </span>
          </div>

          {turnConfigured && (
            <div
              role="note"
              aria-label={turnBadgeLabel}
              data-turn-preview-notice="true"
              data-turn-provider={turnProviderLabel ? turnProvider : undefined}
              className="rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 px-3 py-2.5 text-xs text-amber-950 dark:text-amber-100 space-y-1.5"
            >
              <div className="flex items-center gap-1.5">
                <span
                  data-turn-preview-badge="true"
                  className="inline-flex items-center gap-1 rounded-full border border-amber-300/80 dark:border-amber-500/40 bg-amber-100/80 dark:bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold leading-none text-amber-900 dark:text-amber-100"
                >
                  <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{turnBadgeLabel}</span>
                </span>
              </div>
              <p className="flex items-start gap-2 leading-relaxed">
                <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-600 dark:text-amber-300" aria-hidden="true" />
                <span>{turnNoticeLabel}</span>
              </p>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 px-5 py-4 border-t border-slate-200 dark:border-[#2E3248] bg-slate-50/70 dark:bg-[#181B2A]">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-xl border border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#232638] hover:bg-slate-100 dark:hover:bg-[#2B2F45] px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer"
          >
            {t.videoCall.previewCancel}
          </button>
          <button
            type="button"
            disabled={!mediaE2eeSupported}
            onClick={onConfirm}
            className="rounded-xl bg-[#5B3DF5] hover:bg-[#4E32D9] disabled:opacity-50 disabled:cursor-not-allowed px-4 py-2 text-xs font-semibold text-white transition cursor-pointer"
          >
            {t.videoCall.previewConfirm}
          </button>
        </div>
      </div>
    </div>
  );
}
