import { expect, test, type Page } from '@playwright/test';
import {
  confirmMutualSas,
  createIsolatedContext,
  createRoomAndGetInviteUrl,
  spawnProductionServer,
} from './helpers/pulsoHarness';

interface RtpPerfSnapshot {
  timestampMs: number;
  connectionState: string;
  outboundFramesSent: number;
  outboundBytesSent: number;
  outboundFps: number;
  inboundFramesReceived: number;
  inboundFramesDecoded: number;
  inboundFramesDropped: number;
  inboundBytesReceived: number;
  inboundFps: number;
  inboundPliCount: number;
  inboundFreezeCount: number;
  inboundTotalFreezesDuration: number;
  jitterBufferDelaySec: number;
  jitterBufferEmittedCount: number;
  videoPlaybackTotalFrames: number;
  videoPlaybackDroppedFrames: number;
  activeCodec: string | null;
}

interface VideoPerfResult {
  codec: string;
  elapsedSec: number;
  deltaFramesSent: number;
  deltaFramesDecoded: number;
  deliveryRatio: number;
  decodedFps: number;
  avgJitterBufferDelayMs: number;
  deltaPliCount: number;
  deltaFreezeDurationSec: number;
  bitrateKbps: number;
}

async function installMotionVideoAndCodecPreference(
  page: Page,
  options: { preferredMimeType?: string; injectHighMotionVideo: boolean },
): Promise<void> {
  await page.addInitScript(({ preferredMimeType, injectHighMotionVideo }) => {
    const pcs: RTCPeerConnection[] = [];
    (window as unknown as { __pulsoPerfPcs?: RTCPeerConnection[] }).__pulsoPerfPcs = pcs;

    const NativePc = window.RTCPeerConnection;
    const WrappedPc = function (this: unknown, config?: RTCConfiguration) {
      const pc = new NativePc(config);
      pcs.push(pc);

      if (preferredMimeType) {
        const origCreateOffer = pc.createOffer.bind(pc);
        pc.createOffer = (async (offerOptions?: RTCOfferOptions) => {
          const capabilities = RTCRtpSender.getCapabilities?.('video');
          const allCodecs = capabilities?.codecs ?? [];
          const target = preferredMimeType.toLowerCase();
          const preferred = allCodecs.filter((c) => c.mimeType.toLowerCase() === target);
          const rest = allCodecs.filter((c) => c.mimeType.toLowerCase() !== target);
          if (preferred.length > 0) {
            for (const transceiver of pc.getTransceivers()) {
              if (
                transceiver.sender?.track?.kind === 'video' &&
                typeof transceiver.setCodecPreferences === 'function'
              ) {
                transceiver.setCodecPreferences([...preferred, ...rest]);
              }
            }
          }
          return origCreateOffer(offerOptions);
        }) as RTCPeerConnection['createOffer'];
      }

      return pc;
    } as unknown as typeof RTCPeerConnection;
    WrappedPc.prototype = NativePc.prototype;
    Object.setPrototypeOf(WrappedPc, NativePc);
    window.RTCPeerConnection = WrappedPc;

    if (injectHighMotionVideo && navigator.mediaDevices?.getUserMedia) {
      const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
        if (!constraints?.video) {
          return origGetUserMedia(constraints);
        }
        const audioStream = constraints.audio
          ? await origGetUserMedia({ audio: constraints.audio, video: false })
          : new MediaStream();
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 720;
        const ctx = canvas.getContext('2d');
        let frameIdx = 0;
        const draw = () => {
          if (!ctx) return;
          frameIdx += 1;
          ctx.fillStyle = `hsl(${(frameIdx * 5) % 360}, 60%, 28%)`;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          for (let i = 0; i < 36; i++) {
            ctx.fillStyle = `hsl(${(frameIdx * 13 + i * 29) % 360}, 82%, 55%)`;
            ctx.fillRect(
              (frameIdx * (i + 3) * 7) % (canvas.width - 80),
              (i * 53 + frameIdx * 3) % (canvas.height - 60),
              80,
              60,
            );
          }
          ctx.fillStyle = '#ffffff';
          ctx.font = 'bold 42px monospace';
          ctx.fillText(`PULSO PERF #${frameIdx}`, 40, 80);
        };
        draw();
        window.setInterval(draw, 33);
        const videoStream = canvas.captureStream(30);
        return new MediaStream([
          ...videoStream.getVideoTracks(),
          ...audioStream.getAudioTracks(),
        ]);
      };
    }
  }, options);
}

async function startVideoCall(page: Page): Promise<void> {
  await page.locator('header').getByRole('button', { name: 'Iniciar chamada de vídeo' }).click();
  const preview = page.getByRole('dialog', {
    name: 'Pré-visualização antes da chamada',
  });
  await expect(preview).toBeVisible();
  await preview.getByRole('button', { name: 'Entrar com vídeo' }).click();
}

async function readRtpPerfSnapshot(page: Page, remoteVideoLabel?: string): Promise<RtpPerfSnapshot> {
  return page.evaluate(async (label) => {
    const pcs =
      (window as unknown as { __pulsoPerfPcs?: RTCPeerConnection[] }).__pulsoPerfPcs ?? [];
    const pc = pcs[pcs.length - 1];
    const empty: RtpPerfSnapshot = {
      timestampMs: performance.now(),
      connectionState: 'none',
      outboundFramesSent: 0,
      outboundBytesSent: 0,
      outboundFps: 0,
      inboundFramesReceived: 0,
      inboundFramesDecoded: 0,
      inboundFramesDropped: 0,
      inboundBytesReceived: 0,
      inboundFps: 0,
      inboundPliCount: 0,
      inboundFreezeCount: 0,
      inboundTotalFreezesDuration: 0,
      jitterBufferDelaySec: 0,
      jitterBufferEmittedCount: 0,
      videoPlaybackTotalFrames: 0,
      videoPlaybackDroppedFrames: 0,
      activeCodec: null,
    };
    if (!pc) return empty;

    const stats = await pc.getStats();
    const codecsById = new Map<string, string>();
    for (const report of stats.values()) {
      if (report.type === 'codec') {
        const mimeType = (report as { mimeType?: string }).mimeType;
        if (mimeType) codecsById.set(report.id, mimeType);
      }
    }

    const result: RtpPerfSnapshot = {
      ...empty,
      timestampMs: performance.now(),
      connectionState: pc.connectionState,
    };

    for (const report of stats.values()) {
      const kind = (report as { kind?: string }).kind;
      if (report.type === 'outbound-rtp' && kind === 'video') {
        const r = report as {
          codecId?: string;
          framesSent?: number;
          bytesSent?: number;
          framesPerSecond?: number;
        };
        result.outboundFramesSent = Math.max(result.outboundFramesSent, r.framesSent ?? 0);
        result.outboundBytesSent = Math.max(result.outboundBytesSent, r.bytesSent ?? 0);
        result.outboundFps = Math.max(result.outboundFps, r.framesPerSecond ?? 0);
        if (!result.activeCodec && r.codecId) {
          result.activeCodec = codecsById.get(r.codecId) ?? null;
        }
      } else if (report.type === 'inbound-rtp' && kind === 'video') {
        const r = report as {
          codecId?: string;
          framesReceived?: number;
          framesDecoded?: number;
          framesDropped?: number;
          bytesReceived?: number;
          framesPerSecond?: number;
          pliCount?: number;
          freezeCount?: number;
          totalFreezesDuration?: number;
          jitterBufferDelay?: number;
          jitterBufferEmittedCount?: number;
        };
        result.inboundFramesReceived = Math.max(result.inboundFramesReceived, r.framesReceived ?? 0);
        result.inboundFramesDecoded = Math.max(result.inboundFramesDecoded, r.framesDecoded ?? 0);
        result.inboundFramesDropped = Math.max(result.inboundFramesDropped, r.framesDropped ?? 0);
        result.inboundBytesReceived = Math.max(result.inboundBytesReceived, r.bytesReceived ?? 0);
        result.inboundFps = Math.max(result.inboundFps, r.framesPerSecond ?? 0);
        result.inboundPliCount = Math.max(result.inboundPliCount, r.pliCount ?? 0);
        result.inboundFreezeCount = Math.max(result.inboundFreezeCount, r.freezeCount ?? 0);
        result.inboundTotalFreezesDuration = Math.max(
          result.inboundTotalFreezesDuration,
          r.totalFreezesDuration ?? 0,
        );
        result.jitterBufferDelaySec = Math.max(
          result.jitterBufferDelaySec,
          r.jitterBufferDelay ?? 0,
        );
        result.jitterBufferEmittedCount = Math.max(
          result.jitterBufferEmittedCount,
          r.jitterBufferEmittedCount ?? 0,
        );
        if (r.codecId) {
          result.activeCodec = codecsById.get(r.codecId) ?? result.activeCodec;
        }
      }
    }

    if (label) {
      const videoEl = document.querySelector(
        `video[aria-label="${label}"]`,
      ) as HTMLVideoElement | null;
      const quality = videoEl?.getVideoPlaybackQuality?.();
      if (quality) {
        result.videoPlaybackTotalFrames = quality.totalVideoFrames;
        result.videoPlaybackDroppedFrames = quality.droppedVideoFrames;
      }
    }

    return result;
  }, remoteVideoLabel);
}

function computePerfWindow(
  codec: string,
  hostStart: RtpPerfSnapshot,
  hostEnd: RtpPerfSnapshot,
  guestStart: RtpPerfSnapshot,
  guestEnd: RtpPerfSnapshot,
): VideoPerfResult {
  const elapsedSec = Math.max(0.001, (guestEnd.timestampMs - guestStart.timestampMs) / 1000);
  const deltaFramesSent = Math.max(0, hostEnd.outboundFramesSent - hostStart.outboundFramesSent);
  const deltaFramesDecoded = Math.max(
    0,
    guestEnd.inboundFramesDecoded - guestStart.inboundFramesDecoded,
  );
  const deltaBytesReceived = Math.max(
    0,
    guestEnd.inboundBytesReceived - guestStart.inboundBytesReceived,
  );
  const deltaJbDelay = Math.max(0, guestEnd.jitterBufferDelaySec - guestStart.jitterBufferDelaySec);
  const deltaJbEmitted = Math.max(
    0,
    guestEnd.jitterBufferEmittedCount - guestStart.jitterBufferEmittedCount,
  );
  const deltaPliCount = Math.max(0, guestEnd.inboundPliCount - guestStart.inboundPliCount);
  const deltaFreezeDurationSec = Math.max(
    0,
    guestEnd.inboundTotalFreezesDuration - guestStart.inboundTotalFreezesDuration,
  );

  return {
    codec: guestEnd.activeCodec ?? codec,
    elapsedSec: Number(elapsedSec.toFixed(2)),
    deltaFramesSent,
    deltaFramesDecoded,
    deliveryRatio: deltaFramesSent > 0 ? Number((deltaFramesDecoded / deltaFramesSent).toFixed(3)) : 0,
    decodedFps: Number((deltaFramesDecoded / elapsedSec).toFixed(1)),
    avgJitterBufferDelayMs:
      deltaJbEmitted > 0 ? Number(((deltaJbDelay / deltaJbEmitted) * 1000).toFixed(1)) : 0,
    deltaPliCount,
    deltaFreezeDurationSec: Number(deltaFreezeDurationSec.toFixed(3)),
    bitrateKbps: Number(((deltaBytesReceived * 8) / elapsedSec / 1000).toFixed(1)),
  };
}

async function measureE2eeCallForCodec(
  browser: Parameters<typeof createIsolatedContext>[0],
  baseUrl: string,
  preferredMimeType: string,
): Promise<VideoPerfResult> {
  const hostContext = await createIsolatedContext(browser);
  const guestContext = await createIsolatedContext(browser);

  try {
    const hostPage = await hostContext.newPage();
    const guestPage = await guestContext.newPage();

    await installMotionVideoAndCodecPreference(hostPage, {
      preferredMimeType,
      injectHighMotionVideo: true,
    });
    await installMotionVideoAndCodecPreference(guestPage, {
      injectHighMotionVideo: false,
    });

    const created = await createRoomAndGetInviteUrl(hostPage, baseUrl, {
      displayName: 'Alice',
    });
    await guestPage.goto(created.inviteUrl);
    await expect(guestPage.locator('header').getByText('2 pessoas online')).toBeVisible();
    await confirmMutualSas(hostPage, guestPage);

    await startVideoCall(hostPage);
    await startVideoCall(guestPage);

    await expect(
      hostPage.locator('section[data-call-layout] [data-media-e2ee-state="verified"]'),
    ).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      guestPage.locator('section[data-call-layout] [data-media-e2ee-state="verified"]'),
    ).toBeVisible({
      timeout: 15_000,
    });

    await expect
      .poll(
        async () => {
          const st = await readRtpPerfSnapshot(guestPage, 'Alice');
          return st.connectionState === 'connected' && st.inboundBytesReceived > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // Warm-up so initial keyframe & bitrate ramp settle before measurement window
    await guestPage.waitForTimeout(800);

    const hostStart = await readRtpPerfSnapshot(hostPage);
    const guestStart = await readRtpPerfSnapshot(guestPage, 'Alice');

    await guestPage.waitForTimeout(3_000);

    const hostEnd = await readRtpPerfSnapshot(hostPage);
    const guestEnd = await readRtpPerfSnapshot(guestPage, 'Alice');

    return computePerfWindow(preferredMimeType, hostStart, hostEnd, guestStart, guestEnd);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
}

test.describe('PULSO Video E2EE Measurable Transmission Performance', () => {
  test('sustains high FPS, >=85% frame delivery, and low jitter across VP8, VP9, H264, and AV1', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const server = await spawnProductionServer();

    try {
      // Discover codecs actually supported by this Chromium binary
      const probeCtx = await createIsolatedContext(browser);
      const probePage = await probeCtx.newPage();
      await probePage.goto(server.baseUrl);
      const supportedMimeTypes = await probePage.evaluate(() => {
        const caps = RTCRtpSender.getCapabilities?.('video');
        return Array.from(new Set((caps?.codecs ?? []).map((c) => c.mimeType)));
      });
      await probeCtx.close();

      const targetCodecs = ['video/VP8', 'video/VP9', 'video/H264', 'video/AV1'].filter((codec) =>
        supportedMimeTypes.some((m) => m.toLowerCase() === codec.toLowerCase()),
      );
      expect(targetCodecs.length).toBeGreaterThanOrEqual(3);

      const results: VideoPerfResult[] = [];
      for (const codec of targetCodecs) {
        const metrics = await measureE2eeCallForCodec(browser, server.baseUrl, codec);
        results.push(metrics);
        console.info(`[VIDEO-E2EE-PERF] ${JSON.stringify(metrics)}`);
      }

      for (const metrics of results) {
        expect(metrics.deltaFramesSent, `${metrics.codec}: sent frames`).toBeGreaterThanOrEqual(40);
        expect(metrics.deliveryRatio, `${metrics.codec}: deliveryRatio`).toBeGreaterThanOrEqual(0.85);
        expect(metrics.decodedFps, `${metrics.codec}: decodedFps`).toBeGreaterThanOrEqual(18);
        expect(
          metrics.avgJitterBufferDelayMs,
          `${metrics.codec}: avgJitterBufferDelayMs`,
        ).toBeLessThan(150);
        expect(metrics.deltaPliCount, `${metrics.codec}: deltaPliCount`).toBeLessThanOrEqual(2);
        expect(
          metrics.deltaFreezeDurationSec,
          `${metrics.codec}: deltaFreezeDurationSec`,
        ).toBeLessThan(0.5);
      }
    } finally {
      await server.stop();
    }
  });

  test('matches unencrypted WebRTC baseline throughput within >=80% on H264', async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const server = await spawnProductionServer();

    try {
      const e2eeH264 = await measureE2eeCallForCodec(browser, server.baseUrl, 'video/H264');

      // Measure raw WebRTC (no RTCRtpScriptTransform) loopback baseline in Chromium
      const baseCtx = await createIsolatedContext(browser);
      const basePage = await baseCtx.newPage();
      await basePage.goto(server.baseUrl);
      const rawBaseline = await basePage.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 720;
        const ctx = canvas.getContext('2d')!;
        let frameIdx = 0;
        const draw = () => {
          frameIdx += 1;
          ctx.fillStyle = `hsl(${(frameIdx * 5) % 360}, 60%, 28%)`;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          for (let i = 0; i < 36; i++) {
            ctx.fillStyle = `hsl(${(frameIdx * 13 + i * 29) % 360}, 82%, 55%)`;
            ctx.fillRect(
              (frameIdx * (i + 3) * 7) % (canvas.width - 80),
              (i * 53 + frameIdx * 3) % (canvas.height - 60),
              80,
              60,
            );
          }
        };
        draw();
        const timer = window.setInterval(draw, 33);
        const stream = canvas.captureStream(30);
        const pc1 = new RTCPeerConnection();
        const pc2 = new RTCPeerConnection();
        pc1.onicecandidate = (e) => e.candidate && void pc2.addIceCandidate(e.candidate);
        pc2.onicecandidate = (e) => e.candidate && void pc1.addIceCandidate(e.candidate);
        pc1.addTrack(stream.getVideoTracks()[0], stream);

        const caps = RTCRtpSender.getCapabilities?.('video');
        const pref = (caps?.codecs ?? []).filter((c) => c.mimeType.toLowerCase() === 'video/h264');
        const rest = (caps?.codecs ?? []).filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
        for (const t of pc1.getTransceivers()) {
          if (pref.length > 0 && t.setCodecPreferences) {
            t.setCodecPreferences([...pref, ...rest]);
          }
        }

        const offer = await pc1.createOffer();
        await pc1.setLocalDescription(offer);
        await pc2.setRemoteDescription(offer);
        const answer = await pc2.createAnswer();
        await pc2.setLocalDescription(answer);
        await pc1.setRemoteDescription(answer);

        await new Promise((r) => setTimeout(r, 800));
        const t0 = performance.now();
        const s0 = await pc2.getStats();
        let dec0 = 0;
        for (const r of s0.values()) {
          if (r.type === 'inbound-rtp' && (r as { kind?: string }).kind === 'video') {
            dec0 = (r as { framesDecoded?: number }).framesDecoded ?? 0;
          }
        }
        await new Promise((r) => setTimeout(r, 3_000));
        const t1 = performance.now();
        const s1 = await pc2.getStats();
        let dec1 = 0;
        let jbDelay = 0;
        let jbEmitted = 0;
        for (const r of s1.values()) {
          if (r.type === 'inbound-rtp' && (r as { kind?: string }).kind === 'video') {
            const vr = r as {
              framesDecoded?: number;
              jitterBufferDelay?: number;
              jitterBufferEmittedCount?: number;
            };
            dec1 = vr.framesDecoded ?? 0;
            jbDelay = vr.jitterBufferDelay ?? 0;
            jbEmitted = vr.jitterBufferEmittedCount ?? 0;
          }
        }

        window.clearInterval(timer);
        stream.getTracks().forEach((t) => t.stop());
        pc1.close();
        pc2.close();
        const elapsedSec = (t1 - t0) / 1000;
        return {
          decodedFps: Number(((dec1 - dec0) / elapsedSec).toFixed(1)),
          avgJitterBufferDelayMs:
            jbEmitted > 0 ? Number(((jbDelay / jbEmitted) * 1000).toFixed(1)) : 0,
        };
      });
      await baseCtx.close();

      console.info(
        `[VIDEO-E2EE-BASELINE] rawH264Fps=${rawBaseline.decodedFps} e2eeH264Fps=${e2eeH264.decodedFps} ratio=${(e2eeH264.decodedFps / Math.max(1, rawBaseline.decodedFps)).toFixed(3)}`,
      );
      expect(e2eeH264.decodedFps).toBeGreaterThanOrEqual(rawBaseline.decodedFps * 0.8);
      expect(e2eeH264.avgJitterBufferDelayMs).toBeLessThan(150);
    } finally {
      await server.stop();
    }
  });
});
