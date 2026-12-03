import { createHmac, randomBytes } from 'node:crypto';
import { systemClock, type Clock } from './clock';

export const SECRET_BYTES = 32;
export const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_MAX_ROOMS = 1000;
export const DEFAULT_SECRET_ROTATION_MS = 60 * 60 * 1000;

export const DEFAULT_WS_CONNECT_MAX = 60;
export const DEFAULT_WS_CONNECT_WINDOW_MS = 60 * 1000;
export const DEFAULT_CREATE_ROOM_MAX = 20;
export const DEFAULT_CREATE_ROOM_WINDOW_MS = 60 * 1000;
export const DEFAULT_FAILED_JOIN_MAX = 15;
export const DEFAULT_FAILED_JOIN_WINDOW_MS = 5 * 60 * 1000;

export const DEFAULT_MAX_CONCURRENT_WS_PER_ORIGIN = 12;
export const DEFAULT_TOR_MAX_PREAUTH_WS = 32;
export const DEFAULT_PREAUTH_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_PREAUTH_FAILURES = 5;
export const DEFAULT_POSTAUTH_MSG_MAX = 40;
export const DEFAULT_POSTAUTH_MSG_WINDOW_MS = 10_000;
export const DEFAULT_POSTAUTH_CALL_SIGNAL_MAX = 120;
export const DEFAULT_POSTAUTH_CALL_SIGNAL_WINDOW_MS = 10_000;
export const DEFAULT_ROOM_FAILED_JOIN_MAX = 15;
export const DEFAULT_ROOM_FAILED_JOIN_WINDOW_MS = 5 * 60 * 1000;

export interface SecurityOptions {
  secretRotationMs?: number;
  wsConnectMax?: number;
  wsConnectWindowMs?: number;
  createRoomMax?: number;
  createRoomWindowMs?: number;
  failedJoinMax?: number;
  failedJoinWindowMs?: number;
  maxConcurrentWsPerOrigin?: number;
  torMaxPreAuthWs?: number;
  roomFailedJoinMax?: number;
  roomFailedJoinWindowMs?: number;
}

export interface OriginHashWindow {
  current: string;
  previous?: string;
}

export type OperationalNoticeEvent =
  | { event: 'server_listening'; port: number }
  | { event: 'server_stopping' }
  | { event: 'server_stopped' }
  | { event: 'server_start_failed'; code?: string };

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function pruneTimestamps(timestamps: number[], windowMs: number, now: number): number[] {
  const cutoff = now - windowMs;
  return timestamps.filter((ts) => ts > cutoff);
}

function consumeSlidingWindow(
  timestamps: number[],
  max: number,
  windowMs: number,
  now: number,
): { allowed: boolean; next: number[] } {
  const recent = pruneTimestamps(timestamps, windowMs, now);
  if (recent.length >= max) {
    return { allowed: false, next: recent };
  }
  recent.push(now);
  return { allowed: true, next: recent };
}

/**
 * In-RAM sliding-window counter keyed strictly by anonymized HMAC hashes.
 */
class SlidingWindowBucketMap {
  private readonly buckets = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }

  private pruneKey(key: string, now: number): number[] {
    const existing = this.buckets.get(key);
    if (!existing || existing.length === 0) {
      return [];
    }
    const recent = pruneTimestamps(existing, this.windowMs, now);
    if (recent.length === 0) {
      this.buckets.delete(key);
    } else if (recent.length !== existing.length) {
      this.buckets.set(key, recent);
    }
    return recent;
  }

  private countMany(keys: readonly (string | undefined)[], now: number): number {
    let total = 0;
    const seen = new Set<string>();
    for (const key of keys) {
      if (!key || seen.has(key)) continue;
      seen.add(key);
      total += this.pruneKey(key, now).length;
    }
    return total;
  }

  isExceededMany(keys: readonly (string | undefined)[], now: number): boolean {
    return this.countMany(keys, now) >= this.max;
  }

  record(key: string, now: number): void {
    const recent = this.pruneKey(key, now);
    recent.push(now);
    this.buckets.set(key, recent);
  }

  consumeMany(primaryKey: string, secondaryKey: string | undefined, now: number): boolean {
    if (this.countMany([primaryKey, secondaryKey], now) >= this.max) {
      return false;
    }
    this.record(primaryKey, now);
    return true;
  }

  pruneAll(now: number): void {
    for (const key of Array.from(this.buckets.keys())) {
      this.pruneKey(key, now);
    }
  }
}

/**
 * Per-socket post-authentication sliding-window rate limiter.
 */
export class SocketRateLimiter {
  private readonly clock: Clock;
  private readonly msgMax: number;
  private readonly msgWindowMs: number;
  private readonly callSignalMax: number;
  private readonly callSignalWindowMs: number;
  private controlTimestamps: number[] = [];
  private callSignalTimestamps: number[] = [];

  constructor(
    clock: Clock = systemClock,
    options: {
      msgMax?: number;
      msgWindowMs?: number;
      callSignalMax?: number;
      callSignalWindowMs?: number;
    } = {},
  ) {
    this.clock = clock;
    this.msgMax = resolvePositiveInt(options.msgMax, DEFAULT_POSTAUTH_MSG_MAX);
    this.msgWindowMs = resolvePositiveInt(options.msgWindowMs, DEFAULT_POSTAUTH_MSG_WINDOW_MS);
    this.callSignalMax = resolvePositiveInt(
      options.callSignalMax,
      DEFAULT_POSTAUTH_CALL_SIGNAL_MAX,
    );
    this.callSignalWindowMs = resolvePositiveInt(
      options.callSignalWindowMs,
      DEFAULT_POSTAUTH_CALL_SIGNAL_WINDOW_MS,
    );
  }

  allowControlOrChat(now = this.clock.now()): boolean {
    const result = consumeSlidingWindow(this.controlTimestamps, this.msgMax, this.msgWindowMs, now);
    this.controlTimestamps = result.next;
    return result.allowed;
  }

  allowCallSignal(now = this.clock.now()): boolean {
    const result = consumeSlidingWindow(
      this.callSignalTimestamps,
      this.callSignalMax,
      this.callSignalWindowMs,
      now,
    );
    this.callSignalTimestamps = result.next;
    return result.allowed;
  }
}

/**
 * In-RAM zero-trace security coordinator.
 * Derives anonymous origin keys via HMAC-SHA256 with a dual-key rotating 256-bit secret
 * and enforces sliding-window rate limits and concurrency caps without storing raw IPs.
 */
export class SecurityManager {
  private readonly clock: Clock;
  private readonly secretRotationMs: number;
  private readonly maxConcurrentWsPerOrigin: number;
  private readonly torMaxPreAuthWs: number;
  private readonly wsConnectLimiter: SlidingWindowBucketMap;
  private readonly createRoomLimiter: SlidingWindowBucketMap;
  private readonly failedJoinLimiter: SlidingWindowBucketMap;
  private readonly roomFailedJoinLimiter: SlidingWindowBucketMap;
  private readonly activeWsByOrigin = new Map<string, number>();
  private activeTorPreAuthWs = 0;
  private currentSecret: Buffer;
  private previousSecret: Buffer | null = null;
  private secretRotatedAt: number;

  constructor(clock: Clock = systemClock, options: SecurityOptions = {}) {
    this.clock = clock;
    this.secretRotationMs = resolvePositiveInt(
      options.secretRotationMs,
      DEFAULT_SECRET_ROTATION_MS,
    );
    this.maxConcurrentWsPerOrigin = resolvePositiveInt(
      options.maxConcurrentWsPerOrigin,
      DEFAULT_MAX_CONCURRENT_WS_PER_ORIGIN,
    );
    this.torMaxPreAuthWs = resolvePositiveInt(
      options.torMaxPreAuthWs,
      DEFAULT_TOR_MAX_PREAUTH_WS,
    );
    this.wsConnectLimiter = new SlidingWindowBucketMap(
      resolvePositiveInt(options.wsConnectMax, DEFAULT_WS_CONNECT_MAX),
      resolvePositiveInt(options.wsConnectWindowMs, DEFAULT_WS_CONNECT_WINDOW_MS),
    );
    this.createRoomLimiter = new SlidingWindowBucketMap(
      resolvePositiveInt(options.createRoomMax, DEFAULT_CREATE_ROOM_MAX),
      resolvePositiveInt(options.createRoomWindowMs, DEFAULT_CREATE_ROOM_WINDOW_MS),
    );
    this.failedJoinLimiter = new SlidingWindowBucketMap(
      resolvePositiveInt(options.failedJoinMax, DEFAULT_FAILED_JOIN_MAX),
      resolvePositiveInt(options.failedJoinWindowMs, DEFAULT_FAILED_JOIN_WINDOW_MS),
    );
    this.roomFailedJoinLimiter = new SlidingWindowBucketMap(
      resolvePositiveInt(options.roomFailedJoinMax, DEFAULT_ROOM_FAILED_JOIN_MAX),
      resolvePositiveInt(options.roomFailedJoinWindowMs, DEFAULT_ROOM_FAILED_JOIN_WINDOW_MS),
    );
    this.currentSecret = randomBytes(SECRET_BYTES);
    this.secretRotatedAt = this.clock.now();
  }

  /**
   * Returns a non-reversible HMAC-SHA256 digest for the origin IP.
   */
  hashOrigin(ip: string): string {
    return this.hashOriginWindow(ip).current;
  }

  /**
   * Returns both the current and (if rotated) previous HMAC-SHA256 digests for the origin IP.
   */
  hashOriginWindow(ip: string): OriginHashWindow {
    return this.hashLabelWindow(ip.trim() || 'unknown');
  }

  allowWsConnect(originHash: string, previousOriginHash?: string): boolean {
    const now = this.rotateSecretIfDue();
    return this.wsConnectLimiter.consumeMany(originHash, previousOriginHash, now);
  }

  allowCreateRoom(originHash: string, previousOriginHash?: string): boolean {
    const now = this.rotateSecretIfDue();
    return this.createRoomLimiter.consumeMany(originHash, previousOriginHash, now);
  }

  isFailedJoinRateLimited(originHash: string, previousOriginHash?: string): boolean {
    const now = this.rotateSecretIfDue();
    return this.failedJoinLimiter.isExceededMany([originHash, previousOriginHash], now);
  }

  recordFailedJoin(originHash: string): void {
    const now = this.rotateSecretIfDue();
    this.failedJoinLimiter.record(originHash, now);
  }

  isRoomFailedJoinRateLimited(roomCode: string): boolean {
    const now = this.rotateSecretIfDue();
    const { current, previous } = this.hashLabelWindow(`room|${roomCode}`);
    return this.roomFailedJoinLimiter.isExceededMany([current, previous], now);
  }

  recordRoomFailedJoin(roomCode: string): void {
    const now = this.rotateSecretIfDue();
    const { current } = this.hashLabelWindow(`room|${roomCode}`);
    this.roomFailedJoinLimiter.record(current, now);
  }

  acquireWsSlot(originHash: string, previousOriginHash?: string): boolean {
    this.rotateSecretIfDue();
    const currentCount = this.activeWsByOrigin.get(originHash) ?? 0;
    const prevCount =
      previousOriginHash && previousOriginHash !== originHash
        ? (this.activeWsByOrigin.get(previousOriginHash) ?? 0)
        : 0;
    if (currentCount + prevCount >= this.maxConcurrentWsPerOrigin) {
      return false;
    }
    this.activeWsByOrigin.set(originHash, currentCount + 1);
    return true;
  }

  releaseWsSlot(originHash: string): void {
    const count = this.activeWsByOrigin.get(originHash) ?? 0;
    if (count <= 1) {
      this.activeWsByOrigin.delete(originHash);
      return;
    }
    this.activeWsByOrigin.set(originHash, count - 1);
  }

  acquireTorPreAuthSlot(): boolean {
    if (this.activeTorPreAuthWs >= this.torMaxPreAuthWs) {
      return false;
    }
    this.activeTorPreAuthWs += 1;
    return true;
  }

  releaseTorPreAuthSlot(): void {
    if (this.activeTorPreAuthWs > 0) {
      this.activeTorPreAuthWs -= 1;
    }
  }

  private hashLabelWindow(label: string): OriginHashWindow {
    this.rotateSecretIfDue();
    const current = createHmac('sha256', this.currentSecret).update(label).digest('hex');
    if (!this.previousSecret) {
      return { current };
    }
    const previous = createHmac('sha256', this.previousSecret).update(label).digest('hex');
    return { current, previous };
  }

  private rotateSecretIfDue(): number {
    const now = this.clock.now();
    if (now - this.secretRotatedAt < this.secretRotationMs) {
      return now;
    }
    this.previousSecret?.fill(0);
    this.previousSecret = this.currentSecret;
    this.currentSecret = randomBytes(SECRET_BYTES);
    this.secretRotatedAt = now;
    this.wsConnectLimiter.pruneAll(now);
    this.createRoomLimiter.pruneAll(now);
    this.failedJoinLimiter.pruneAll(now);
    this.roomFailedJoinLimiter.pruneAll(now);
    return now;
  }
}

/**
 * Emits a strictly neutral operational lifecycle notice with zero user/network identifiers.
 */
export function logOperationalNotice(notice: OperationalNoticeEvent): void {
  switch (notice.event) {
    case 'server_listening':
      process.stdout.write(`[pulso] server_listening port=${Math.floor(notice.port)}\n`);
      break;
    case 'server_stopping':
      process.stdout.write('[pulso] server_stopping\n');
      break;
    case 'server_stopped':
      process.stdout.write('[pulso] server_stopped\n');
      break;
    case 'server_start_failed': {
      const safeCode =
        typeof notice.code === 'string' && /^[A-Z0-9_]+$/.test(notice.code)
          ? ` code=${notice.code}`
          : '';
      process.stderr.write(`[pulso] server_start_failed${safeCode}\n`);
      break;
    }
  }
}
