import type { CSSProperties } from 'react';
import { ArrowLeft, Eraser } from 'lucide-react';
import type { RoomExpiryReason } from '../../domain/types';
import { useI18n } from '../../i18n';
import { PulseLine } from '../PulseLine';
import { PulsoLogo } from '../PulsoLogo';

interface ExpiredRoomScreenProps {
  reason?: RoomExpiryReason | null;
  onReturnToEntry: () => void;
}

/** Content follows the flatline: it lands as the trace goes flat (~640ms). */
const beat = (delayMs: number, durMs = 520): CSSProperties =>
  ({ '--delay': `${delayMs}ms`, '--dur': `${durMs}ms` }) as CSSProperties;

export function ExpiredRoomScreen({ reason, onReturnToEntry }: ExpiredRoomScreenProps) {
  const { t } = useI18n();

  const bodyText =
    reason === 'hard_ttl'
      ? t.room.expiredReasonHardTtl
      : reason === 'host_left'
        ? t.room.expiredReasonHostLeft
        : reason === 'grace_timeout'
          ? t.room.expiredReasonGraceTimeout
          : t.room.expiredBody;

  return (
    <main className="flex min-h-dvh flex-col bg-page-neutral text-text-primary">
      <header className="mx-auto w-full max-w-6xl px-5 py-5 sm:px-8 sm:py-6">
        <PulsoLogo variant="auto" size="sm" />
      </header>

      <div className="flex flex-1 items-center justify-center px-5 pb-16 sm:px-8">
        <section
          aria-labelledby="expired-room-title"
          className="w-full max-w-[400px] rounded-xl border border-border-subtle bg-app-shell p-6 sm:p-7 text-center"
        >
          <PulseLine
            variant="flatline"
            tone="muted"
            className="mx-auto h-10 w-full max-w-[200px] text-text-secondary/60"
          />

          <h1
            id="expired-room-title"
            className="enter-materialize mt-5 text-xl font-semibold text-text-primary"
            style={beat(520, 600)}
          >
            {t.room.expiredTitle}
          </h1>
          <p className="enter-materialize mt-2.5 text-sm leading-relaxed text-text-secondary" style={beat(600)}>
            {bodyText}
          </p>

          <p
            role="status"
            className="enter-materialize mt-5 flex items-start gap-2.5 border-y border-border-subtle py-3 text-left text-xs leading-relaxed text-text-secondary"
            style={beat(660)}
          >
            <Eraser className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t.inactivity.expiredPurgeNotice}</span>
          </p>

          <button
            type="button"
            onClick={onReturnToEntry}
            className="enter-materialize mt-6 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-accent-primary px-4 py-2.5 text-sm font-medium text-white hover:brightness-95 cursor-pointer"
            style={beat(720)}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>{t.room.expiredAction}</span>
          </button>
        </section>
      </div>
    </main>
  );
}
