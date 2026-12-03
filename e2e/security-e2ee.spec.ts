import { expect, test, type Page } from '@playwright/test';
import {
  assertServerLogsZeroTrace,
  assertZeroTrace,
  attachWsFrameAuditor,
  confirmMutualSas,
  createIsolatedContext,
  createRoomAndGetInviteUrl,
  joinRoomViaInviteUrl,
  spawnProductionServer,
} from './helpers/pulsoHarness';

interface PulsoE2eWindow extends Window {
  __pulsoPcs?: RTCPeerConnection[];
  __pulsoInitialVideoTransform?: unknown;
  __pulsoPcCount?: number;
  __pulsoWrongKeySwapped?: boolean;
}

async function installPeerConnectionSpy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as PulsoE2eWindow;
    const pcs: RTCPeerConnection[] = [];
    win.__pulsoPcs = pcs;
    const NativePc = window.RTCPeerConnection;
    const WrappedPc = function (this: unknown, config?: RTCConfiguration) {
      const pc = new NativePc(config);
      pcs.push(pc);
      return pc;
    } as unknown as typeof RTCPeerConnection;
    WrappedPc.prototype = NativePc.prototype;
    Object.setPrototypeOf(WrappedPc, NativePc);
    window.RTCPeerConnection = WrappedPc;
  });
}

async function startVideoCall(page: Page): Promise<void> {
  await page.locator('header').getByRole('button', { name: 'Iniciar chamada de vídeo' }).click();
  const preview = page.getByRole('dialog', {
    name: 'Pré-visualização antes da chamada',
  });
  await expect(preview).toBeVisible();
  await expect(preview.getByText(/RTCRtpScriptTransform|AES-256-GCM/)).toBeVisible();
  await preview.getByRole('button', { name: 'Entrar com vídeo' }).click();
}

async function assertInitialVideoTransformPreserved(page: Page): Promise<void> {
  const preserved = await page.evaluate(() => {
    const win = window as PulsoE2eWindow;
    const pcs = win.__pulsoPcs ?? [];
    const pc = pcs[pcs.length - 1];
    const videoSender = pc?.getSenders().find((s) => s.track?.kind === 'video') as
      | (RTCRtpSender & { transform?: unknown })
      | undefined;
    return Boolean(videoSender?.transform) && videoSender?.transform === win.__pulsoInitialVideoTransform;
  });
  expect(preserved).toBe(true);
}

async function installHostSyntheticMediaDevices(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const createAnimatedStream = (label: string, color: string): MediaStream => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext('2d');
      let tick = 0;
      const draw = () => {
        if (!ctx) return;
        tick += 1;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect((tick * 11) % 280, 90, 36, 36);
        ctx.font = '14px monospace';
        ctx.fillText(`${label} #${tick}`, 16, 32);
      };
      draw();
      window.setInterval(draw, 50);
      return canvas.captureStream(15);
    };

    const devicesApi = navigator.mediaDevices;
    const origEnumerate = devicesApi.enumerateDevices.bind(devicesApi);
    const origGetUserMedia = devicesApi.getUserMedia.bind(devicesApi);

    devicesApi.enumerateDevices = async () => {
      const base = await origEnumerate();
      const hasSyntheticCam = base.some((d) => d.deviceId === 'pulso-fake-cam-2');
      if (hasSyntheticCam) return base;
      return [
        ...base,
        {
          deviceId: 'pulso-fake-cam-2',
          groupId: 'pulso-synthetic',
          kind: 'videoinput',
          label: 'Synthetic Secondary Camera',
          toJSON() {
            return this;
          },
        } as MediaDeviceInfo,
      ];
    };

    devicesApi.getUserMedia = async (constraints?: MediaStreamConstraints) => {
      const videoConstraint = constraints?.video;
      const exactCam =
        typeof videoConstraint === 'object' && videoConstraint !== null
          ? (videoConstraint as { deviceId?: { exact?: string } }).deviceId?.exact
          : undefined;
      if (exactCam === 'pulso-fake-cam-2') {
        const audioStream = await origGetUserMedia({
          audio: constraints?.audio ?? true,
          video: false,
        });
        const videoStream = createAnimatedStream('CAM-2', '#1d4ed8');
        return new MediaStream([
          ...videoStream.getVideoTracks(),
          ...audioStream.getAudioTracks(),
        ]);
      }
      return origGetUserMedia(constraints);
    };

    devicesApi.getDisplayMedia = async () => {
      return createAnimatedStream('SCREEN', '#0f766e');
    };
  });
}

async function readInboundVideoStats(page: Page): Promise<{
  connectionState: string;
  framesDecoded: number;
  packetsReceived: number;
  bytesReceived: number;
}> {
  return page.evaluate(async () => {
    const pcs = (window as unknown as { __pulsoPcs?: RTCPeerConnection[] }).__pulsoPcs ?? [];
    const pc = pcs[pcs.length - 1];
    if (!pc) {
      return { connectionState: 'none', framesDecoded: 0, packetsReceived: 0, bytesReceived: 0 };
    }
    const stats = await pc.getStats();
    let framesDecoded = 0;
    let packetsReceived = 0;
    let bytesReceived = 0;
    for (const report of stats.values()) {
      if (report.type === 'inbound-rtp' && (report as { kind?: string }).kind === 'video') {
        const videoStat = report as {
          framesDecoded?: number;
          packetsReceived?: number;
          bytesReceived?: number;
        };
        framesDecoded = Math.max(framesDecoded, videoStat.framesDecoded ?? 0);
        packetsReceived = Math.max(packetsReceived, videoStat.packetsReceived ?? 0);
        bytesReceived = Math.max(bytesReceived, videoStat.bytesReceived ?? 0);
      }
    }
    return {
      connectionState: pc.connectionState,
      framesDecoded,
      packetsReceived,
      bytesReceived,
    };
  });
}

test.describe('PULSO E2EE Security & Media E2EE Playwright Suite', () => {
  test('SEC-003: enforces mandatory #k= invite, rejects bare Room Code, and strips URL immediately', async ({
    browser,
  }) => {
    const server = await spawnProductionServer();
    const hostContext = await createIsolatedContext(browser);
    const intruderContext = await createIsolatedContext(browser);
    const guestContext = await createIsolatedContext(browser);
    let roomCode = '';

    try {
      const hostPage = await hostContext.newPage();
      const created = await createRoomAndGetInviteUrl(hostPage, server.baseUrl, {
        displayName: 'Alice',
      });
      roomCode = created.roomCode;

      const hostUrl = new URL(hostPage.url());
      expect(hostUrl.searchParams.has('room')).toBe(false);
      expect(hostUrl.hash).not.toContain('k=');

      // Bare Room Code without #k= fails explicitly with invalid_invite
      const intruderPage = await intruderContext.newPage();
      await intruderPage.goto(server.baseUrl);
      await intruderPage.getByLabel('Link ou convite da Sala').fill(roomCode);
      await intruderPage.getByRole('button', { name: 'Entrar na sala' }).click();
      await expect(intruderPage.getByRole('alert')).toContainText(
        'Convite inválido ou incompleto. Cole o link completo ou o convite com segredo.',
      );

      // Full invite link succeeds and immediately clears ?room= & #k= from browser URL
      const guestPage = await joinRoomViaInviteUrl(guestContext, created.inviteUrl);
      await expect(hostPage.locator('header').getByText('2 pessoas online')).toBeVisible();

      await assertZeroTrace(hostPage);
      await assertZeroTrace(intruderPage);
      await assertZeroTrace(guestPage);
    } finally {
      await hostContext.close();
      await intruderContext.close();
      await guestContext.close();
      await server.stop();
    }

    assertServerLogsZeroTrace(server.getOutput(), {
      secrets: [roomCode, 'Alice'],
    });
  });

  test('SEC-015 & SEC-016: enforces SAS Hard Gate (closing modal stays blocked) and destroys session on mitm_blocked divergence', async ({
    browser,
  }) => {
    const server = await spawnProductionServer();
    const hostContext = await createIsolatedContext(browser);
    const guestContext = await createIsolatedContext(browser);
    let roomCode = '';

    try {
      const hostPage = await hostContext.newPage();
      const created = await createRoomAndGetInviteUrl(hostPage, server.baseUrl, {
        displayName: 'Alice',
      });
      roomCode = created.roomCode;

      const guestPage = await joinRoomViaInviteUrl(guestContext, created.inviteUrl);

      const hostDialog = hostPage.getByRole('dialog', { name: 'Verificação mútua (SAS)' });
      await expect(hostDialog).toBeVisible();

      // Closing SAS modal via button MUST NOT unlock composer or Video Call
      await hostDialog.getByRole('button', { name: 'Fechar' }).click();
      await expect(hostDialog).toHaveCount(0);

      await expect(hostPage.locator('[data-e2ee-state="awaiting_sas"]')).toBeVisible();
      await expect(hostPage.getByLabel('Mensagem efêmera', { exact: true })).toBeDisabled();
      await expect(
        hostPage.locator('header').getByRole('button', { name: 'Iniciar chamada de vídeo' }),
      ).toBeDisabled();
      await expect(hostPage.getByRole('button', { name: 'Confirmar Código SAS' })).toBeVisible();

      // Reopen and press Escape: Escape MUST also keep the session blocked
      await hostPage.getByRole('button', { name: 'Confirmar Código SAS' }).click();
      await expect(hostDialog).toBeVisible();
      await hostPage.keyboard.press('Escape');
      await expect(hostDialog).toHaveCount(0);
      await expect(hostPage.locator('[data-e2ee-state="awaiting_sas"]')).toBeVisible();
      await expect(hostPage.getByLabel('Mensagem efêmera', { exact: true })).toBeDisabled();

      // Reopen SAS modal and reject due to divergent codes -> both enter mitm_blocked
      await hostPage.getByRole('button', { name: 'Confirmar Código SAS' }).click();
      await expect(hostDialog).toBeVisible();
      await hostDialog.getByRole('button', { name: 'Códigos diferentes (Possível ataque)' }).click();

      await expect(hostPage.locator('main[data-mitm-blocked="true"]')).toBeVisible();
      await expect(
        hostPage.getByRole('heading', { name: 'Possível ataque intermediário detectado' }),
      ).toBeVisible();
      await expect(guestPage.locator('main[data-mitm-blocked="true"]')).toBeVisible();
      await expect(
        guestPage.getByRole('heading', { name: 'Possível ataque intermediário detectado' }),
      ).toBeVisible();

      await assertZeroTrace(hostPage);
      await assertZeroTrace(guestPage);
    } finally {
      await hostContext.close();
      await guestContext.close();
      await server.stop();
    }

    assertServerLogsZeroTrace(server.getOutput(), {
      secrets: [roomCode, 'Alice'],
    });
  });

  test('SEC-017..SEC-025: real two-browser Video Call E2EE (RTCRtpScriptTransform), encrypted call_signal audit, framesDecoded > 0, and replaceTrack continuity', async ({
    browser,
  }) => {
    const server = await spawnProductionServer();
    const hostContext = await createIsolatedContext(browser);
    const guestContext = await createIsolatedContext(browser);
    let roomCode = '';

    try {
      const hostPage = await hostContext.newPage();
      const guestPage = await guestContext.newPage();

      await installPeerConnectionSpy(hostPage);
      await installHostSyntheticMediaDevices(hostPage);
      await installPeerConnectionSpy(guestPage);

      const hostWsAudit = attachWsFrameAuditor(hostPage);
      const guestWsAudit = attachWsFrameAuditor(guestPage);

      const created = await createRoomAndGetInviteUrl(hostPage, server.baseUrl, {
        displayName: 'Alice',
      });
      roomCode = created.roomCode;

      await guestPage.goto(created.inviteUrl);
      await expect(guestPage.locator('header').getByText('2 pessoas online')).toBeVisible();

      await confirmMutualSas(hostPage, guestPage);

      // Start Video Call on Host & Guest
      await startVideoCall(hostPage);
      await startVideoCall(guestPage);

      const hostStage = hostPage.locator('section[data-call-layout]');
      const guestStage = guestPage.locator('section[data-call-layout]');

      await expect(guestStage.locator('video[aria-label="Alice"]')).toBeVisible({
        timeout: 15_000,
      });
      await expect(hostStage.locator('[data-media-e2ee-state="verified"]')).toBeVisible({
        timeout: 15_000,
      });
      await expect(guestStage.locator('[data-media-e2ee-state="verified"]')).toBeVisible({
        timeout: 15_000,
      });

      // Verify call_signal WS frames contain ZERO plaintext SDP/ICE/fingerprint
      const callSignalFrames = [
        ...hostWsAudit.sentFrames,
        ...hostWsAudit.receivedFrames,
        ...guestWsAudit.sentFrames,
        ...guestWsAudit.receivedFrames,
      ].filter((raw) => {
        try {
          return (JSON.parse(raw) as { type?: string }).type === 'call_signal';
        } catch {
          return false;
        }
      });
      expect(callSignalFrames.length).toBeGreaterThan(0);
      for (const raw of callSignalFrames) {
        expect(raw).not.toContain('v=0');
        expect(raw).not.toContain('a=fingerprint');
        expect(raw).not.toContain('a=ice-ufrag');
        expect(raw).not.toContain('candidate:');
      }

      // Verify real RTCRtpScriptTransform attachment & increasing framesDecoded on Guest
      const hostHasTransforms = await hostPage.evaluate(() => {
        const pcs = (window as unknown as { __pulsoPcs?: RTCPeerConnection[] }).__pulsoPcs ?? [];
        const pc = pcs[pcs.length - 1];
        if (!pc) return false;
        const senders = pc.getSenders();
        const videoSender = senders.find((s) => s.track?.kind === 'video') as
          | (RTCRtpSender & { transform?: unknown })
          | undefined;
        (window as unknown as { __pulsoInitialVideoTransform?: unknown }).__pulsoInitialVideoTransform =
          videoSender?.transform ?? null;
        return (
          senders.length >= 2 &&
          senders.every((s) => Boolean((s as RTCRtpSender & { transform?: unknown }).transform)) &&
          pc.getReceivers().every((r) => Boolean((r as RTCRtpReceiver & { transform?: unknown }).transform))
        );
      });
      expect(hostHasTransforms).toBe(true);

      await expect
        .poll(async () => (await readInboundVideoStats(guestPage)).framesDecoded, {
          timeout: 15_000,
        })
        .toBeGreaterThan(5);

      // SEC-025: Screen share via replaceTrack preserves sender.transform and continues decoding frames
      const framesBeforeShare = (await readInboundVideoStats(guestPage)).framesDecoded;
      await hostStage.getByRole('button', { name: 'Compartilhar tela' }).click();
      await expect(hostStage.getByText('Compartilhando tela')).toBeVisible();

      await expect
        .poll(async () => (await readInboundVideoStats(guestPage)).framesDecoded, {
          timeout: 10_000,
        })
        .toBeGreaterThan(framesBeforeShare + 5);

      await assertInitialVideoTransformPreserved(hostPage);

      await hostStage.getByRole('button', { name: 'Parar compartilhamento' }).click();
      await expect(hostStage.getByText('Compartilhando tela')).toHaveCount(0);

      // SEC-024: Camera switch via Settings uses replaceTrack without breaking transform or decoding
      const framesBeforeCamSwitch = (await readInboundVideoStats(guestPage)).framesDecoded;
      await hostPage.locator('header').getByRole('button', { name: 'Mais opções da sala' }).click();
      await hostPage
        .getByRole('menuitem', { name: 'Configurações de mídia e privacidade' })
        .click();
      await hostPage.locator('#settings-camera-select').selectOption('pulso-fake-cam-2');
      await hostPage.getByRole('dialog').getByRole('button', { name: 'Fechar' }).click();

      await expect
        .poll(async () => (await readInboundVideoStats(guestPage)).framesDecoded, {
          timeout: 10_000,
        })
        .toBeGreaterThan(framesBeforeCamSwitch + 5);

      await assertInitialVideoTransformPreserved(hostPage);

      await hostStage.getByRole('button', { name: 'Encerrar chamada' }).click();
      await guestStage.getByRole('button', { name: 'Encerrar chamada' }).click();

      await assertZeroTrace(hostPage);
      await assertZeroTrace(guestPage);
    } finally {
      await hostContext.close();
      await guestContext.close();
      await server.stop();
    }

    assertServerLogsZeroTrace(server.getOutput(), {
      secrets: [roomCode, 'Alice'],
    });
  });

  test('SEC-020 & SEC-022 negative proof: tampered Guest media E2EE key yields framesDecoded === 0 despite active RTP packets', async ({
    browser,
  }) => {
    const server = await spawnProductionServer();
    const hostContext = await createIsolatedContext(browser);
    const guestContext = await createIsolatedContext(browser);
    let roomCode = '';

    try {
      const hostPage = await hostContext.newPage();
      const guestPage = await guestContext.newPage();

      await installPeerConnectionSpy(guestPage);
      await guestPage.addInitScript(() => {
        let wrongDecryptKey: CryptoKey | null = null;
        void crypto.subtle
          .generateKey({ name: 'AES-GCM', length: 256 }, false, ['decrypt'])
          .then((key) => {
            wrongDecryptKey = key;
          });

        const origPostMessage = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (
          this: Worker,
          message: unknown,
          transferOrOptions?: StructuredSerializeOptions | Transferable[],
        ) {
          if (
            message &&
            typeof message === 'object' &&
            (message as { type?: string }).type === 'set_keys'
          ) {
            const msgObj = message as {
              bundle?: {
                inboundVideo?: { key?: CryptoKey; salt?: Uint8Array };
                inboundAudio?: { key?: CryptoKey; salt?: Uint8Array };
              };
            };
            if (wrongDecryptKey && msgObj.bundle?.inboundVideo && msgObj.bundle?.inboundAudio) {
              msgObj.bundle.inboundVideo.key = wrongDecryptKey;
              msgObj.bundle.inboundAudio.key = wrongDecryptKey;
              (window as PulsoE2eWindow).__pulsoWrongKeySwapped = true;
            } else {
              if (msgObj.bundle?.inboundVideo?.salt instanceof Uint8Array) {
                msgObj.bundle.inboundVideo.salt[0] ^= 0xff;
              }
              if (msgObj.bundle?.inboundAudio?.salt instanceof Uint8Array) {
                msgObj.bundle.inboundAudio.salt[0] ^= 0xff;
              }
            }
          }
          return origPostMessage.call(
            this,
            message,
            transferOrOptions as StructuredSerializeOptions,
          );
        };
      });

      const created = await createRoomAndGetInviteUrl(hostPage, server.baseUrl, {
        displayName: 'Alice',
      });
      roomCode = created.roomCode;

      await guestPage.goto(created.inviteUrl);
      await expect(guestPage.locator('header').getByText('2 pessoas online')).toBeVisible();
      await confirmMutualSas(hostPage, guestPage);

      await startVideoCall(hostPage);
      await startVideoCall(guestPage);

      await expect
        .poll(() => guestPage.evaluate(() => (window as PulsoE2eWindow).__pulsoWrongKeySwapped), {
          timeout: 10_000,
        })
        .toBe(true);

      // Wait until DTLS is connected and encrypted RTP packets arrive on Guest
      await expect
        .poll(
          async () => {
            const st = await readInboundVideoStats(guestPage);
            return st.connectionState === 'connected' && st.packetsReceived > 10;
          },
          { timeout: 15_000 },
        )
        .toBe(true);

      // Allow extra media frames to arrive and prove ZERO frames are decoded with wrong key
      await guestPage.waitForTimeout(1_500);
      const finalStats = await readInboundVideoStats(guestPage);
      expect(finalStats.packetsReceived).toBeGreaterThan(10);
      expect(finalStats.framesDecoded).toBe(0);

      await assertZeroTrace(hostPage);
      await assertZeroTrace(guestPage);
    } finally {
      await hostContext.close();
      await guestContext.close();
      await server.stop();
    }

    assertServerLogsZeroTrace(server.getOutput(), {
      secrets: [roomCode, 'Alice'],
    });
  });

  test('SEC-019: fails closed when RTCRtpScriptTransform is unavailable without opening preview or RTCPeerConnection', async ({
    browser,
  }) => {
    const server = await spawnProductionServer();
    const hostContext = await createIsolatedContext(browser);
    const guestContext = await createIsolatedContext(browser);
    let roomCode = '';

    try {
      const hostPage = await hostContext.newPage();
      await hostPage.addInitScript(() => {
        (window as unknown as { __pulsoPcCount: number }).__pulsoPcCount = 0;
        const NativePc = window.RTCPeerConnection;
        window.RTCPeerConnection = function (this: unknown, config?: RTCConfiguration) {
          (window as unknown as { __pulsoPcCount: number }).__pulsoPcCount += 1;
          return new NativePc(config);
        } as unknown as typeof RTCPeerConnection;
        Reflect.deleteProperty(window, 'RTCRtpScriptTransform');
      });

      const created = await createRoomAndGetInviteUrl(hostPage, server.baseUrl, {
        displayName: 'Alice',
      });
      roomCode = created.roomCode;

      const guestPage = await joinRoomViaInviteUrl(guestContext, created.inviteUrl);
      await confirmMutualSas(hostPage, guestPage);

      await hostPage.locator('header').getByRole('button', { name: 'Iniciar chamada de vídeo' }).click();

      await expect(
        hostPage.getByRole('dialog', { name: 'Pré-visualização antes da chamada' }),
      ).toHaveCount(0);
      await expect(hostPage.getByRole('alert')).toContainText(
        'Este navegador ou contexto não suporta E2EE de mídia via RTCRtpScriptTransform em Web Worker.',
      );
      await expect(hostPage.locator('header [data-media-e2ee-state="blocked"]')).toBeVisible();

      const pcCount = await hostPage.evaluate(
        () => (window as unknown as { __pulsoPcCount: number }).__pulsoPcCount,
      );
      expect(pcCount).toBe(0);

      await assertZeroTrace(hostPage);
      await assertZeroTrace(guestPage);
    } finally {
      await hostContext.close();
      await guestContext.close();
      await server.stop();
    }

    assertServerLogsZeroTrace(server.getOutput(), {
      secrets: [roomCode, 'Alice'],
    });
  });
});
