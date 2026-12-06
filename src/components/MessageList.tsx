import { useEffect, useRef, useState } from 'react';
import { ArrowDown, Check, CheckCircle2, Clock, Copy, Lock, Share2 } from 'lucide-react';
import type { EphemeralMessage, RoomMode } from '../domain/types';
import { formatRelativeTime, useI18n } from '../i18n';
import { getInitials } from '../utils/formatters';

const SCROLL_BOTTOM_THRESHOLD_PX = 48;

const SENDER_COLOR_VARS = [
  'var(--sender-1)',
  'var(--sender-2)',
  'var(--sender-3)',
  'var(--sender-4)',
  'var(--sender-5)',
] as const;

function getSenderColorVar(senderId: string): string {
  let hash = 0;
  for (let i = 0; i < senderId.length; i += 1) {
    hash = (hash * 31 + senderId.charCodeAt(i)) >>> 0;
  }
  return SENDER_COLOR_VARS[hash % SENDER_COLOR_VARS.length];
}

function isNearBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= SCROLL_BOTTOM_THRESHOLD_PX;
}

interface MessageListProps {
  roomCode: string;
  roomMode?: RoomMode;
  onionAddress?: string | null;
  isHost: boolean;
  localParticipantId: string;
  messages: EphemeralMessage[];
  typingParticipantName?: string | null;
  canCopyInvite?: boolean;
  copiedCompactInvite?: boolean;
  copiedLink: boolean;
  copiedOnion?: boolean;
  onCopyCompactInvite?: () => void;
  onShareLink: () => void;
  onCopyOnion?: () => void;
}

function TypingIndicator({ participantName }: { participantName: string }) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 text-[13px] text-text-secondary pt-2"
    >
      <span
        aria-hidden="true"
        className="inline-flex items-center gap-1 rounded-full bg-bubble-incoming shadow-bubble px-2.5 py-1.5"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-accent-primary animate-bounce [animation-delay:0ms]" />
        <span className="h-1.5 w-1.5 rounded-full bg-accent-primary animate-bounce [animation-delay:150ms]" />
        <span className="h-1.5 w-1.5 rounded-full bg-accent-primary animate-bounce [animation-delay:300ms]" />
      </span>
      <span>{t.messages.typingIndicator(participantName)}</span>
    </div>
  );
}

export function MessageList({
  roomCode,
  roomMode = 'normal',
  onionAddress,
  isHost,
  localParticipantId,
  messages,
  typingParticipantName,
  canCopyInvite = true,
  copiedCompactInvite = false,
  copiedLink,
  copiedOnion = false,
  onCopyCompactInvite,
  onShareLink,
  onCopyOnion,
}: MessageListProps) {
  const isTorMode = roomMode === 'tor';
  const { locale, t } = useI18n();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const isAtBottomRef = useRef(true);
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);

  useEffect(() => {
    if (messages.length === 0) {
      isAtBottomRef.current = true;
      setShowScrollToLatest(false);
      return;
    }

    if (isAtBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages.length, typingParticipantName]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const nearBottom = isNearBottom(el);
    isAtBottomRef.current = nearBottom;
    setShowScrollToLatest(!nearBottom);
  };

  const handleScrollToLatest = () => {
    isAtBottomRef.current = true;
    setShowScrollToLatest(false);
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  if (messages.length === 0) {
    return (
      <div className="flex-1 overflow-y-auto p-4 sm:p-8 flex flex-col items-center justify-center gap-4 bg-chat-canvas transition-colors">
        {isHost ? (
          <section className="w-full max-w-md rounded-[8px] bg-app-shell border border-border-subtle shadow-bubble p-5 text-center transition-colors">
            <div className="inline-flex items-center gap-2 rounded-full bg-accent-primary/10 border border-accent-primary/25 px-3 py-1 text-xs font-semibold text-text-primary">
              <CheckCircle2 className="h-4 w-4 text-accent-primary" aria-hidden="true" />
              <span>{t.room.roomCreatedBadge}</span>
            </div>

            <p className="mt-4 font-mono-tabular text-3xl font-bold tracking-widest text-text-primary">
              {roomCode}
            </p>

            {isTorMode ? (
              <div className="mt-4 rounded-[8px] border border-border-subtle bg-chat-canvas/60 p-3.5 text-left space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-text-primary">
                    <Lock className="h-3.5 w-3.5 text-text-secondary" aria-hidden="true" />
                    <span>{t.torMode.onionInstructionsTitle}</span>
                  </span>
                </div>
                {onionAddress && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-medium text-text-secondary">
                      {t.torMode.onionAddressLabel}
                    </p>
                    <div className="flex items-center justify-between gap-2 rounded-[8px] border border-border-subtle bg-app-shell px-2.5 py-2">
                      <code className="font-mono-tabular text-xs text-text-primary break-all">
                        {onionAddress}
                      </code>
                      {onCopyOnion && (
                        <button
                          type="button"
                          onClick={onCopyOnion}
                          className="shrink-0 inline-flex items-center gap-1 rounded-[8px] border border-border-subtle bg-chat-canvas/60 hover:bg-chat-canvas px-2.5 py-1 text-[11px] font-semibold text-text-primary transition cursor-pointer"
                        >
                          {copiedOnion ? (
                            <>
                              <Check className="h-3 w-3 text-accent-primary" aria-hidden="true" />
                              <span>{t.torMode.onionCopied}</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3 text-text-secondary" aria-hidden="true" />
                              <span>{t.torMode.copyOnion}</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <p className="text-xs leading-relaxed text-text-primary">
                  {t.torMode.hostReadyStatus}
                </p>
                <p className="text-[11px] leading-relaxed text-text-secondary">
                  {t.torMode.onionInstructionsBody}
                </p>
              </div>
            ) : (
              <p className="mt-2.5 text-xs leading-relaxed text-text-secondary">
                {t.room.emptyHostInviteHint}
              </p>
            )}

            {canCopyInvite && (
              <div className="mt-5 grid grid-cols-2 gap-3">
                {onCopyCompactInvite && (
                  <button
                    type="button"
                    onClick={onCopyCompactInvite}
                    className="inline-flex items-center justify-center gap-2 rounded-[8px] border border-border-subtle bg-app-shell hover:bg-chat-canvas/60 px-3.5 py-2.5 text-sm font-medium text-text-primary transition cursor-pointer"
                  >
                    {copiedCompactInvite ? (
                      <>
                        <Check className="h-4 w-4 text-accent-primary" />
                        <span>{t.room.compactInviteCopied}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-4 w-4 text-text-secondary" />
                        <span>{t.room.copyCompactInvite}</span>
                      </>
                    )}
                  </button>
                )}

                <button
                  type="button"
                  onClick={onShareLink}
                  className={`inline-flex items-center justify-center gap-2 rounded-[8px] border border-border-subtle bg-app-shell hover:bg-chat-canvas/60 px-3.5 py-2.5 text-sm font-medium text-text-primary transition cursor-pointer ${
                    onCopyCompactInvite ? '' : 'col-span-2'
                  }`}
                >
                  {copiedLink ? (
                    <>
                      <Check className="h-4 w-4 text-accent-primary" />
                      <span>{t.room.linkCopied}</span>
                    </>
                  ) : (
                    <>
                      <Share2 className="h-4 w-4 text-accent-primary" />
                      <span>{t.room.share}</span>
                    </>
                  )}
                </button>
              </div>
            )}

            <div className="mt-4 inline-flex items-center gap-1.5 text-xs text-text-secondary">
              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t.room.roomExpiresIn1h}</span>
            </div>
          </section>
        ) : (
          <div className="text-center max-w-md space-y-2.5">
            <p className="text-sm font-semibold text-text-primary">
              {t.room.connectedToRoom(roomCode)}
            </p>
            {isTorMode && (
              <div className="rounded-[8px] border border-border-subtle bg-app-shell shadow-bubble px-4 py-3 text-xs text-text-primary space-y-1.5">
                <p className="font-medium">{t.torMode.guestReadyStatus}</p>
                {onionAddress && (
                  <p className="font-mono-tabular text-[11px] text-text-secondary break-all">
                    {onionAddress}
                  </p>
                )}
              </div>
            )}
            <p className="text-xs text-text-secondary">
              {t.room.emptyGuestHint}
            </p>
          </div>
        )}
        {typingParticipantName && (
          <TypingIndicator participantName={typingParticipantName} />
        )}
      </div>
    );
  }

  const now = Date.now();

  return (
    <div className="relative flex-1 flex flex-col min-h-0">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onContextMenu={(event) => event.preventDefault()}
        role="log"
        aria-label={t.messages.listAriaLabel}
        className="flex-1 overflow-y-auto bg-chat-canvas px-3 sm:px-6 py-3 transition-colors select-none"
      >
        {messages.map((message, index) => {
          const isClusterStart = index === 0 || messages[index - 1].senderId !== message.senderId;
          const isOwn = message.senderId === localParticipantId;

          return (
            <article
              key={message.id}
              data-message-direction={isOwn ? 'outgoing' : 'incoming'}
              data-cluster-start={isClusterStart ? 'true' : 'false'}
              className={`flex items-start gap-2 animate-message-in ${
                isOwn ? 'justify-end' : 'justify-start'
              } ${index === 0 ? 'mt-0' : isClusterStart ? 'mt-[12px]' : 'mt-[2px]'}`}
            >
              {!isOwn &&
                (isClusterStart ? (
                  <div
                    className="h-7 w-7 shrink-0 rounded-full flex items-center justify-center text-[11px] font-semibold text-white select-none mt-0.5"
                    style={{ backgroundColor: getSenderColorVar(message.senderId) }}
                    aria-hidden="true"
                  >
                    {getInitials(message.senderName)}
                  </div>
                ) : (
                  <div className="w-7 shrink-0" aria-hidden="true" />
                ))}
              <div
                onContextMenu={(event) => event.preventDefault()}
                className={`max-w-[82%] md:max-w-[65%] pt-[6px] pr-[8px] pb-[8px] pl-[9px] rounded-[8px] ${
                  isClusterStart ? (isOwn ? 'rounded-tr-none' : 'rounded-tl-none') : ''
                } ${isOwn ? 'bg-bubble-outgoing' : 'bg-bubble-incoming'} text-text-primary shadow-bubble select-none`}
              >
                {!isOwn && isClusterStart && (
                  <div
                    className="text-[12.8px] font-semibold leading-[1.3] mb-0.5 truncate"
                    style={{ color: getSenderColorVar(message.senderId) }}
                  >
                    {message.senderName}
                  </div>
                )}
                <div
                  onContextMenu={(event) => event.preventDefault()}
                  className="select-none flow-root text-[14.2px] font-normal leading-[1.35] text-text-primary whitespace-pre-wrap break-words"
                >
                  <span onContextMenu={(event) => event.preventDefault()} className="select-none">
                    {message.text}
                  </span>
                  <time
                    dateTime={new Date(message.createdAt).toISOString()}
                    className="float-right ml-2 mt-[4px] text-[11px] font-normal leading-none text-text-meta whitespace-nowrap select-none"
                  >
                    {formatRelativeTime(message.createdAt, now, locale)}
                  </time>
                </div>
              </div>
            </article>
          );
        })}
        {typingParticipantName && (
          <TypingIndicator participantName={typingParticipantName} />
        )}
        <div ref={bottomRef} />
      </div>

      {showScrollToLatest && (
        <button
          type="button"
          onClick={handleScrollToLatest}
          aria-label={t.messages.scrollToLatest}
          className="absolute bottom-4 right-4 z-20 inline-flex h-10 w-10 items-center justify-center rounded-full bg-app-shell border border-border-subtle text-text-secondary hover:text-text-primary shadow-bubble transition cursor-pointer"
        >
          <ArrowDown className="h-5 w-5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
