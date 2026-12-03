import { describe, expect, it } from 'vitest';
import {
  applyRemoteMediaStateSignal,
  createInitialMediaSnapshot,
} from './MediaPort';
import {
  parseDecryptedCallSignalPayload,
  serializeCallSignalPayload,
} from './callSignalCodec';
import {
  extractSha256Fingerprints,
  formatCertificateSha256Fingerprint,
  normalizeSha256Fingerprint,
  validateRemoteSdpAndFingerprints,
  verifyPeerConnectionDtlsFingerprints,
} from './sdpDtlsPolicy';

const FP_A =
  'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const FP_A_LOWER = FP_A.toLowerCase();
const FP_B =
  '11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00';

function buildOfferSdp(options?: {
  sessionFingerprint?: string;
  audioFingerprint?: string;
  videoFingerprint?: string;
  extraLines?: string[];
  videoPort?: number;
}): string {
  const lines = [
    'v=0',
    'o=- 123456 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
  ];
  if (options?.sessionFingerprint) {
    lines.push(options.sessionFingerprint);
  }
  if (options?.extraLines) {
    lines.push(...options.extraLines);
  }
  lines.push('m=audio 9 UDP/TLS/RTP/SAVPF 111');
  lines.push('c=IN IP4 0.0.0.0');
  if (options?.audioFingerprint) {
    lines.push(options.audioFingerprint);
  }
  lines.push(`m=video ${options?.videoPort ?? 9} UDP/TLS/RTP/SAVPF 96`);
  lines.push('c=IN IP4 0.0.0.0');
  if (options?.videoFingerprint) {
    lines.push(options.videoFingerprint);
  }
  return `${lines.join('\r\n')}\r\n`;
}

describe('sdpDtlsPolicy — RFC 8122 & RFC 8827 strict SDP validation', () => {
  it('extracts and normalizes sha-256 fingerprints across session and m= sections', () => {
    expect(normalizeSha256Fingerprint(FP_A_LOWER)).toBe(FP_A);
    expect(normalizeSha256Fingerprint('invalid')).toBeNull();

    const sdpSessionLevel = buildOfferSdp({
      sessionFingerprint: `a=fingerprint:SHA-256 ${FP_A_LOWER}`,
    });
    expect(extractSha256Fingerprints(sdpSessionLevel)).toEqual({
      ok: true,
      fingerprints: [FP_A],
    });

    const sdpMediaLevel = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      `a=fingerprint:sha-256 ${FP_B.toLowerCase()}`,
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      `a=fingerprint:sha-256 ${FP_A_LOWER}`,
      // Port 0 rejected/inactive media section does not require a fingerprint
      'm=application 0 UDP/DTLS/SCTP webrtc-datachannel',
    ].join('\n');
    expect(extractSha256Fingerprints(sdpMediaLevel)).toEqual({
      ok: true,
      fingerprints: [FP_B, FP_A],
    });
  });

  it('rejects empty SDP, SDES (a=crypto:), weak hashes (md5/sha-1), unsupported algorithms, malformed values, and missing fingerprints', () => {
    expect(extractSha256Fingerprints('   ')).toEqual({
      ok: false,
      reason: 'empty_sdp',
    });

    expect(
      extractSha256Fingerprints(
        buildOfferSdp({
          sessionFingerprint: `a=fingerprint:sha-256 ${FP_A}`,
          extraLines: ['a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:d0RmdmcmVCspeEc3QGZiNWpVLFJhQX1cfHAwJSoj'],
        }),
      ),
    ).toEqual({
      ok: false,
      reason: 'sdes_forbidden',
    });

    expect(
      extractSha256Fingerprints(
        buildOfferSdp({
          sessionFingerprint: 'a=fingerprint:sha-1 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33',
        }),
      ),
    ).toEqual({
      ok: false,
      reason: 'weak_fingerprint_algorithm',
    });

    // Reject weak md5 even when sha-256 is also present (anti-downgrade)
    expect(
      extractSha256Fingerprints(
        buildOfferSdp({
          sessionFingerprint: `a=fingerprint:sha-256 ${FP_A}`,
          extraLines: ['a=fingerprint:md5 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF'],
        }),
      ),
    ).toEqual({
      ok: false,
      reason: 'weak_fingerprint_algorithm',
    });

    expect(
      extractSha256Fingerprints(
        buildOfferSdp({
          sessionFingerprint: `a=fingerprint:sha-512 ${FP_A}`,
        }),
      ),
    ).toEqual({
      ok: false,
      reason: 'unsupported_fingerprint_algorithm',
    });

    expect(
      extractSha256Fingerprints(
        buildOfferSdp({
          sessionFingerprint: 'a=fingerprint:sha-256 AA:BB:CC',
        }),
      ),
    ).toEqual({
      ok: false,
      reason: 'malformed_fingerprint',
    });

    expect(extractSha256Fingerprints(buildOfferSdp())).toEqual({
      ok: false,
      reason: 'missing_sha256_fingerprint',
    });

    // Audio has fingerprint, video (port 9) has none, no session-level fingerprint
    expect(
      extractSha256Fingerprints(
        buildOfferSdp({
          audioFingerprint: `a=fingerprint:sha-256 ${FP_A}`,
        }),
      ),
    ).toEqual({
      ok: false,
      reason: 'media_section_missing_fingerprint',
    });
  });

  it('validates remote SDP against authenticated dtlsFingerprints exact set and expected SDP type', () => {
    const offerSdp = buildOfferSdp({ sessionFingerprint: `a=fingerprint:sha-256 ${FP_A}` });

    expect(
      validateRemoteSdpAndFingerprints(
        { type: 'offer', sdp: offerSdp },
        'offer',
        [FP_A_LOWER],
      ),
    ).toEqual({
      ok: true,
      fingerprints: [FP_A],
    });

    expect(
      validateRemoteSdpAndFingerprints(
        { type: 'answer', sdp: offerSdp },
        'offer',
        [FP_A],
      ),
    ).toEqual({ ok: false, reason: 'sdp_type_mismatch' });

    expect(
      validateRemoteSdpAndFingerprints(
        { type: 'offer', sdp: offerSdp },
        'offer',
        undefined,
      ),
    ).toEqual({ ok: false, reason: 'missing_authenticated_fingerprints' });

    expect(
      validateRemoteSdpAndFingerprints(
        { type: 'offer', sdp: offerSdp },
        'offer',
        [FP_B],
      ),
    ).toEqual({ ok: false, reason: 'fingerprint_set_mismatch' });

    expect(
      validateRemoteSdpAndFingerprints(
        { type: 'offer', sdp: offerSdp },
        'offer',
        [FP_A, FP_B],
      ),
    ).toEqual({ ok: false, reason: 'fingerprint_set_mismatch' });
  });
});

describe('sdpDtlsPolicy — runtime certificate verification', () => {
  it('computes SHA-256 DER fingerprint and verifies both RTCDtlsTransport.getRemoteCertificates() and pc.getStats()', async () => {
    const certDer = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const expectedFp = await formatCertificateSha256Fingerprint(certDer);
    expect(normalizeSha256Fingerprint(expectedFp)).toBe(expectedFp);

    const localDer = new Uint8Array([9, 10, 11, 12]);
    const localFp = await formatCertificateSha256Fingerprint(localDer.buffer);

    const fakePc = {
      connectionState: 'connected' as RTCPeerConnectionState,
      getSenders: () => [
        {
          transport: {
            state: 'connected' as RTCDtlsTransportState,
            getRemoteCertificates: () => [certDer.buffer],
          },
        },
      ],
      getReceivers: () => [],
      getStats: async () =>
        new Map<string, Record<string, unknown>>([
          [
            'T01',
            {
              type: 'transport',
              remoteCertificateId: 'CERT_REMOTE',
              localCertificateId: 'CERT_LOCAL',
            },
          ],
          [
            'CERT_REMOTE',
            {
              type: 'certificate',
              fingerprintAlgorithm: 'sha-256',
              fingerprint: expectedFp.toLowerCase(),
            },
          ],
          [
            'CERT_LOCAL',
            {
              type: 'certificate',
              fingerprintAlgorithm: 'sha-256',
              fingerprint: localFp,
            },
          ],
        ]) as unknown as RTCStatsReport,
    };

    await expect(
      verifyPeerConnectionDtlsFingerprints(
        fakePc,
        new Set([expectedFp]),
        new Set([localFp]),
      ),
    ).resolves.toEqual({ ok: true, verifiedCount: 2 });

    // Firefox-style environment without getRemoteCertificates relies cleanly on getStats
    const firefoxLikePc = {
      connectionState: 'connected' as RTCPeerConnectionState,
      getSenders: () => [
        {
          transport: {
            state: 'connected' as RTCDtlsTransportState,
          },
        },
      ],
      getReceivers: () => [],
      getStats: fakePc.getStats,
    };
    await expect(
      verifyPeerConnectionDtlsFingerprints(firefoxLikePc, new Set([expectedFp])),
    ).resolves.toEqual({ ok: true, verifiedCount: 1 });
  });

  it('fails closed on getRemoteCertificates mismatch, getStats mismatch, non-sha-256 algorithm, or missing connected certs', async () => {
    const certDer = new Uint8Array([1, 2, 3, 4]);
    const attackerDer = new Uint8Array([9, 9, 9, 9]);
    const expectedFp = await formatCertificateSha256Fingerprint(certDer);

    // 1. Leaf certificate mismatch in getRemoteCertificates()
    await expect(
      verifyPeerConnectionDtlsFingerprints(
        {
          connectionState: 'connected',
          getSenders: () => [
            {
              transport: {
                state: 'connected',
                getRemoteCertificates: () => [attackerDer.buffer],
              },
            },
          ],
          getReceivers: () => [],
        },
        new Set([expectedFp]),
      ),
    ).resolves.toEqual({ ok: false, reason: 'dtls_remote_certificate_mismatch' });

    // 2. Weak fingerprintAlgorithm in RTCCertificateStats
    await expect(
      verifyPeerConnectionDtlsFingerprints(
        {
          connectionState: 'connected',
          getSenders: () => [],
          getReceivers: () => [],
          getStats: async () =>
            new Map<string, Record<string, unknown>>([
              ['T01', { type: 'transport', remoteCertificateId: 'CERT_REMOTE' }],
              [
                'CERT_REMOTE',
                {
                  type: 'certificate',
                  fingerprintAlgorithm: 'sha-1',
                  fingerprint: expectedFp,
                },
              ],
            ]) as unknown as RTCStatsReport,
        },
        new Set([expectedFp]),
      ),
    ).resolves.toEqual({ ok: false, reason: 'dtls_stats_weak_algorithm' });

    // 3. Fingerprint mismatch in RTCCertificateStats
    await expect(
      verifyPeerConnectionDtlsFingerprints(
        {
          connectionState: 'connected',
          getSenders: () => [],
          getReceivers: () => [],
          getStats: async () =>
            new Map<string, Record<string, unknown>>([
              ['T01', { type: 'transport', remoteCertificateId: 'CERT_REMOTE' }],
              [
                'CERT_REMOTE',
                {
                  type: 'certificate',
                  fingerprintAlgorithm: 'sha-256',
                  fingerprint: FP_B,
                },
              ],
            ]) as unknown as RTCStatsReport,
        },
        new Set([expectedFp]),
      ),
    ).resolves.toEqual({ ok: false, reason: 'dtls_stats_remote_fingerprint_mismatch' });

    // 4. Connected PeerConnection with zero verifiable remote certificates fails closed
    await expect(
      verifyPeerConnectionDtlsFingerprints(
        {
          connectionState: 'connected',
          getSenders: () => [],
          getReceivers: () => [],
          getStats: async () => new Map() as unknown as RTCStatsReport,
        },
        new Set([expectedFp]),
      ),
    ).resolves.toEqual({ ok: false, reason: 'dtls_missing_remote_certificate' });
  });
});

describe('callSignalCodec', () => {
  it('round-trips all call signal types and stamps authoritative senderId', () => {
    const offerJson = serializeCallSignalPayload({
      type: 'offer',
      fromId: 'ignored-local-id',
      callId: 'call-uuid-1',
      dtlsFingerprints: [FP_A_LOWER],
      payload: { type: 'offer', sdp: 'v=0' },
    });
    expect(parseDecryptedCallSignalPayload(offerJson, 'auth-sender-1')).toEqual({
      type: 'offer',
      fromId: 'auth-sender-1',
      callId: 'call-uuid-1',
      dtlsFingerprints: [FP_A],
      payload: { type: 'offer', sdp: 'v=0' },
    });

    const hangupJson = serializeCallSignalPayload({
      type: 'hangup',
      fromId: 'ignored',
      callId: 'call-uuid-1',
    });
    expect(parseDecryptedCallSignalPayload(hangupJson, 'auth-sender-2')).toEqual({
      type: 'hangup',
      fromId: 'auth-sender-2',
      callId: 'call-uuid-1',
    });
  });

  it('rejects malformed payloads, unknown keys, missing dtlsFingerprints on offer/answer, and invalid types', () => {
    expect(parseDecryptedCallSignalPayload('{bad json', 'p1')).toBeNull();
    expect(
      parseDecryptedCallSignalPayload(
        JSON.stringify({ signalType: 'hangup', extra: 'boom' }),
        'p1',
      ),
    ).toBeNull();
    expect(
      parseDecryptedCallSignalPayload(
        JSON.stringify({ signalType: 'offer', callId: 'c1', payload: { type: 'offer', sdp: 'v=0' } }),
        'p1',
      ),
    ).toBeNull();
    expect(
      parseDecryptedCallSignalPayload(
        JSON.stringify({
          signalType: 'answer',
          callId: 'c1',
          dtlsFingerprints: ['not-a-fingerprint'],
          payload: { type: 'answer', sdp: 'v=0' },
        }),
        'p1',
      ),
    ).toBeNull();
  });
});

describe('applyRemoteMediaStateSignal safe boolean coercion', () => {
  it('strictly coerces non-boolean media_state fields using === true', () => {
    const base = createInitialMediaSnapshot();

    // Non-boolean truthy strings/numbers/objects must NOT enable inCall or screenSharing
    const coercedFalse = applyRemoteMediaStateSignal(base, {
      type: 'media_state',
      fromId: 'peer-1',
      payload: {
        inCall: 'true',
        micEnabled: 1,
        cameraEnabled: 'false',
        screenSharing: { injected: true },
      },
    });
    expect(coercedFalse?.patch).toEqual({
      remoteInCall: false,
      remoteMicMuted: false,
      remoteCameraOff: false,
      remoteScreenSharing: false,
      remoteStream: null,
    });

    // Valid inCall: true with string 'false' for mic/camera/screenSharing
    const activeCoerced = applyRemoteMediaStateSignal(base, {
      type: 'media_state',
      fromId: 'peer-1',
      payload: {
        inCall: true,
        micEnabled: 'false',
        cameraEnabled: 0,
        screenSharing: 'yes',
      },
    });
    expect(activeCoerced?.patch).toEqual({
      remoteInCall: true,
      remoteMicMuted: true,
      remoteCameraOff: true,
      remoteScreenSharing: false,
    });
    expect(typeof activeCoerced?.patch.remoteScreenSharing).toBe('boolean');

    // Array payload is rejected cleanly
    expect(
      applyRemoteMediaStateSignal(base, {
        type: 'media_state',
        fromId: 'peer-1',
        payload: [],
      }),
    ).toBeNull();
  });
});
