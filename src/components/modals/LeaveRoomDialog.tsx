import { useRef } from 'react';
import { LogOut } from 'lucide-react';
import { useModalA11y } from '../../hooks/useModalA11y';
import { useI18n } from '../../i18n';

interface LeaveRoomDialogProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function LeaveRoomDialog({ open, onCancel, onConfirm }: LeaveRoomDialogProps) {
  const { t } = useI18n();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalA11y(open, cancelBtnRef, onCancel);

  if (!open) return null;

  return (
    <div
      className="pulso-print-hide fixed inset-0 z-50 flex items-center justify-center bg-overlay-backdrop p-4"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="leave-room-title"
        aria-describedby="leave-room-description"
        className="w-full max-w-sm rounded-xl bg-app-shell text-text-primary border border-border-subtle shadow-modal p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive"
          >
            <LogOut className="h-5 w-5" />
          </span>
          <div>
            <h2
              id="leave-room-title"
              className="text-base font-medium text-text-primary"
            >
              {t.room.confirmLeaveTitle}
            </h2>
            <p
              id="leave-room-description"
              className="mt-1 text-xs leading-relaxed text-text-secondary"
            >
              {t.room.confirmLeaveBody}
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            ref={cancelBtnRef}
            type="button"
            onClick={onCancel}
            className="min-h-[40px] rounded-lg border border-border-subtle bg-transparent hover:bg-item-hover px-3.5 py-2 text-xs font-medium text-text-primary transition cursor-pointer"
          >
            {t.room.confirmLeaveCancel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="min-h-[40px] rounded-lg bg-destructive hover:brightness-95 px-3.5 py-2 text-xs font-medium text-white transition cursor-pointer"
          >
            {t.room.confirmLeaveConfirm}
          </button>
        </div>
      </div>
    </div>
  );
}