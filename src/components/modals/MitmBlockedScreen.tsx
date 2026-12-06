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
      className="flex min-h-dvh flex-col bg-page-neutral text-text-primary"
    >
      <header className="mx-auto w-full max-w-6xl px-5 py-5 sm:px-8 sm:py-6">
        <PulsoLogo variant="auto" size="sm" />
      </header>

      <div className="flex flex-1 items-center justify-center px-5 pb-16 sm:px-8">
        <section
          role="alert"
          aria-labelledby="mitm-blocked-title"
          className="w-full max-w-[420px] rounded-xl border border-red-300 dark:border-red-800/60 bg-app-shell p-6 sm:p-7 text-center"
        >
          <div className="mx-auto inline-flex h-11 w-11 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
            <ShieldAlert className="h-6 w-6" aria-hidden="true" />
          </div>

          <h1
            id="mitm-blocked-title"
            className="mt-4 text-xl font-semibold text-destructive"
          >
            {t.e2ee.mitmBlockedTitle}
          </h1>

          <p className="mt-2.5 text-sm leading-relaxed text-text-secondary">
            {t.e2ee.mitmBlockedBody}
          </p>

          <button
            type="button"
            onClick={onReturnToEntry}
            className="mt-6 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-destructive hover:brightness-95 px-4 py-2.5 text-sm font-medium text-white cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>{t.e2ee.mitmBlockedAction}</span>
          </button>
        </section>
      </div>
    </main>
  );
}
