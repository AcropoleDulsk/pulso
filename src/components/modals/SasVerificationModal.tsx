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
      className="pulso-print-hide fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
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
        className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#232638] p-6 shadow-2xl transition-colors"
      >
        <div className="flex items-center gap-2.5">
          <span
            className={`inline-flex h-10 w-10 items-center justify-center rounded-xl ${
              isVerified
                ? 'bg-emerald-100 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                : 'bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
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
              className="text-base font-bold text-[#111827] dark:text-slate-50"
            >
              {t.e2ee.sasTitle}
            </h2>
            <p
              className={`text-xs font-medium ${
                isVerified
                  ? 'text-emerald-700 dark:text-emerald-300'
                  : isAwaitingSas
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-slate-600 dark:text-slate-300'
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

        <p className="mt-4 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
          {t.e2ee.sasDescription}
        </p>

        {sasCode ? (
          <div className="mt-5 space-y-3">
            <div className="rounded-2xl border border-indigo-200 dark:border-[#393E5B] bg-indigo-50/70 dark:bg-[#1B1D2C] p-4 text-center">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                {t.e2ee.sasCodeLabel}
              </p>
              <p className="font-mono-tabular text-2xl font-bold tracking-widest text-[#111827] dark:text-slate-50 select-all">
                {sasCode}
              </p>
            </div>

            <div className="flex items-start gap-2 rounded-xl bg-slate-50 dark:bg-[#1B1D2C]/80 border border-slate-200 dark:border-[#2E3248] px-3.5 py-2.5 text-xs text-slate-600 dark:text-slate-300">
              <Lock className="h-4 w-4 text-[#5B3DF5] dark:text-[#818CF8] shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                {hasLinkSecret ? t.e2ee.sasLinkSecretActive : t.e2ee.sasManualModeHint}
              </span>
            </div>

            {isVerified ? (
              <div className="flex items-start gap-2 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-800 dark:text-emerald-200">
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{t.e2ee.sasBothConfirmed}</span>
              </div>
            ) : (
              <div className="flex items-start gap-2 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
                <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{t.e2ee.sasMismatchWarning}</span>
              </div>
            )}

            {isAwaitingSas && localSasConfirmed && !peerSasConfirmed && (
              <p
                role="status"
                aria-live="polite"
                className="rounded-xl border border-indigo-200 dark:border-indigo-500/30 bg-indigo-50/60 dark:bg-indigo-500/10 px-3.5 py-2 text-xs font-medium text-indigo-800 dark:text-indigo-200"
              >
                {t.e2ee.waitingPeerSasConfirmation}
              </p>
            )}
          </div>
        ) : (
          <div className="mt-5 rounded-2xl border border-dashed border-slate-300 dark:border-[#393E5B] bg-slate-50 dark:bg-[#1B1D2C] p-5 text-center text-sm text-slate-600 dark:text-slate-300">
            {t.e2ee.sasWaiting}
          </div>
        )}

        {sasCode && isAwaitingSas ? (
          <div className="mt-6 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={localSasConfirmed}
                onClick={() => void onConfirmSas()}
                className="min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-55 disabled:cursor-not-allowed px-4 py-2.5 text-sm font-semibold text-white transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
              >
                {t.e2ee.sasConfirmButton}
              </button>
              <button
                type="button"
                onClick={() => void onRejectSas()}
                className="min-h-[44px] rounded-xl border border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/15 hover:bg-red-100 dark:hover:bg-red-500/25 px-4 py-2.5 text-sm font-semibold text-red-700 dark:text-red-200 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
              >
                {t.e2ee.sasRejectButton}
              </button>
            </div>
            <div className="flex justify-end">
              <button
                ref={closeBtnRef}
                type="button"
                onClick={onClose}
                className="min-h-[40px] rounded-xl border border-slate-200 dark:border-[#2E3248] bg-white dark:bg-[#1B1D2C] hover:bg-slate-50 dark:hover:bg-[#2B2F45] px-4 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B3DF5]"
              >
                {t.e2ee.close}
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-6 flex justify-end">
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              className="min-h-[44px] sm:min-h-0 rounded-xl bg-[#5B3DF5] hover:bg-[#4E32D9] dark:hover:bg-[#6344F5] px-4 py-2 text-sm font-semibold text-white transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5B3DF5]"
            >
              {t.e2ee.close}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
