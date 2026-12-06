import { useRef } from 'react';
import { CheckCircle2, Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useModalA11y } from '../../hooks/useModalA11y';
import { useI18n } from '../../i18n';
import type { E2eeState } from '../../session/useRoomSession';

interface SasVerificationModalProps {
  open: boolean;
  sasCode: string | null;
  hasLinkSecret: boolean;
  e2eeState: E2eeState;
  localSasConfirmed: boolean;
  peerSasConfirmed: boolean;
  onConfirmSas: () => Promise<void>;
  onRejectSas: () => Promise<void>;
  onClose: () => void;
}

export function SasVerificationModal({
  open,
  sasCode,
  hasLinkSecret,
  e2eeState,
  localSasConfirmed,
  peerSasConfirmed,
  onConfirmSas,
  onRejectSas,
  onClose,
}: SasVerificationModalProps) {
  const { t } = useI18n();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalA11y(open, closeBtnRef, onClose);

  if (!open) return null;

  const isVerified = e2eeState === 'verified';
  const isAwaitingSas = e2eeState === 'awaiting_sas';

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
        aria-labelledby="sas-modal-title"
        className="w-full max-w-md rounded-xl border border-border-subtle bg-app-shell text-text-primary shadow-modal overflow-hidden transition-colors"
      >
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-border-subtle">
          <span
            className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-subtle ${
              isVerified ? 'text-accent-primary' : 'text-amber-600 dark:text-amber-400'
            }`}
          >
            {isVerified ? (
              <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            ) : (
              <ShieldAlert className="h-5 w-5" aria-hidden="true" />
            )}
          </span>
          <div>
            <h2
              id="sas-modal-title"
              className="text-base font-medium text-text-primary"
            >
              {t.e2ee.sasTitle}
            </h2>
            <p
              className={`text-xs font-medium ${
                isVerified
                  ? 'text-accent-primary'
                  : isAwaitingSas
                    ? 'text-amber-700 dark:text-amber-400'
                    : 'text-text-secondary'
              }`}
            >
              {isVerified
                ? t.e2ee.verifiedBadge
                : isAwaitingSas
                  ? t.e2ee.pendingBadge
                  : t.e2ee.waitingBadge}
            </p>
          </div>
        </div>

        <div className="p-4 space-y-3">
          <p className="text-sm leading-relaxed text-text-secondary">
            {t.e2ee.sasDescription}
          </p>

          {sasCode ? (
            <div className="space-y-3">
              <div className="rounded-lg border border-border-subtle bg-surface-subtle p-4 text-center">
                <p className="text-[11px] font-medium uppercase tracking-wider text-text-secondary mb-1.5">
                  {t.e2ee.sasCodeLabel}
                </p>
                <p className="font-mono-tabular text-2xl font-semibold tracking-widest text-text-primary select-all">
                  {sasCode}
                </p>
              </div>

              <div className="flex items-start gap-2 rounded-lg bg-app-shell border border-border-subtle px-3 py-2.5 text-xs text-text-secondary">
                <Lock className="h-4 w-4 text-accent-primary shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {hasLinkSecret ? t.e2ee.sasLinkSecretActive : t.e2ee.sasManualModeHint}
                </span>
              </div>

              {isVerified ? (
                <div className="flex items-start gap-2 rounded-lg bg-emerald-50 dark:bg-[#12261E] border border-emerald-200 dark:border-emerald-800/60 px-3 py-2.5 text-xs text-emerald-800 dark:text-emerald-200">
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-accent-primary" aria-hidden="true" />
                  <span>{t.e2ee.sasBothConfirmed}</span>
                </div>
              ) : (
                <div className="flex items-start gap-2 rounded-lg bg-amber-50 dark:bg-[#2A2215] border border-amber-300 dark:border-amber-700/60 px-3 py-2.5 text-xs text-amber-900 dark:text-amber-200">
                  <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  <span>{t.e2ee.sasMismatchWarning}</span>
                </div>
              )}

              {isAwaitingSas && localSasConfirmed && !peerSasConfirmed && (
                <p
                  role="status"
                  aria-live="polite"
                  className="rounded-lg border border-border-subtle bg-surface-subtle px-3 py-2 text-xs font-medium text-text-primary"
                >
                  {t.e2ee.waitingPeerSasConfirmation}
                </p>
              )}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-border-subtle bg-surface-subtle p-4 text-center text-sm text-text-secondary">
              {t.e2ee.sasWaiting}
            </div>
          )}
        </div>

        {sasCode && isAwaitingSas ? (
          <div className="px-4 py-3 border-t border-border-subtle space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={localSasConfirmed}
                onClick={() => void onConfirmSas()}
                className="min-h-[40px] rounded-lg bg-accent-primary hover:brightness-95 disabled:opacity-55 disabled:cursor-not-allowed px-4 py-2 text-sm font-medium text-white transition cursor-pointer"
              >
                {t.e2ee.sasConfirmButton}
              </button>
              <button
                type="button"
                onClick={() => void onRejectSas()}
                className="min-h-[40px] rounded-lg border border-destructive/40 bg-destructive/10 hover:bg-destructive/15 px-4 py-2 text-sm font-medium text-destructive transition cursor-pointer"
              >
                {t.e2ee.sasRejectButton}
              </button>
            </div>
            <div className="flex justify-end">
              <button
                ref={closeBtnRef}
                type="button"
                onClick={onClose}
                className="min-h-[40px] rounded-lg border border-border-subtle bg-transparent hover:bg-item-hover px-4 py-2 text-xs font-medium text-text-primary transition cursor-pointer"
              >
                {t.e2ee.close}
              </button>
            </div>
          </div>
        ) : (
          <div className="px-4 py-3 border-t border-border-subtle flex justify-end">
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              className="min-h-[40px] rounded-lg bg-accent-primary hover:brightness-95 px-4 py-2 text-sm font-medium text-white transition cursor-pointer"
            >
              {t.e2ee.close}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
