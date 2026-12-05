const SHA256_FINGERPRINT_REGEX = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31}$/;
const WEAK_FINGERPRINT_ALGORITHMS = new Set(['md2', 'md4', 'md5', 'sha-1', 'sha1']);

export type SdpPolicyFailureReason =
  | 'empty_sdp'
  | 'sdes_forbidden'
  | 'weak_fingerprint_algorithm'
  | 'unsupported_fingerprint_algorithm'
  | 'malformed_fingerprint'
  | 'missing_sha256_fingerprint'
  | 'media_section_missing_fingerprint'
  | 'sdp_type_mismatch'
  | 'missing_authenticated_fingerprints'
  | 'fingerprint_set_mismatch';

export type SdpFingerprintResult =
  | { ok: true; fingerprints: string[] }
  | { ok: false; reason: SdpPolicyFailureReason };

export type DtlsRuntimeVerificationFailureReason =
  | 'dtls_no_expected_fingerprints'
  | 'dtls_remote_certificate_mismatch'
  | 'dtls_stats_missing_remote_certificate'
  | 'dtls_stats_missing_local_certificate'
  | 'dtls_stats_weak_algorithm'
  | 'dtls_stats_remote_fingerprint_mismatch'
  | 'dtls_stats_local_fingerprint_mismatch'
  | 'dtls_missing_remote_certificate';

export type DtlsRuntimeVerificationResult =
  | { ok: true; verifiedCount: number }
  | { ok: false; reason: DtlsRuntimeVerificationFailureReason };

export interface DtlsTransportLike {
  state?: RTCDtlsTransportState;
  getRemoteCertificates?: () => ArrayBuffer[];
  addEventListener?: (type: string, listener: () => void) => void;
  onstatechange?: (() => void) | null;
}

export interface PeerConnectionDtlsLike {
  connectionState?: RTCPeerConnectionState;
  getSenders?: () => ReadonlyArray<{ transport?: DtlsTransportLike | null }>;
  getReceivers?: () => ReadonlyArray<{ transport?: DtlsTransportLike | null }>;
  getTransceivers?: () => ReadonlyArray<{
    sender?: { transport?: DtlsTransportLike | null } | null;
    receiver?: { transport?: DtlsTransportLike | null } | null;
  }>;
  getStats?: () => Promise<RTCStatsReport>;
}

/**
 * Normalizes a SHA-256 fingerprint string (32 colon-separated hex octets) to uppercase.
 * Returns `null` if malformed.
 */
export function normalizeSha256Fingerprint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SHA256_FINGERPRINT_REGEX.test(trimmed)) return null;
  return trimmed.toUpperCase();
}

function parseMediaPort(mediaLine: string): number | null {
  const parts = mediaLine.slice(2).trim().split(/\s+/);
  if (parts.length < 2) return null;
  const port = Number(parts[1]);
  return Number.isInteger(port) ? port : null;
}

/**
 * Parses an SDP string and enforces RFC 8122 + RFC 8827 DTLS-SRTP policy:
 * - Forbids SDES (`a=crypto:`)
 * - Rejects weak (`md5`, `sha-1`) or non-`sha-256` fingerprint algorithms
 * - Requires at least one valid `a=fingerprint:sha-256` covering session or every active `m=` section
 */
export function extractSha256Fingerprints(sdp: string): SdpFingerprintResult {
  if (typeof sdp !== 'string' || sdp.trim().length === 0) {
    return { ok: false, reason: 'empty_sdp' };
  }

  const lines = sdp.split(/\r?\n/);
  const uniqueFingerprints = new Set<string>();
  let inMediaSection = false;
  let sessionHasFingerprint = false;
  let activeMediaSections = 0;
  let currentMediaActive = false;
  let currentMediaHasFingerprint = false;
  let mediaMissingFingerprint = false;

  const finalizeMediaSection = () => {
    if (inMediaSection && currentMediaActive && !currentMediaHasFingerprint) {
      mediaMissingFingerprint = true;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('m=')) {
      finalizeMediaSection();
      inMediaSection = true;
      const port = parseMediaPort(line);
      currentMediaActive = port === null || port > 0;
      if (currentMediaActive) {
        activeMediaSections += 1;
      }
      currentMediaHasFingerprint = false;
      continue;
    }

    if (line.toLowerCase().startsWith('a=crypto:')) {
      return { ok: false, reason: 'sdes_forbidden' };
    }

    if (line.toLowerCase().startsWith('a=fingerprint:')) {
      const rest = line.slice('a=fingerprint:'.length).trim();
      const spaceIdx = rest.search(/\s+/);
      if (spaceIdx === -1) {
        return { ok: false, reason: 'malformed_fingerprint' };
      }
      const algorithm = rest.slice(0, spaceIdx).toLowerCase();
      const rawHash = rest.slice(spaceIdx).trim();

      if (WEAK_FINGERPRINT_ALGORITHMS.has(algorithm)) {
        return { ok: false, reason: 'weak_fingerprint_algorithm' };
      }
      if (algorithm !== 'sha-256') {
        return { ok: false, reason: 'unsupported_fingerprint_algorithm' };
      }

      const normalized = normalizeSha256Fingerprint(rawHash);
      if (!normalized) {
        return { ok: false, reason: 'malformed_fingerprint' };
      }

      uniqueFingerprints.add(normalized);
      if (inMediaSection) {
        currentMediaHasFingerprint = true;
      } else {
        sessionHasFingerprint = true;
      }
    }
  }

  finalizeMediaSection();

  if (uniqueFingerprints.size === 0) {
    return { ok: false, reason: 'missing_sha256_fingerprint' };
  }

  if (!sessionHasFingerprint && activeMediaSections > 0 && mediaMissingFingerprint) {
    return { ok: false, reason: 'media_section_missing_fingerprint' };
  }

  return { ok: true, fingerprints: [...uniqueFingerprints] };
}

function toNormalizedFingerprintSet(fingerprints: ReadonlyArray<string>): Set<string> | null {
  const result = new Set<string>();
  for (const fp of fingerprints) {
    const normalized = normalizeSha256Fingerprint(fp);
    if (!normalized) return null;
    result.add(normalized);
  }
  return result;
}

/**
 * Checks whether two fingerprint lists represent the exact same non-empty normalized SHA-256 set.
 */
export function fingerprintsMatchExactSet(
  sdpFingerprints: ReadonlyArray<string>,
  authenticatedFingerprints: ReadonlyArray<string>,
): boolean {
  if (sdpFingerprints.length === 0 || authenticatedFingerprints.length === 0) {
    return false;
  }
  const sdpSet = toNormalizedFingerprintSet(sdpFingerprints);
  const authSet = toNormalizedFingerprintSet(authenticatedFingerprints);
  if (!sdpSet || !authSet || sdpSet.size !== authSet.size) return false;

  for (const fp of sdpSet) {
    if (!authSet.has(fp)) return false;
  }
  return true;
}

/**
 * Validates an incoming remote SDP description against RFC 8122/8827 policy and
 * verifies exact equivalence with the E2EE-authenticated `dtlsFingerprints` list.
 */
export function validateRemoteSdpAndFingerprints(
  description: RTCSessionDescriptionInit,
  expectedType: 'offer' | 'answer',
  authenticatedFingerprints: ReadonlyArray<string> | undefined,
): SdpFingerprintResult {
  if (!description || description.type !== expectedType) {
    return { ok: false, reason: 'sdp_type_mismatch' };
  }
  if (!Array.isArray(authenticatedFingerprints) || authenticatedFingerprints.length === 0) {
    return { ok: false, reason: 'missing_authenticated_fingerprints' };
  }

  const extracted = extractSha256Fingerprints(description.sdp ?? '');
  if (!extracted.ok) {
    return extracted;
  }

  if (!fingerprintsMatchExactSet(extracted.fingerprints, authenticatedFingerprints)) {
    return { ok: false, reason: 'fingerprint_set_mismatch' };
  }

  return extracted;
}

function toNativeUint8Array(data: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
  const view =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  // Copy into a current-realm Uint8Array so subtle.digest works across jsdom/Node realms.
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

/**
 * Computes the uppercase colon-separated SHA-256 fingerprint of a DER-encoded X.509 certificate.
 */
export async function formatCertificateSha256Fingerprint(
  derBytes: ArrayBuffer | ArrayBufferView,
): Promise<string> {
  const nativeBytes = toNativeUint8Array(derBytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', nativeBytes);
  const bytes = new Uint8Array(digest);
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':');
}

export function collectDtlsTransports(pc: PeerConnectionDtlsLike): DtlsTransportLike[] {
  const transports = new Set<DtlsTransportLike>();
  for (const sender of pc.getSenders?.() ?? []) {
    if (sender.transport) transports.add(sender.transport);
  }
  for (const receiver of pc.getReceivers?.() ?? []) {
    if (receiver.transport) transports.add(receiver.transport);
  }
  for (const transceiver of pc.getTransceivers?.() ?? []) {
    if (transceiver.sender?.transport) transports.add(transceiver.sender.transport);
    if (transceiver.receiver?.transport) transports.add(transceiver.receiver.transport);
  }
  return [...transports];
}

function verifyStatsCertificate(
  stats: RTCStatsReport,
  certificateId: string,
  expectedFingerprints: ReadonlySet<string>,
  missingReason: DtlsRuntimeVerificationFailureReason,
  mismatchReason: DtlsRuntimeVerificationFailureReason,
): DtlsRuntimeVerificationFailureReason | null {
  const certStats = stats.get(certificateId) as
    | { fingerprintAlgorithm?: unknown; fingerprint?: unknown }
    | undefined;
  if (!certStats) {
    return missingReason;
  }
  const algorithm =
    typeof certStats.fingerprintAlgorithm === 'string'
      ? certStats.fingerprintAlgorithm.toLowerCase()
      : '';
  if (algorithm !== 'sha-256') {
    return 'dtls_stats_weak_algorithm';
  }
  const normalized = normalizeSha256Fingerprint(certStats.fingerprint);
  if (!normalized || !expectedFingerprints.has(normalized)) {
    return mismatchReason;
  }
  return null;
}

/**
 * Actively verifies negotiated DTLS certificates in runtime via:
 * 1) `RTCDtlsTransport.getRemoteCertificates()` leaf cert SHA-256 digest
 * 2) `pc.getStats()` (`RTCTransportStats.remoteCertificateId` -> `RTCCertificateStats`)
 * Fails closed on any mismatch, weak algorithm, or missing cert once connected.
 */
export async function verifyPeerConnectionDtlsFingerprints(
  pc: PeerConnectionDtlsLike,
  expectedRemoteFingerprints: ReadonlySet<string>,
  expectedLocalFingerprints?: ReadonlySet<string>,
): Promise<DtlsRuntimeVerificationResult> {
  if (expectedRemoteFingerprints.size === 0) {
    return { ok: false, reason: 'dtls_no_expected_fingerprints' };
  }

  let verifiedRemoteCount = 0;

  for (const transport of collectDtlsTransports(pc)) {
    if (typeof transport.getRemoteCertificates !== 'function') continue;
    const certs = transport.getRemoteCertificates();
    if (!Array.isArray(certs) || certs.length === 0) continue;

    const leafFingerprint = await formatCertificateSha256Fingerprint(certs[0]);
    if (!expectedRemoteFingerprints.has(leafFingerprint)) {
      return { ok: false, reason: 'dtls_remote_certificate_mismatch' };
    }
    verifiedRemoteCount += 1;
  }

  if (typeof pc.getStats === 'function') {
    const stats = await pc.getStats();
    for (const report of stats.values()) {
      if (!report || report.type !== 'transport') continue;
      const transportStats = report as unknown as {
        remoteCertificateId?: unknown;
        localCertificateId?: unknown;
      };

      if (typeof transportStats.remoteCertificateId === 'string') {
        const failure = verifyStatsCertificate(
          stats,
          transportStats.remoteCertificateId,
          expectedRemoteFingerprints,
          'dtls_stats_missing_remote_certificate',
          'dtls_stats_remote_fingerprint_mismatch',
        );
        if (failure) {
          return { ok: false, reason: failure };
        }
        verifiedRemoteCount += 1;
      }

      if (
        expectedLocalFingerprints &&
        expectedLocalFingerprints.size > 0 &&
        typeof transportStats.localCertificateId === 'string'
      ) {
        const localFailure = verifyStatsCertificate(
          stats,
          transportStats.localCertificateId,
          expectedLocalFingerprints,
          'dtls_stats_missing_local_certificate',
          'dtls_stats_local_fingerprint_mismatch',
        );
        if (localFailure) {
          return { ok: false, reason: localFailure };
        }
      }
    }
  }

  if (pc.connectionState === 'connected' && verifiedRemoteCount === 0) {
    return { ok: false, reason: 'dtls_missing_remote_certificate' };
  }

  return { ok: true, verifiedCount: verifiedRemoteCount };
}
