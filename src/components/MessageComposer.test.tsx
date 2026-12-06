import { render, screen, waitFor, within } from '../test/render';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { MessageComposer } from './MessageComposer';

function renderComposer(
  props: Partial<React.ComponentProps<typeof MessageComposer>> = {},
) {
  const onSendMessage = props.onSendMessage ?? vi.fn(async () => {});
  const onTypingChange = props.onTypingChange ?? vi.fn();

  const view = render(
    <I18nProvider initialLocale="pt-br">
      <MessageComposer
        onSendMessage={onSendMessage}
        onTypingChange={onTypingChange}
        {...props}
      />
    </I18nProvider>,
  );

  return {
    ...view,
    onSendMessage,
    onTypingChange,
  };
}

describe('MessageComposer (Ticket 04 anti-slop)', () => {
  it('renders 62px composer bar with safe-area padding, compact support, semantic tokens, and left-to-right control DOM order', () => {
    const { container, rerender } = renderComposer();

    const form = container.querySelector('form');
    expect(form).not.toBeNull();
    expect(form?.className).toContain('min-h-[62px]');
    expect(form?.className).toContain('bg-composer-bar');
    expect(form?.className).toContain('border-t');
    expect(form?.className).toContain('border-border-subtle');
    expect(form?.className).toContain('pb-[max(0.75rem,env(safe-area-inset-bottom))]');
    expect(form?.className).toContain('px-3 sm:px-4 pt-2.5');

    const attachBtn = screen.getByRole('button', {
      name: /anexos indisponíveis no modo efêmero/i,
    });
    const emojiBtn = screen.getByRole('button', { name: /inserir emoji/i });
    const textarea = screen.getByLabelText(/^mensagem efêmera$/i);
    const sendBtn = screen.getByRole('button', { name: /enviar mensagem efêmera/i });

    // Left: attachment -> emoji -> Center: textarea -> Right: send
    expect(
      attachBtn.compareDocumentPosition(emojiBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      emojiBtn.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      textarea.compareDocumentPosition(sendBtn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(attachBtn.className).toContain('rounded-full');
    expect(attachBtn.className).toContain('text-text-secondary');
    expect(emojiBtn.className).toContain('rounded-full');
    expect(emojiBtn.className).toContain('text-text-secondary');

    expect(textarea.className).toContain('max-h-[120px]');
    expect(textarea.className).toContain('text-[14.2px]');
    expect(textarea.className).toContain('leading-[1.35]');
    expect(textarea.parentElement?.className).toContain('bg-input');
    expect(textarea.parentElement?.className).toContain('border-border-subtle');

    expect(sendBtn.className).toContain('rounded-full');
    expect(sendBtn.className).toContain('bg-accent-primary');

    // No legacy indigo/purple/slate-dark hardcoded classes
    const html = container.innerHTML;
    expect(html).not.toContain('#5B3DF5');
    expect(html).not.toContain('#6344F5');
    expect(html).not.toContain('#232638');
    expect(html).not.toContain('#2E3248');

    // Compact mode adjusts padding
    rerender(
      <I18nProvider initialLocale="pt-br">
        <MessageComposer onSendMessage={vi.fn(async () => {})} compact />
      </I18nProvider>,
    );
    expect(form?.className).toContain('px-2.5 pt-2');
    expect(form?.className).toContain('pb-[max(0.75rem,env(safe-area-inset-bottom))]');
  });

  it('renders solid shadow-bubble popovers without shadow-xl and dismisses on outside click or Escape', async () => {
    const user = userEvent.setup();
    renderComposer();

    // Attachment notice dialog
    const attachBtn = screen.getByRole('button', {
      name: /anexos indisponíveis no modo efêmero/i,
    });
    await user.click(attachBtn);

    const attachDialog = screen.getByRole('dialog', {
      name: /anexos indisponíveis no modo efêmero/i,
    });
    expect(attachDialog.className).toContain('bottom-full');
    expect(attachDialog.className).toContain('left-0');
    expect(attachDialog.className).toContain('rounded-[8px]');
    expect(attachDialog.className).toContain('border-border-subtle');
    expect(attachDialog.className).toContain('bg-app-shell');
    expect(attachDialog.className).toContain('shadow-bubble');
    expect(attachDialog.className).not.toContain('shadow-xl');
    expect(attachDialog.className).not.toContain('rounded-2xl');
    expect(
      within(attachDialog).getByText(/arquivos não são armazenados para manter o zero-rastro/i),
    ).toBeInTheDocument();

    // Outside click dismisses attachment dialog
    await user.click(document.body);
    expect(
      screen.queryByRole('dialog', { name: /anexos indisponíveis no modo efêmero/i }),
    ).not.toBeInTheDocument();

    // Emoji picker dialog
    const emojiBtn = screen.getByRole('button', { name: /inserir emoji/i });
    await user.click(emojiBtn);

    const emojiDialog = screen.getByRole('dialog', { name: /inserir emoji/i });
    expect(emojiDialog.className).toContain('bottom-full');
    expect(emojiDialog.className).toContain('left-0');
    expect(emojiDialog.className).toContain('rounded-[8px]');
    expect(emojiDialog.className).toContain('border-border-subtle');
    expect(emojiDialog.className).toContain('bg-app-shell');
    expect(emojiDialog.className).toContain('shadow-bubble');
    expect(emojiDialog.className).not.toContain('shadow-xl');
    expect(emojiDialog.className).not.toContain('rounded-2xl');

    // Escape dismisses emoji picker
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /inserir emoji/i })).not.toBeInTheDocument();
  });

  it('inserts selected emoji at the current caret position and updates typing state', async () => {
    const user = userEvent.setup();
    const onTypingChange = vi.fn();
    renderComposer({ onTypingChange });

    const textarea = screen.getByLabelText(/^mensagem efêmera$/i) as HTMLTextAreaElement;
    await user.type(textarea, 'olá mundo');
    textarea.setSelectionRange(4, 4);

    await user.click(screen.getByRole('button', { name: /inserir emoji/i }));
    const emojiDialog = screen.getByRole('dialog', { name: /inserir emoji/i });
    await user.click(within(emojiDialog).getByRole('button', { name: '😀' }));

    expect(textarea.value).toBe('olá 😀mundo');
    expect(onTypingChange).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole('dialog', { name: /inserir emoji/i })).not.toBeInTheDocument();
  });

  it('submits on Enter, inserts newline on Shift+Enter, and locks controls when disabled', async () => {
    const user = userEvent.setup();
    const onSendMessage = vi.fn(async () => {});
    const onTypingChange = vi.fn();

    const { rerender } = renderComposer({ onSendMessage, onTypingChange });
    const textarea = screen.getByLabelText(/^mensagem efêmera$/i) as HTMLTextAreaElement;

    await user.type(textarea, 'Linha 1{Shift>}{Enter}{/Shift}Linha 2');
    expect(textarea.value).toBe('Linha 1\nLinha 2');
    expect(onSendMessage).not.toHaveBeenCalled();

    await user.type(textarea, '{enter}');
    await waitFor(() => {
      expect(onSendMessage).toHaveBeenCalledWith('Linha 1\nLinha 2');
    });
    expect(textarea.value).toBe('');
    expect(onTypingChange).toHaveBeenLastCalledWith(false);

    // Type draft & open emoji picker, then disable composer -> clears draft & disables controls
    await user.type(textarea, 'rascunho');
    await user.click(screen.getByRole('button', { name: /inserir emoji/i }));
    expect(screen.getByRole('dialog', { name: /inserir emoji/i })).toBeInTheDocument();

    rerender(
      <I18nProvider initialLocale="pt-br">
        <MessageComposer
          onSendMessage={onSendMessage}
          onTypingChange={onTypingChange}
          disabled
          disabledPlaceholder="Confirme o Código SAS"
        />
      </I18nProvider>,
    );

    expect(textarea).toBeDisabled();
    expect(textarea.value).toBe('');
    expect(textarea.placeholder).toBe('Confirme o Código SAS');
    expect(
      screen.getByRole('button', { name: /anexos indisponíveis no modo efêmero/i }),
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: /inserir emoji/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /enviar mensagem efêmera/i })).toBeDisabled();
    expect(screen.queryByRole('dialog', { name: /inserir emoji/i })).not.toBeInTheDocument();
  });

  it('auto-expands textarea inline height up to 120px as scrollHeight grows and caps at 120px', async () => {
    const user = userEvent.setup();
    renderComposer();

    const textarea = screen.getByLabelText(/^mensagem efêmera$/i) as HTMLTextAreaElement;
    let mockScrollHeight = 0;
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => mockScrollHeight,
    });

    mockScrollHeight = 64;
    await user.type(textarea, 'Linha 1');
    expect(textarea.style.height).toBe('64px');

    mockScrollHeight = 180;
    await user.type(textarea, '{Shift>}{Enter}{/Shift}Linha 2');
    expect(textarea.style.height).toBe('120px');

    mockScrollHeight = 36;
    await user.clear(textarea);
    expect(textarea.style.height).toBe('36px');
  });
});
