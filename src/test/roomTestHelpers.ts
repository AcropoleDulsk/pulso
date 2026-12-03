import { waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { expect, vi } from 'vitest';

export const ROOM_CODE_REGEX =
  /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
export const SAS_FORMAT_REGEX = /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/;
export const VALID_TEST_SECRET_B64U = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

type BoundQueries = ReturnType<typeof within>;

/**
 * Clicks the Host welcome card's share button and returns the copied invite URL (`?room=...#k=...`).
 */
export async function copyHostInviteUrl(user: UserEvent, host: BoundQueries): Promise<string> {
  let captured = '';
  const spy = vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(async (text) => {
    captured = text;
  });
  try {
    const shareButton = host.getByRole('button', {
      name: /^(compartilhar|share|compartir|分享)$/i,
    });
    await user.click(shareButton);
    await waitFor(() => {
      expect(captured).toContain('#k=');
    });
    return captured;
  } finally {
    spy.mockRestore();
  }
}

/**
 * Waits for both Host and Guest auto-opened SAS modals, verifies identical SAS codes,
 * clicks both confirmation buttons, and waits for both modals to close (`verified` state).
 */
export async function confirmMutualSas(
  user: UserEvent,
  host: BoundQueries,
  guest: BoundQueries,
): Promise<string> {
  const hostDialog = await host.findByRole('dialog', {
    name: /verificação mútua|mutual verification|verificación mutua|双向安全验证/i,
  });
  const guestDialog = await guest.findByRole('dialog', {
    name: /verificação mútua|mutual verification|verificación mutua|双向安全验证/i,
  });

  const hostSasEl = await within(hostDialog).findByText(SAS_FORMAT_REGEX);
  const guestSasEl = await within(guestDialog).findByText(SAS_FORMAT_REGEX);
  const hostSas = hostSasEl.textContent!.trim();
  const guestSas = guestSasEl.textContent!.trim();
  expect(hostSas).toBe(guestSas);

  const confirmRegex = /códigos são iguais|codes match|los códigos coinciden|验证码一致/i;
  await user.click(within(hostDialog).getByRole('button', { name: confirmRegex }));
  await user.click(within(guestDialog).getByRole('button', { name: confirmRegex }));

  await waitFor(() => {
    expect(host.queryByRole('dialog')).not.toBeInTheDocument();
    expect(guest.queryByRole('dialog')).not.toBeInTheDocument();
  });

  return hostSas;
}
