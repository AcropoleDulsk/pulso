import { ArrowLeft, ShieldAlert } from 'lucide-react';
import { useI18n } from '../../i18n';
import { PulsoLogo } from '../PulsoLogo';

interface MitmBlockedScreenProps {
  onReturnToEntry: () => void;
}

export function MitmBlockedScreen({ onReturnToEntry }: MitmBlockedScreenProps) {
  const { t } = useI18n();

  return (
    <main
      data-mitm-blocked="true"
      className="relative isolate flex min-h-dvh flex-col overflow-hidden bg-canvas text-ink"
    >
      <div className="pulso-atmosphere -z-10" data-tone="quiet" aria-hidden="true" />

      <header className="mx-auto w-full max-w-6xl px-5 py-5 sm:px-8 sm:py-7">
        <PulsoLogo variant="auto" size="sm" />
      </header>

      <div className="flex flex-1 items-center justify-center px-5 pb-16 sm:px-8">
        <section
          role="alert"
          aria-labelledby="mitm-blocked-title"
          className="w-full max-w-lg rounded-3xl border border-red-300 dark:border-red-500/40 bg-red-50/90 dark:bg-red-950/40 p-6 sm:p-8 text-center shadow-xl"
        >
          <div className="mx-auto inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-red-100 dark:bg-red-500/20 text-red-600 dark:text-red-300">
            <ShieldAlert className="h-7 w-7" aria-hidden="true" />
          </div>

          <h1
            id="mitm-blocked-title"
            className="type-title mt-5 text-red-950 dark:text-red-100"
          >
            {t.e2ee.mitmBlockedTitle}
          </h1>

          <p className="mt-3 text-sm leading-relaxed text-red-900/90 dark:text-red-200/90">
            {t.e2ee.mitmBlockedBody}
          </p>

          <button
            type="button"
            onClick={onReturnToEntry}
            className="mt-7 inline-flex min-h-[48px] items-center justify-center gap-2 rounded-full bg-red-600 hover:bg-red-700 px-6 py-3 text-sm font-semibold text-white shadow-sm transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>{t.e2ee.mitmBlockedAction}</span>
          </button>
        </section>
      </div>
    </main>
  );
}
