// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  AntiReplayWindow,
  decryptMediaFrame,
  encryptMediaFrame,
  type MediaCipherContext,
  type MediaCodec,
  type MediaKeyMaterial,
} from './mediaE2eeFrame';
import { deriveMediaKeyBundle, wipeMediaKeyBundle } from './mediaE2eeKeys';
import {
  createMediaE2eeWorkerController,
  type RtcEncodedFrameLike,
  type RtcTransformEventLike,
} from './mediaE2eeWorkerCore';

interface CodecPerfMetrics {
  codec: MediaCodec;
  frameSizeBytes: number;
  frames: number;
  avgEncryptMs: number;
  avgDecryptMs: number;
  avgRoundTripMs: number;
  p95RoundTripMs: number;
  maxRoundTripMs: number;
  sustainableFps: number;
  throughputMBps: number;
}

function makeSyntheticCodecFrame(codec: MediaCodec, sizeBytes: number): Uint8Array {
  const frame = new Uint8Array(sizeBytes);
  for (let i = 0; i < sizeBytes; i++) {
    frame[i] = (i * 37 + 13) & 0xff;
  }
  if (codec === 'h264') {
    // 4-byte Annex B IDR start code + NALU header + slice header bytes + payload
    frame[0] = 0x00;
    frame[1] = 0x00;
    frame[2] = 0x00;
    frame[3] = 0x01;
    frame[4] = 0x65;
    frame[5] = 0x88;
    frame[6] = 0x84;
  } else if (codec === 'av1') {
    // OBU_TEMPORAL_DELIMITER (2B) + OBU_FRAME (type 6, has_size=1) with exact LEB128 size
    frame[0] = 0x12;
    frame[1] = 0x00;
    const payloadSize = sizeBytes - 5;
    frame[2] = 0x32;
    frame[3] = (payloadSize & 0x7f) | 0x80;
    frame[4] = (payloadSize >>> 7) & 0x7f;
  }
  return frame;
}

function percentile95(sortedValues: number[]): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.floor(sortedValues.length * 0.95));
  return sortedValues[idx];
}

async function makeKeyMaterial(keyGeneration = 0): Promise<MediaKeyMaterial> {
  const rawKey = new Uint8Array(32).fill(0x4a);
  const key = await crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const salt = new Uint8Array(12);
  for (let i = 0; i < 12; i++) {
    salt[i] = (0x21 + i * 7) & 0xff;
  }
  return { keyGeneration, key, salt };
}

async function benchmarkCodecRoundTrip(
  codec: MediaCodec,
  frameSizeBytes: number,
  frames = 120,
): Promise<CodecPerfMetrics> {
  const keyMat = await makeKeyMaterial(0);
  const keys = new Map([[0, keyMat]]);
  const windows = new Map<number, AntiReplayWindow>();
  const context: MediaCipherContext = {
    roomCode: 'P7M4-X9K2',
    callId: 'perf-call-1',
    direction: 'host-to-guest',
    mediaKind: codec === 'opus' ? 'audio' : 'video',
    codec,
  };
  const sampleFrame = makeSyntheticCodecFrame(codec, frameSizeBytes);

  // Warm-up JIT + WebCrypto
  for (let w = 0; w < 5; w++) {
    const enc = await encryptMediaFrame(sampleFrame, w === 0 ? 'key' : 'delta', w, keyMat, context);
    const dec = await decryptMediaFrame(enc, keys, windows, context);
    expect(dec).not.toBeNull();
  }

  let totalEncMs = 0;
  let totalDecMs = 0;
  const roundTripSamples: number[] = [];

  for (let i = 0; i < frames; i++) {
    const counter = 100 + i;
    const frameType = i === 0 ? 'key' : 'delta';

    const t0 = performance.now();
    const encrypted = await encryptMediaFrame(sampleFrame, frameType, counter, keyMat, context);
    const t1 = performance.now();
    const decrypted = await decryptMediaFrame(encrypted, keys, windows, context);
    const t2 = performance.now();

    expect(decrypted).not.toBeNull();
    const encMs = t1 - t0;
    const decMs = t2 - t1;
    totalEncMs += encMs;
    totalDecMs += decMs;
    roundTripSamples.push(encMs + decMs);
  }

  roundTripSamples.sort((a, b) => a - b);
  const totalMs = totalEncMs + totalDecMs;
  const avgRoundTripMs = totalMs / frames;
  const sustainableFps = 1000 / Math.max(0.001, avgRoundTripMs);
  const throughputMBps = (frameSizeBytes * frames) / (1024 * 1024) / (totalMs / 1000);

  return {
    codec,
    frameSizeBytes,
    frames,
    avgEncryptMs: Number((totalEncMs / frames).toFixed(4)),
    avgDecryptMs: Number((totalDecMs / frames).toFixed(4)),
    avgRoundTripMs: Number(avgRoundTripMs.toFixed(4)),
    p95RoundTripMs: Number(percentile95(roundTripSamples).toFixed(4)),
    maxRoundTripMs: Number((roundTripSamples[roundTripSamples.length - 1] ?? 0).toFixed(4)),
    sustainableFps: Number(sustainableFps.toFixed(0)),
    throughputMBps: Number(throughputMBps.toFixed(1)),
  };
}

describe('mediaE2eeFrame & Worker performance budgets', () => {
  it('meets <2ms avg and <10ms p95 round-trip latency across 720p (30KB) and 1080p (100KB) frames for VP8, VP9, H264, AV1, and Opus', async () => {
    const scenarios: Array<{ codec: MediaCodec; size: number }> = [
      { codec: 'opus', size: 160 },
      { codec: 'vp8', size: 30_000 },
      { codec: 'vp9', size: 30_000 },
      { codec: 'h264', size: 30_000 },
      { codec: 'av1', size: 30_000 },
      { codec: 'vp8', size: 100_000 },
      { codec: 'vp9', size: 100_000 },
      { codec: 'h264', size: 100_000 },
      { codec: 'av1', size: 100_000 },
    ];

    const report: CodecPerfMetrics[] = [];
    for (const scenario of scenarios) {
      const metrics = await benchmarkCodecRoundTrip(scenario.codec, scenario.size, 120);
      report.push(metrics);
      console.info(`[UNIT-PERF] ${JSON.stringify(metrics)}`);
    }

    for (const metrics of report) {
      expect(
        metrics.avgRoundTripMs,
        `${metrics.codec} ${metrics.frameSizeBytes}B avgRoundTripMs`,
      ).toBeLessThan(2.0);
      expect(
        metrics.p95RoundTripMs,
        `${metrics.codec} ${metrics.frameSizeBytes}B p95RoundTripMs`,
      ).toBeLessThan(10.0);
      expect(
        metrics.sustainableFps,
        `${metrics.codec} ${metrics.frameSizeBytes}B sustainableFps`,
      ).toBeGreaterThanOrEqual(500);
    }
  });

  it('sustains >=200 fps bidirectional TransformStream throughput in mediaE2eeWorkerCore', async () => {
    const rawRoot = new Uint8Array(48).fill(0x5c);
    const rootKey = await crypto.subtle.importKey('raw', rawRoot, 'HKDF', false, [
      'deriveKey',
      'deriveBits',
    ]);
    const hostBundle = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'P7M4-X9K2',
      callId: 'worker-perf-call',
      localRole: 'host',
      keyGeneration: 0,
    });
    const guestBundle = await deriveMediaKeyBundle({
      mediaRootKey: rootKey,
      roomCode: 'P7M4-X9K2',
      callId: 'worker-perf-call',
      localRole: 'guest',
      keyGeneration: 0,
    });

    const hostWorker = createMediaE2eeWorkerController({ postMessage: () => {} });
    const guestWorker = createMediaE2eeWorkerController({ postMessage: () => {} });
    await hostWorker.handleMessage({ type: 'set_keys', requestId: 'h0', bundle: hostBundle });
    await guestWorker.handleMessage({ type: 'set_keys', requestId: 'g0', bundle: guestBundle });

    let encCtrl: ReadableStreamDefaultController<RtcEncodedFrameLike> | null = null;
    let decCtrl: ReadableStreamDefaultController<RtcEncodedFrameLike> | null = null;
    const decryptedFrames: RtcEncodedFrameLike[] = [];

    const encEvent: RtcTransformEventLike = {
      transformer: {
        readable: new ReadableStream<RtcEncodedFrameLike>({
          start(c) {
            encCtrl = c;
          },
        }),
        writable: new WritableStream<RtcEncodedFrameLike>({
          write(encryptedFrame) {
            decCtrl?.enqueue(encryptedFrame);
          },
        }),
        options: { direction: 'encrypt', mediaKind: 'video' },
      },
    };
    const decEvent: RtcTransformEventLike = {
      transformer: {
        readable: new ReadableStream<RtcEncodedFrameLike>({
          start(c) {
            decCtrl = c;
          },
        }),
        writable: new WritableStream<RtcEncodedFrameLike>({
          write(decryptedFrame) {
            decryptedFrames.push(decryptedFrame);
          },
        }),
        options: { direction: 'decrypt', mediaKind: 'video' },
      },
    };

    hostWorker.handleRtcTransform(encEvent);
    guestWorker.handleRtcTransform(decEvent);

    const frameCount = 120;
    const template = makeSyntheticCodecFrame('h264', 30_000);
    const t0 = performance.now();
    for (let i = 0; i < frameCount; i++) {
      const copy = new Uint8Array(template);
      encCtrl!.enqueue({
        data: copy.buffer,
        type: i === 0 ? 'key' : 'delta',
        getMetadata: () => ({ mimeType: 'video/H264' }),
      });
    }

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5_000;
      const poll = () => {
        if (decryptedFrames.length >= frameCount) {
          resolve();
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error(`Timed out waiting for decryptedFrames (${decryptedFrames.length})`));
          return;
        }
        setTimeout(poll, 5);
      };
      poll();
    });

    const elapsedMs = performance.now() - t0;
    const effectiveFps = (frameCount * 1000) / Math.max(0.001, elapsedMs);
    console.info(
      `[WORKER-PIPELINE-PERF] frames=${frameCount} elapsedMs=${elapsedMs.toFixed(1)} effectiveFps=${effectiveFps.toFixed(0)}`,
    );

    expect(decryptedFrames).toHaveLength(frameCount);
    expect(effectiveFps).toBeGreaterThanOrEqual(200);

    encCtrl!.close();
    decCtrl!.close();
    await hostWorker.handleMessage({ type: 'destroy' });
    await guestWorker.handleMessage({ type: 'destroy' });
    wipeMediaKeyBundle(hostBundle);
    wipeMediaKeyBundle(guestBundle);
  });
});
