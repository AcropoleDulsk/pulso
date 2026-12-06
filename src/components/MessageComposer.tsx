import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { Paperclip, Send, Smile } from 'lucide-react';
import { useDismissable } from '../hooks/useDismissable';
import { useI18n } from '../i18n';

const COMMON_EMOJIS = ['😀', '😂', '👍', '❤️', '🙏', '🔥', '🎉', '👌', '🤔', '😅', '🚀', '🔒'] as const;

interface MessageComposerProps {
  onSendMessage: (text: string) => Promise<void>;
  onTypingChange?: (isTyping: boolean) => void;
  compact?: boolean;
  disabled?: boolean;
  disabledPlaceholder?: string;
}

export function MessageComposer({
  onSendMessage,
  onTypingChange,
  compact = false,
  disabled = false,
  disabledPlaceholder,
}: MessageComposerProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [attachmentNoticeOpen, setAttachmentNoticeOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const controlsContainerRef = useRef<HTMLDivElement | null>(null);

  useDismissable(emojiOpen || attachmentNoticeOpen, controlsContainerRef, () => {
    setEmojiOpen(false);
    setAttachmentNoticeOpen(false);
  });

  useEffect(() => {
    if (!disabled) return;
    setDraft('');
    setEmojiOpen(false);
    setAttachmentNoticeOpen(false);
  }, [disabled]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight > 0 ? `${Math.min(el.scrollHeight, 120)}px` : '';
  }, [draft]);

  const submitCurrentDraft = async () => {
    const trimmed = draft.trim();
    if (disabled || !trimmed || sending) return;

    setSending(true);
    setDraft('');
    setEmojiOpen(false);
    setAttachmentNoticeOpen(false);
    onTypingChange?.(false);
    try {
      await onSendMessage(trimmed);
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    await submitCurrentDraft();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submitCurrentDraft();
    }
  };

  const insertEmoji = (emoji: string) => {
    const textarea = textareaRef.current;
    const start = textarea?.selectionStart ?? draft.length;
    const end = textarea?.selectionEnd ?? draft.length;
    const nextDraft = `${draft.slice(0, start)}${emoji}${draft.slice(end)}`;

    setDraft(nextDraft);
    onTypingChange?.(nextDraft.trim().length > 0);
    setEmojiOpen(false);

    if (textarea) {
      textarea.focus();
      const nextCaret = start + emoji.length;
      requestAnimationFrame(() => {
        textarea.setSelectionRange(nextCaret, nextCaret);
      });
    }
  };

  const iconButtonClass =
    'inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-text-secondary hover:text-text-primary hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer';

  return (
    <form
      onSubmit={handleSubmit}
      className={`min-h-[62px] bg-composer-bar border-t border-border-subtle pulso-print-hide shrink-0 flex items-center pb-[max(0.75rem,env(safe-area-inset-bottom))] transition-colors ${
        compact ? 'px-2.5 pt-2' : 'px-3 sm:px-4 pt-2.5'
      }`}
    >
      <div
        ref={controlsContainerRef}
        className={`relative flex items-end w-full ${
          compact ? 'gap-1' : 'gap-1.5 sm:gap-2'
        }`}
      >
        {attachmentNoticeOpen && (
          <div
            role="dialog"
            aria-label={t.messages.attachmentLabel}
            className="absolute bottom-full left-0 mb-2 rounded-[8px] border border-border-subtle bg-app-shell shadow-bubble p-3 text-xs z-30 w-72"
          >
            <p className="font-semibold text-text-primary">
              {t.messages.attachmentLabel}
            </p>
            <p className="mt-1 text-text-secondary leading-relaxed">
              {t.messages.attachmentEphemeralNotice}
            </p>
          </div>
        )}

        {emojiOpen && (
          <div
            role="dialog"
            aria-label={t.messages.emojiPickerLabel}
            className="absolute bottom-full left-0 mb-2 rounded-[8px] border border-border-subtle bg-app-shell shadow-bubble p-2 z-30 w-60"
          >
            <div className="grid grid-cols-6 gap-1">
              {COMMON_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => insertEmoji(emoji)}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-[6px] text-base hover:bg-black/5 dark:hover:bg-white/10 transition cursor-pointer"
                >
                  {emoji}
                </button>
              ))}
            </div>
          </div>
        )}

        <button
          type="button"
          disabled={disabled}
          aria-label={t.messages.attachmentLabel}
          aria-expanded={attachmentNoticeOpen}
          aria-haspopup="dialog"
          title={t.messages.attachmentLabel}
          onClick={() => {
            if (disabled) return;
            setAttachmentNoticeOpen((prev) => !prev);
            setEmojiOpen(false);
          }}
          className={iconButtonClass}
        >
          <Paperclip className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
        </button>

        <button
          type="button"
          disabled={disabled}
          aria-label={t.messages.emojiPickerLabel}
          aria-expanded={emojiOpen}
          aria-haspopup="dialog"
          title={t.messages.emojiPickerLabel}
          onClick={() => {
            if (disabled) return;
            setEmojiOpen((prev) => !prev);
            setAttachmentNoticeOpen(false);
          }}
          className={iconButtonClass}
        >
          <Smile className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
        </button>

        <div className="flex-1 min-w-0 flex items-center rounded-2xl border border-border-subtle bg-input px-3.5 py-2 focus-within:border-accent-primary transition">
          <textarea
            ref={textareaRef}
            aria-label={t.messages.composerAriaLabel}
            rows={1}
            disabled={disabled}
            placeholder={
              disabled && disabledPlaceholder
                ? disabledPlaceholder
                : t.messages.composerPlaceholder
            }
            value={draft}
            onChange={(e) => {
              if (disabled) return;
              const nextValue = e.target.value;
              setDraft(nextValue);
              onTypingChange?.(nextValue.trim().length > 0);
            }}
            onKeyDown={handleKeyDown}
            className="max-h-[120px] text-[14.2px] leading-[1.35] text-text-primary placeholder:text-text-secondary placeholder:truncate bg-transparent resize-none w-full focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />
        </div>

        <button
          type="submit"
          aria-label={t.messages.sendAriaLabel}
          disabled={disabled || !draft.trim() || sending}
          className="h-10 w-10 shrink-0 rounded-full bg-accent-primary hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed text-white inline-flex items-center justify-center transition cursor-pointer"
        >
          <Send className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </form>
  );
}