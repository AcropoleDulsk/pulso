import { useRef } from 'react';
import { Globe, Mic, Moon, ShieldAlert, ShieldCheck, Sun, Video } from 'lucide-react';
import type { Locale } from '../../domain/types';
import { useModalA11y } from '../../hooks/useModalA11y';
import { LOCALE_OPTIONS, useI18n } from '../../i18n';
import type { MediaDeviceOption } from '../../media/MediaPort';
import { useTheme } from '../../theme/ThemeContext';

interface SettingsModalProps {
  open: boolean;
  antiPrintscreenEnabled: boolean;
  watermarkEnabled: boolean;
  isTorMode?: boolean;
  cameras?: MediaDeviceOption[];
  microphones?: MediaDeviceOption[];
  selectedCameraId?: string | null;
  selectedMicrophoneId?: string | null;
  onSelectCamera?: (deviceId: string) => void;
  onSelectMicrophone?: (deviceId: string) => void;
  onToggleAntiPrintscreen: () => void;
  onToggleWatermark: () => void;
  onClose: () => void;
}

/**
 * Privacy, anti-capture, media device selection, and appearance settings modal.
 * All preferences live strictly in React RAM (zero persistent storage).
 */
export function SettingsModal({
  open,
  antiPrintscreenEnabled,
  watermarkEnabled,
  isTorMode = false,
  cameras = [],
  microphones = [],
  selectedCameraId = null,
  selectedMicrophoneId = null,
  onSelectCamera,
  onSelectMicrophone,
  onToggleAntiPrintscreen,
  onToggleWatermark,
  onClose,
}: SettingsModalProps) {
  const { locale, setLocale, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';

  const firstControlRef = useRef<HTMLButtonElement | null>(null);
  useModalA11y(open, firstControlRef, onClose, { preventEscapeDefault: true });

  if (!open) return null;

  const selectedCameraLabel =
    cameras.find((c) => c.deviceId === selectedCameraId)?.label ??
    cameras[0]?.label ??
    null;
  const selectedMicLabel =
    microphones.find((m) => m.deviceId === selectedMicrophoneId)?.label ??
    microphones[0]?.label ??
    null;
  const canSelectDevices = Boolean(!isTorMode && (onSelectCamera || onSelectMicrophone));

  return (
    <div
      className="pulso-print-hide fixed inset-0 z-50 flex items-center justify-center bg-overlay-backdrop p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-xl border border-border-subtle bg-app-shell text-text-primary shadow-modal transition-colors"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-border-subtle">
          <span
            aria-hidden="true"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-accent-primary"
          >
            <ShieldCheck className="h-5 w-5" />
          </span>
          <div>
            <h2
              id="settings-modal-title"
              className="text-base font-medium text-text-primary"
            >
              {t.privacy.settingsTitle}
            </h2>
            <p className="text-xs text-text-secondary">
              <span className="font-medium">{t.brand.name}</span>
              {' · '}
              <span>{t.brand.slogan}</span>
            </p>
          </div>
        </div>

        {/* Privacy & anti-capture switches */}
        <section className="divide-y divide-border-subtle border-b border-border-subtle">
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <label
              htmlFor="anti-printscreen-switch"
              className="text-xs sm:text-sm font-medium text-text-primary cursor-pointer"
            >
              {t.privacy.antiPrintscreenToggle}
            </label>
            <button
              ref={firstControlRef}
              id="anti-printscreen-switch"
              type="button"
              role="switch"
              aria-checked={antiPrintscreenEnabled}
              onClick={onToggleAntiPrintscreen}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition cursor-pointer ${
                antiPrintscreenEnabled
                  ? 'bg-accent-primary justify-end'
                  : 'bg-text-secondary/30 justify-start'
              }`}
            >
              <span className="h-5 w-5 rounded-full bg-white" />
            </button>
          </div>

          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <label
              htmlFor="watermark-switch"
              className="text-xs sm:text-sm font-medium text-text-primary cursor-pointer"
            >
              {t.privacy.watermarkToggle}
            </label>
            <button
              id="watermark-switch"
              type="button"
              role="switch"
              aria-checked={watermarkEnabled}
              onClick={onToggleWatermark}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition cursor-pointer ${
                watermarkEnabled
                  ? 'bg-accent-primary justify-end'
                  : 'bg-text-secondary/30 justify-start'
              }`}
            >
              <span className="h-5 w-5 rounded-full bg-white" />
            </button>
          </div>
        </section>

        {/* Honest technical disclaimer */}
        <div className="px-4 py-3 border-b border-border-subtle">
          <div
            role="note"
            className="flex items-start gap-2.5 rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-[#2A2215] px-3 py-2.5 text-xs leading-relaxed text-amber-900 dark:text-amber-200"
          >
            <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <p>{t.privacy.honestDisclaimer}</p>
          </div>
        </div>

        {/* Media device settings */}
        <section className="px-4 py-3 border-b border-border-subtle space-y-2.5">
          <h3 className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">
            {t.privacy.mediaSectionTitle}
          </h3>
          {isTorMode ? (
            <div className="rounded-lg border border-border-subtle bg-surface-subtle px-3 py-2.5 text-xs text-text-secondary">
              {t.privacy.mediaTorBlocked}
            </div>
          ) : cameras.length > 0 || microphones.length > 0 ? (
            canSelectDevices ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor="settings-camera-select"
                    className="flex items-center gap-1.5 text-xs font-medium text-text-secondary mb-1.5"
                  >
                    <Video className="h-3.5 w-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
                    <span>{t.videoCall.cameraSelectLabel}</span>
                  </label>
                  <select
                    id="settings-camera-select"
                    value={selectedCameraId ?? cameras[0]?.deviceId ?? ''}
                    onChange={(e) => onSelectCamera?.(e.target.value)}
                    disabled={cameras.length === 0 || !onSelectCamera}
                    className="w-full h-10 rounded-lg border border-border-subtle bg-input px-3 text-xs text-text-primary focus:border-accent-primary focus:outline-none cursor-pointer"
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
                    htmlFor="settings-mic-select"
                    className="flex items-center gap-1.5 text-xs font-medium text-text-secondary mb-1.5"
                  >
                    <Mic className="h-3.5 w-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
                    <span>{t.videoCall.microphoneSelectLabel}</span>
                  </label>
                  <select
                    id="settings-mic-select"
                    value={selectedMicrophoneId ?? microphones[0]?.deviceId ?? ''}
                    onChange={(e) => onSelectMicrophone?.(e.target.value)}
                    disabled={microphones.length === 0 || !onSelectMicrophone}
                    className="w-full h-10 rounded-lg border border-border-subtle bg-input px-3 text-xs text-text-primary focus:border-accent-primary focus:outline-none cursor-pointer"
                  >
                    {microphones.map((mic) => (
                      <option key={mic.deviceId} value={mic.deviceId}>
                        {mic.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="flex items-center gap-2 rounded-lg border border-border-subtle bg-surface-subtle px-3 py-2 text-xs text-text-primary">
                  <Video className="h-3.5 w-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
                  <span className="truncate">
                    {selectedCameraLabel ?? t.videoCall.cameraSelectLabel}
                  </span>
                </div>
                <div className="flex items-center gap-2 rounded-lg border border-border-subtle bg-surface-subtle px-3 py-2 text-xs text-text-primary">
                  <Mic className="h-3.5 w-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
                  <span className="truncate">
                    {selectedMicLabel ?? t.videoCall.microphoneSelectLabel}
                  </span>
                </div>
              </div>
            )
          ) : (
            <div className="rounded-lg border border-border-subtle bg-surface-subtle px-3 py-2.5 text-xs text-text-secondary">
              {t.privacy.mediaNotCheckedYet}
            </div>
          )}
        </section>

        {/* Language & appearance quick controls */}
        <section className="px-4 py-3 border-b border-border-subtle space-y-2.5">
          <h3 className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">
            {t.privacy.appearanceSectionTitle}
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="relative flex items-center">
              <Globe
                className="h-3.5 w-3.5 text-text-secondary pointer-events-none absolute left-3"
                aria-hidden="true"
              />
              <select
                aria-label={t.localeSelector.label}
                value={locale}
                onChange={(e) => setLocale(e.target.value as Locale)}
                className="w-full h-10 rounded-lg border border-border-subtle bg-input pl-8 pr-3 text-xs font-medium text-text-primary focus:border-accent-primary focus:outline-none transition cursor-pointer"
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
              onClick={toggleTheme}
              aria-pressed={isDark}
              aria-label={isDark ? t.theme.switchToLight : t.theme.switchToDark}
              className="h-10 inline-flex items-center justify-center gap-2 rounded-lg border border-border-subtle bg-transparent hover:bg-item-hover px-3 text-xs font-medium text-text-primary transition cursor-pointer"
            >
              {isDark ? (
                <Sun className="h-3.5 w-3.5 text-text-secondary" aria-hidden="true" />
              ) : (
                <Moon className="h-3.5 w-3.5 text-text-secondary" aria-hidden="true" />
              )}
              <span>{isDark ? t.theme.dark : t.theme.light}</span>
            </button>
          </div>
        </section>

        <div className="flex justify-end px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] rounded-lg bg-accent-primary hover:brightness-95 px-4 py-2 text-xs font-medium text-white transition cursor-pointer"
          >
            {t.e2ee.close}
          </button>
        </div>
      </div>
    </div>
  );
}
