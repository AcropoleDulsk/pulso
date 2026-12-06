import { existsSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import {
  WS_PROTOCOL_VERSION,
  parseClientWsMessage,
  sanitizeHttpOrigin,
  sanitizeRuntimeInfo,
  type IceServerConfig,
  type RuntimeInfo,
} from '../shared/protocol';
import { systemClock, type Clock, type TimerHandle } from './clock';
import { buildIceServers, detectTurnProvider, hasTurnConfigured } from './iceConfig';
import { RoomStore, type ClientSession } from './roomStore';
import {
  DEFAULT_MAX_PREAUTH_FAILURES,
  DEFAULT_PREAUTH_TIMEOUT_MS,
  MAX_WS_PAYLOAD_BYTES,
  SecurityManager,
  SocketRateLimiter,
  type SecurityOptions,
} from './security';

const OPEN_READY_STATE = 1;
const WS_HARD_MAX_PAYLOAD_MULTIPLIER = 4;
export const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 35_000;

const HTTP_CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'";
const HTTP_PERMISSIONS_POLICY = 'camera=(self), microphone=(self), display-capture=(self)';

const POST_AUTH_TRAFFIC_TYPES = new Set<string>([
  'encrypted_message',
  'key_exchange',
  'key_confirm',
  'sas_confirm',
  'sas_reject',
  'rekey_exchange',
  'typing',
  'call_signal',
  'notify_activity',
]);

export type TrustProxyFunction = (address: string, hop: number) => boolean;
export type TrustProxyOption = boolean | string | string[] | number | TrustProxyFunction;

export interface CreateServerOptions {
  clock?: Clock;
  staticDir?: string;
  trustProxy?: TrustProxyOption;
  wsHeartbeatIntervalMs?: number;
  runtimeInfo?: RuntimeInfo;
  getRuntimeInfo?: () => RuntimeInfo;
  inactivityDurationMs?: number;
  hardTtlMs?: number;
  graceWindowMs?: number;
  joinChallengeTtlMs?: number;
  notifyActivityDebounceMs?: number;
  maxRooms?: number;
  maxWsPayloadBytes?: number;
  preAuthTimeoutMs?: number;
  maxPreAuthFailures?: number;
  postAuthMsgMax?: number;
  postAuthMsgWindowMs?: number;
  postAuthCallSignalMax?: number;
  postAuthCallSignalWindowMs?: number;
  security?: SecurityManager;
  securityOptions?: SecurityOptions;
  iceServersProvider?: () => IceServerConfig[];
  onAllRoomsClosed?: () => void;
}

interface PendingWsConnection {
  isTor: boolean;
  originHash?: string;
  previousOriginHash?: string;
  slotHeld: boolean;
}

/**
 * Resolves Fastify `trustProxy` setting from `TRUST_PROXY` (`true`, `1`, or positive hop count).
 */
export function resolveTrustProxy(env: NodeJS.ProcessEnv = process.env): boolean | number {
  const raw = env.TRUST_PROXY?.trim().toLowerCase();
  if (!raw || raw === 'false' || raw === '0') {
    return false;
  }
  if (raw === 'true' || raw === '1') {
    return true;
  }
  if (/^\d+$/.test(raw)) {
    const hops = Number.parseInt(raw, 10);
    return hops > 0 ? hops : false;
  }
  return false;
}

function toFastifyTrustProxy(
  trustProxy: TrustProxyOption,
): boolean | string | string[] | TrustProxyFunction {
  if (typeof trustProxy === 'number') {
    if (!Number.isFinite(trustProxy) || trustProxy <= 0) {
      return false;
    }
    const maxHops = Math.floor(trustProxy);
    return (_address: string, hop: number) => hop < maxHops;
  }
  return trustProxy;
}

export interface ResolveStaticDirOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  execPath?: string;
  importMetaUrl?: string;
  dirnamePath?: string;
}

export function resolveDefaultStaticDir(options: ResolveStaticDirOptions = {}): string {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const execPath = options.execPath ?? process.execPath;

  const envStaticDir = env.PULSO_STATIC_DIR?.trim();
  if (envStaticDir) {
    return resolve(cwd, envStaticDir);
  }

  let currentDir: string | undefined;
  const metaUrl =
    options.importMetaUrl !== undefined
      ? options.importMetaUrl
      : typeof import.meta !== 'undefined'
        ? import.meta.url
        : undefined;
  if (typeof metaUrl === 'string' && metaUrl.length > 0) {
    try {
      currentDir = dirname(fileURLToPath(metaUrl));
    } catch {
      currentDir = undefined;
    }
  }
  if (!currentDir) {
    const fallbackDirname =
      options.dirnamePath !== undefined
        ? options.dirnamePath
        : typeof __dirname === 'string'
          ? __dirname
          : undefined;
    if (fallbackDirname && fallbackDirname.length > 0) {
      currentDir = fallbackDirname;
    }
  }

  if (currentDir) {
    // If running from compiled server inside dist/server/
    const parentDir = resolve(currentDir, '..');
    const looksLikeSourceCheckout =
      existsSync(resolve(parentDir, 'package.json')) ||
      existsSync(resolve(parentDir, 'src'));
    if (
      !looksLikeSourceCheckout &&
      existsSync(resolve(parentDir, 'index.html')) &&
      existsSync(resolve(parentDir, 'assets'))
    ) {
      return parentDir;
    }
  }

  const execDir = dirname(execPath);
  const candidates = [
    resolve(cwd, 'dist'),
    ...(currentDir ? [resolve(currentDir, '..', 'dist')] : []),
    resolve(execDir, 'dist'),
    resolve(execDir, '..', 'Resources', 'dist'),
    resolve(execDir, 'resources', 'dist'),
  ];

  for (const candidate of candidates) {
    if (existsSync(resolve(candidate, 'index.html'))) {
      return candidate;
    }
  }

  return resolve(cwd, 'dist');
}

function isServerInternalPath(pathname: string): boolean {
  return pathname === '/server' || pathname.startsWith('/server/');
}

function isApiOrControlPath(pathname: string): boolean {
  return (
    pathname === '/ws' ||
    pathname.startsWith('/ws/') ||
    pathname === '/healthz' ||
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    isServerInternalPath(pathname)
  );
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

/**
 * Validates the WebSocket upgrade `Origin` header against `Host` or active `publicOrigin` (anti-CSWSH).
 */
export function isAllowedWsOrigin(
  headers: { origin?: string | string[]; host?: string | string[] },
  runtimeInfo?: RuntimeInfo,
): boolean {
  const originRaw = firstHeaderValue(headers.origin);
  if (originRaw === undefined) {
    return true;
  }

  const sanitizedOrigin = sanitizeHttpOrigin(originRaw);
  if (!sanitizedOrigin) {
    return false;
  }

  const hostRaw = firstHeaderValue(headers.host)?.trim().toLowerCase();
  if (hostRaw) {
    try {
      if (new URL(sanitizedOrigin).host.toLowerCase() === hostRaw) {
        return true;
      }
    } catch {
      return false;
    }
  }

  if (runtimeInfo?.tunnelActive === true) {
    const allowedTunnelOrigin = sanitizeHttpOrigin(runtimeInfo.publicOrigin);
    if (allowedTunnelOrigin && sanitizedOrigin === allowedTunnelOrigin) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves the client origin IP for anonymized rate-limit hashing.
 * Only trusts `cf-connecting-ip` (with `x-forwarded-for` first-hop fallback) when
 * a local reverse tunnel is active and the raw socket peer is loopback.
 */
export function resolveOriginIp(
  request: {
    ip?: string;
    headers?: Record<string, string | string[] | undefined>;
    raw?: { socket?: { remoteAddress?: string } };
  },
  runtimeInfo?: RuntimeInfo,
): string {
  const socketRemoteAddress = request.raw?.socket?.remoteAddress;
  if (runtimeInfo?.tunnelActive === true && isLoopbackAddress(socketRemoteAddress)) {
    const cfConnectingIp = firstHeaderValue(request.headers?.['cf-connecting-ip'])?.trim();
    if (cfConnectingIp) {
      return cfConnectingIp;
    }
    const forwardedFor = firstHeaderValue(request.headers?.['x-forwarded-for']);
    if (forwardedFor) {
      const firstHop = forwardedFor.split(',')[0]?.trim();
      if (firstHop) {
        return firstHop;
      }
    }
  }
  return request.ip || socketRemoteAddress || 'unknown';
}

function getRawMessageByteLength(rawData: Buffer | ArrayBuffer | Buffer[] | string): number {
  if (typeof rawData === 'string') {
    return Buffer.byteLength(rawData, 'utf8');
  }
  if (Buffer.isBuffer(rawData)) {
    return rawData.byteLength;
  }
  if (Array.isArray(rawData)) {
    let total = 0;
    for (const chunk of rawData) {
      total += chunk.byteLength;
    }
    return total;
  }
  if (rawData instanceof ArrayBuffer) {
    return rawData.byteLength;
  }
  return Buffer.byteLength(String(rawData), 'utf8');
}

function sendPayloadTooLargeAndClose(socket: {
  readyState: number;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}): void {
  if (socket.readyState === OPEN_READY_STATE) {
    socket.send(
      JSON.stringify({
        type: 'room_error',
        version: WS_PROTOCOL_VERSION,
        code: 'payload_too_large',
      }),
    );
    socket.close(1009, 'Payload too large');
  }
}

function resolvePositiveIntOption(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Creates a zero-trace Fastify instance serving HTTP static assets,
 * health/runtime endpoints, and the same-origin /ws WebSocket coordinator.
 */
export async function createServer(options: CreateServerOptions = {}): Promise<FastifyInstance> {
  const clock = options.clock ?? systemClock;
  const security = options.security ?? new SecurityManager(clock, options.securityOptions);
  const maxWsPayloadBytes = resolvePositiveIntOption(
    options.maxWsPayloadBytes,
    MAX_WS_PAYLOAD_BYTES,
  );
  const preAuthTimeoutMs = resolvePositiveIntOption(
    options.preAuthTimeoutMs,
    DEFAULT_PREAUTH_TIMEOUT_MS,
  );
  const maxPreAuthFailures = resolvePositiveIntOption(
    options.maxPreAuthFailures,
    DEFAULT_MAX_PREAUTH_FAILURES,
  );

  const staticRuntimeInfo: RuntimeInfo = options.runtimeInfo ?? { runtimeMode: 'normal' };
  const resolveRuntimeInfo = options.getRuntimeInfo ?? (() => staticRuntimeInfo);
  const iceServersProvider = options.iceServersProvider ?? (() => buildIceServers(process.env));
  const roomStore = new RoomStore(clock, {
    inactivityDurationMs: options.inactivityDurationMs,
    hardTtlMs: options.hardTtlMs,
    graceWindowMs: options.graceWindowMs,
    joinChallengeTtlMs: options.joinChallengeTtlMs,
    notifyActivityDebounceMs: options.notifyActivityDebounceMs,
    maxRooms: options.maxRooms,
    security,
    getRuntimeInfo: resolveRuntimeInfo,
    iceServersProvider,
    onAllRoomsClosed: options.onAllRoomsClosed,
  });
  const staticDir = options.staticDir ?? resolveDefaultStaticDir();
  const pendingWsConnections = new WeakMap<object, PendingWsConnection>();
  const trustProxy = options.trustProxy ?? resolveTrustProxy();
  const wsHeartbeatIntervalMs = resolvePositiveIntOption(
    options.wsHeartbeatIntervalMs,
    DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
  );
  const activeHeartbeats = new Set<ReturnType<typeof setInterval>>();
  const activePreAuthTimers = new Set<TimerHandle>();

  const app = Fastify({
    logger: false,
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: toFastifyTrustProxy(trustProxy),
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('Content-Security-Policy', HTTP_CSP_HEADER);
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', HTTP_PERMISSIONS_POLICY);
    return payload;
  });

  app.addHook('onResponse', async (request) => {
    const pending = pendingWsConnections.get(request.raw);
    if (!pending || !pending.slotHeld) return;
    pending.slotHeld = false;
    pendingWsConnections.delete(request.raw);
    if (pending.isTor) {
      security.releaseTorPreAuthSlot();
    } else if (pending.originHash) {
      security.releaseWsSlot(pending.originHash);
    }
  });

  app.addHook('onClose', async () => {
    for (const timer of activeHeartbeats) {
      clearInterval(timer);
    }
    activeHeartbeats.clear();
    for (const timer of activePreAuthTimers) {
      clock.clearTimeout(timer);
    }
    activePreAuthTimers.clear();
  });

  app.setErrorHandler((_error, _request, reply) => {
    return reply.code(500).send({ error: 'Internal Server Error' });
  });

  await app.register(fastifyWebsocket, {
    errorHandler: (error, socket) => {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
        sendPayloadTooLargeAndClose(socket);
        return;
      }
      socket.terminate();
    },
    options: {
      // Allow a bounded headroom above maxWsPayloadBytes so oversized frames reach
      // the message handler to emit `payload_too_large` before closing with 1009,
      // while still aborting multi-megabyte frames in the ws receiver.
      maxPayload: maxWsPayloadBytes * WS_HARD_MAX_PAYLOAD_MULTIPLIER,
    },
  });

  app.get('/healthz', async () => {
    return { ok: true };
  });

  app.get('/api/runtime', async () => {
    const runtime = sanitizeRuntimeInfo(resolveRuntimeInfo());
    if (runtime.runtimeMode === 'normal') {
      const needsIceInspection =
        runtime.turnConfigured === undefined ||
        (runtime.turnConfigured === true && runtime.turnProvider === undefined);
      const iceServers = needsIceInspection ? iceServersProvider() : null;
      if (runtime.turnConfigured === undefined && iceServers) {
        runtime.turnConfigured = hasTurnConfigured(iceServers);
      }
      if (runtime.turnConfigured === true && runtime.turnProvider === undefined && iceServers) {
        const detectedProvider = detectTurnProvider(iceServers);
        if (detectedProvider) {
          runtime.turnProvider = detectedProvider;
        }
      }
      if (runtime.turnConfigured !== true) {
        delete runtime.turnProvider;
      }
    }
    return sanitizeRuntimeInfo(runtime);
  });

  app.get(
    '/ws',
    {
      websocket: true,
      preHandler: async (request, reply) => {
        const runtimeInfo = resolveRuntimeInfo();
        if (!isAllowedWsOrigin(request.headers, runtimeInfo)) {
          return reply.code(403).send({ error: 'Forbidden' });
        }

        if (runtimeInfo.runtimeMode === 'tor') {
          if (!security.acquireTorPreAuthSlot()) {
            return reply.code(429).send({ error: 'Too Many Requests' });
          }
          pendingWsConnections.set(request.raw, {
            isTor: true,
            slotHeld: true,
          });
          return;
        }

        const { current, previous } = security.hashOriginWindow(
          resolveOriginIp(request, runtimeInfo),
        );
        if (
          !security.allowWsConnect(current, previous) ||
          !security.acquireWsSlot(current, previous)
        ) {
          return reply.code(429).send({ error: 'Too Many Requests' });
        }
        pendingWsConnections.set(request.raw, {
          isTor: false,
          originHash: current,
          previousOriginHash: previous,
          slotHeld: true,
        });
      },
    },
    (socket, request) => {
      const pending = pendingWsConnections.get(request.raw);
      pendingWsConnections.delete(request.raw);
      const isTor = pending?.isTor ?? resolveRuntimeInfo().runtimeMode === 'tor';
      const originHash = pending?.originHash;
      const previousOriginHash = pending?.previousOriginHash;
      let slotHeld = pending?.slotHeld ?? false;
      if (pending) {
        pending.slotHeld = false;
      }

      const releaseConnectionSlot = () => {
        if (!slotHeld) return;
        slotHeld = false;
        if (isTor) {
          security.releaseTorPreAuthSlot();
        } else if (originHash) {
          security.releaseWsSlot(originHash);
        }
      };

      const rateLimiter = new SocketRateLimiter(clock, {
        msgMax: options.postAuthMsgMax,
        msgWindowMs: options.postAuthMsgWindowMs,
        callSignalMax: options.postAuthCallSignalMax,
        callSignalWindowMs: options.postAuthCallSignalWindowMs,
      });

      let authenticated = false;
      let failureCount = 0;

      const preAuthTimer = clock.setTimeout(() => {
        activePreAuthTimers.delete(preAuthTimer);
        if (!authenticated && socket.readyState === OPEN_READY_STATE) {
          socket.close(1008, 'Authentication timeout');
        }
      }, preAuthTimeoutMs);
      activePreAuthTimers.add(preAuthTimer);

      const clearPreAuthTimer = () => {
        if (activePreAuthTimers.delete(preAuthTimer)) {
          clock.clearTimeout(preAuthTimer);
        }
      };

      const recordPreAuthOrProtocolFailure = () => {
        failureCount += 1;
        if (failureCount >= maxPreAuthFailures && socket.readyState === OPEN_READY_STATE) {
          socket.close(1008, 'Too many invalid messages');
        }
      };

      const session: ClientSession = {
        originHash,
        previousOriginHash,
        send(message) {
          if (socket.readyState === OPEN_READY_STATE) {
            socket.send(JSON.stringify(message));
          }
        },
        close(code?: number, reason?: string) {
          socket.close(code, reason);
        },
        onAuthenticated() {
          authenticated = true;
          clearPreAuthTimer();
          if (isTor && slotHeld) {
            slotHeld = false;
            security.releaseTorPreAuthSlot();
          }
        },
        onAuthFailure() {
          if (!authenticated) {
            recordPreAuthOrProtocolFailure();
          }
        },
      };

      socket.on('message', (rawData) => {
        if (getRawMessageByteLength(rawData) > maxWsPayloadBytes) {
          sendPayloadTooLargeAndClose(socket);
          return;
        }

        let rawParsed: unknown;
        try {
          const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
          rawParsed = JSON.parse(text);
        } catch {
          session.send({
            type: 'room_error',
            version: WS_PROTOCOL_VERSION,
            code: 'transport_error',
            message: 'Invalid WebSocket message',
          });
          recordPreAuthOrProtocolFailure();
          return;
        }

        const parsed = parseClientWsMessage(rawParsed);
        if (!parsed) {
          const hasWrongVersion =
            typeof rawParsed === 'object' &&
            rawParsed !== null &&
            !Array.isArray(rawParsed) &&
            'version' in rawParsed &&
            typeof (rawParsed as { version?: unknown }).version === 'number' &&
            (rawParsed as { version: number }).version !== WS_PROTOCOL_VERSION;
          session.send({
            type: 'room_error',
            version: WS_PROTOCOL_VERSION,
            code: 'transport_error',
            message: hasWrongVersion ? 'Unsupported protocol version' : 'Invalid WebSocket message',
          });
          recordPreAuthOrProtocolFailure();
          return;
        }

        if (authenticated && POST_AUTH_TRAFFIC_TYPES.has(parsed.type)) {
          const allowed =
            parsed.type === 'call_signal'
              ? rateLimiter.allowCallSignal()
              : rateLimiter.allowControlOrChat();
          if (!allowed) {
            session.send({
              type: 'room_error',
              version: WS_PROTOCOL_VERSION,
              code: 'rate_limited',
            });
            return;
          }
        }

        roomStore.handleMessage(session, parsed);
      });

      const heartbeatTimer = setInterval(() => {
        if (socket.readyState === OPEN_READY_STATE) {
          try {
            socket.ping();
          } catch {
            stopHeartbeat();
          }
        }
      }, wsHeartbeatIntervalMs);
      heartbeatTimer.unref?.();
      activeHeartbeats.add(heartbeatTimer);

      const stopHeartbeat = () => {
        if (activeHeartbeats.delete(heartbeatTimer)) {
          clearInterval(heartbeatTimer);
        }
      };

      const cleanupSocket = () => {
        stopHeartbeat();
        clearPreAuthTimer();
        releaseConnectionSlot();
        roomStore.handleDisconnect(session);
      };

      socket.on('close', cleanupSocket);
      socket.on('error', cleanupSocket);
    },
  );

  const hasStaticDir = existsSync(staticDir);
  const hasIndexHtml = hasStaticDir && existsSync(resolve(staticDir, 'index.html'));

  if (hasStaticDir) {
    await app.register(fastifyStatic, {
      root: staticDir,
      allowedPath: (pathName) => !isServerInternalPath(pathName),
    });
  }

  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split('?')[0] ?? '/';
    const hasExtension = Boolean(extname(pathname));
    if (request.method === 'GET' && hasIndexHtml && !isApiOrControlPath(pathname) && !hasExtension) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not Found' });
  });

  return app;
}
