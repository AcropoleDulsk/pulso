// @vitest-environment node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ptBr } from '../src/i18n/locales/pt-br';

const ROOT_DIR = path.resolve(__dirname, '..');
const DOCS_DIR = path.resolve(ROOT_DIR, 'docs');
const GUIDES_DIR = path.resolve(DOCS_DIR, 'guides');
const LOCALES = ['pt-br', 'en', 'es', 'zh-CN'] as const;
type Locale = (typeof LOCALES)[number];

const EXPECTED_GUIDE_FILES = [
  'README.md',
  'host-quickstart.md',
  'verification-offline-bridges.md',
  'operator-server.md',
] as const;

function collectMarkdownFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectMarkdownFiles(full, acc);
    } else if (st.isFile() && entry.endsWith('.md')) {
      acc.push(full);
    }
  }
  return acc.sort();
}

function stripContextualGlossaryAllowlist(text: string): string {
  return text
    .replace(/\bcanal\s+(?:independente|confiável|seguro|externo|secundário)\b/gi, ' ')
    .replace(/\bsem\s+histórico\b/gi, ' ')
    .replace(
      /\bchaves?\s+públicas?\s+(?:`[^`\n]+`|PGP|ECDH|de\s+release|oficial|do\s+projeto|já\s+importada)/gi,
      ' ',
    )
    .replace(
      /\bimpress(?:ão|ões)\s+digita(?:l|is)\s+(?:`[^`\n]+`|(?:SHA-256|PGP|DTLS)\b)/gi,
      ' ',
    );
}

function stripNonProseForGlossary(markdown: string): string {
  const withoutBlocks = markdown.replace(/```[\s\S]*?```/g, ' ');
  const allowlisted = stripContextualGlossaryAllowlist(withoutBlocks);
  return allowlisted
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ');
}

function stripFencedCodeAndInlineCode(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '');
}

function extractRelativeMarkdownLinks(markdown: string): string[] {
  const cleaned = stripFencedCodeAndInlineCode(markdown);
  const links: string[] = [];
  const regex = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of cleaned.matchAll(regex)) {
    const rawTarget = match[1].trim().replace(/^<|>$/g, '');
    if (
      !rawTarget ||
      rawTarget.startsWith('#') ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)
    ) {
      continue;
    }
    const withoutTitle = rawTarget.split(/\s+/)[0];
    const cleanPath = withoutTitle.split('#')[0].split('?')[0];
    if (cleanPath) {
      links.push(cleanPath);
    }
  }
  return links;
}

function readGuide(locale: Locale, fileName: (typeof EXPECTED_GUIDE_FILES)[number]): string {
  return readFileSync(path.join(GUIDES_DIR, locale, fileName), 'utf8');
}

const ROOT_README_FILES = [
  'README.md',
  'README.pt-BR.md',
  'README.es.md',
  'README.zh-CN.md',
] as const;

function extractRelativeAssetAndMarkdownLinks(markdown: string): string[] {
  const links = extractRelativeMarkdownLinks(markdown);
  const cleaned = stripFencedCodeAndInlineCode(markdown);
  const srcRegex = /\b(?:src|href)=["']([^"']+)["']/gi;
  for (const match of cleaned.matchAll(srcRegex)) {
    const rawTarget = match[1].trim();
    if (
      !rawTarget ||
      rawTarget.startsWith('#') ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)
    ) {
      continue;
    }
    const cleanPath = rawTarget.split('#')[0].split('?')[0];
    if (cleanPath) {
      links.push(cleanPath);
    }
  }
  return links;
}

describe('PULSO documentation structure and links', () => {
  it('provides matching guide files across all 4 locales (pt-br, en, es, zh-CN)', () => {
    expect(existsSync(path.join(GUIDES_DIR, 'README.md'))).toBe(true);

    for (const locale of LOCALES) {
      const localeDir = path.join(GUIDES_DIR, locale);
      expect(existsSync(localeDir), `Missing locale directory: ${locale}`).toBe(true);
      const files = readdirSync(localeDir)
        .filter((name) => name.endsWith('.md'))
        .sort();
      expect(files, `Guide file mismatch for locale ${locale}`).toEqual(
        [...EXPECTED_GUIDE_FILES].sort(),
      );
    }
  });

  it('provides open-source root READMEs in all 4 languages with valid cross-links, logo, and startup commands', () => {
    const brokenLinks: string[] = [];

    for (const fileName of ROOT_README_FILES) {
      const fullPath = path.join(ROOT_DIR, fileName);
      expect(existsSync(fullPath), `Missing root README: ${fileName}`).toBe(true);

      const content = readFileSync(fullPath, 'utf8');
      expect(content, `${fileName}: missing gugaucb/pulso link`).toContain('gugaucb/pulso');
      expect(content, `${fileName}: missing logo asset`).toContain('./docs/design/pulso-logo.jpg');
      expect(content, `${fileName}: missing npm run dev`).toContain('npm run dev');
      expect(content, `${fileName}: missing npm run start:tor`).toContain('npm run start:tor');
      expect(content, `${fileName}: missing docker compose`).toContain('docker compose');
      expect(content, `${fileName}: missing LICENSE link`).toContain('./LICENSE');

      for (const peerFile of ROOT_README_FILES) {
        if (peerFile !== fileName) {
          expect(content, `${fileName}: missing language switcher link to ${peerFile}`).toContain(
            `./${peerFile}`,
          );
        }
      }

      for (const link of extractRelativeAssetAndMarkdownLinks(content)) {
        const resolved = path.resolve(ROOT_DIR, link);
        if (!existsSync(resolved)) {
          brokenLinks.push(`${fileName} -> ${link}`);
        }
      }
    }

    expect(brokenLinks, `Broken root README links found:\n${brokenLinks.join('\n')}`).toEqual([]);
  });

  it('resolves every relative markdown link under docs/ to an existing file in the repository', () => {
    const markdownFiles = collectMarkdownFiles(DOCS_DIR);
    expect(markdownFiles.length).toBeGreaterThan(0);

    const brokenLinks: string[] = [];
    for (const filePath of markdownFiles) {
      const content = readFileSync(filePath, 'utf8');
      const links = extractRelativeMarkdownLinks(content);
      for (const link of links) {
        const resolved = path.resolve(path.dirname(filePath), link);
        if (!existsSync(resolved)) {
          const relSource = path.relative(ROOT_DIR, filePath);
          brokenLinks.push(`${relSource} -> ${link}`);
        }
      }
    }

    expect(brokenLinks, `Broken markdown links found:\n${brokenLinks.join('\n')}`).toEqual([]);
  });
});

interface GlossaryEntry {
  term: string;
  avoided: string[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseGlossary(markdown: string): GlossaryEntry[] {
  const entries: GlossaryEntry[] = [];
  const regex = /\*\*([^*]+)\*\*:\s*\r?\n[^\r\n]+\r?\n_Avoid_:\s*([^\r\n]+)/g;
  for (const match of markdown.matchAll(regex)) {
    const term = match[1].trim();
    const avoided = match[2]
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    entries.push({ term, avoided });
  }
  return entries;
}

function buildAvoidedTermPattern(rawTerm: string): { label: string; regex: RegExp } {
  const normalized = rawTerm.trim().toLowerCase();
  const specialPatterns: Record<string, { label: string; regex: RegExp }> = {
    mensagem: {
      label: 'bare mensagem/mensagens (without Efêmera)',
      regex: /\bmensagens?\b(?!\s+efêmeras?\b)/gi,
    },
    canal: { label: 'canal/canais', regex: /\bcan(?:al|ais)\b/gi },
    reunião: { label: 'reunião/reuniões', regex: /\breuni(?:ão|ões)\b/gi },
    usuário: { label: 'usuário(s)/usuária(s)', regex: /\busuári[oa]s?\b/gi },
    nó: { label: 'nó(s)', regex: /\bnós?\b/gi },
    criador: { label: 'criador(es)', regex: /\bcriador(?:es)?\b/gi },
    receptor: { label: 'receptor(es)', regex: /\breceptor(?:es)?\b/gi },
    provedor: { label: 'provedor(es)', regex: /\bprovedor(?:es)?\b/gi },
  };
  if (specialPatterns[normalized]) {
    return specialPatterns[normalized];
  }
  if (normalized.includes(' ')) {
    return {
      label: rawTerm.trim(),
      regex: new RegExp(`\\b${escapeRegExp(normalized)}\\b`, 'gi'),
    };
  }
  return {
    label: `${rawTerm.trim()}(s)`,
    regex: new RegExp(`\\b${escapeRegExp(normalized)}s?\\b`, 'gi'),
  };
}

function findGlossaryViolations(
  sourceLabel: string,
  prose: string,
  patterns: Array<{ label: string; regex: RegExp }>,
): string[] {
  const violations: string[] = [];
  for (const { label, regex } of patterns) {
    regex.lastIndex = 0;
    const matches = [...prose.matchAll(regex)].map((m) => m[0]);
    if (matches.length > 0) {
      violations.push(`${sourceLabel}: found avoided '${label}' (${matches.slice(0, 3).join(', ')})`);
    }
  }
  return violations;
}

function collectDictionaryStrings(
  obj: unknown,
  prefix = 'ptBr',
  acc: Array<{ key: string; text: string }> = [],
): Array<{ key: string; text: string }> {
  if (typeof obj === 'string') {
    acc.push({ key: prefix, text: obj });
    return acc;
  }
  if (typeof obj === 'function') {
    const leaf = prefix.split('.').pop() ?? '';
    if (leaf === 'peopleOnline') {
      acc.push({ key: `${prefix}(1)`, text: String(obj(1)) });
      acc.push({ key: `${prefix}(2)`, text: String(obj(2)) });
    } else {
      acc.push({ key: `${prefix}("Alice")`, text: String(obj('Alice')) });
    }
    return acc;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'localeCode' || k === 'localeName') continue;
      collectDictionaryStrings(v, `${prefix}.${k}`, acc);
    }
  }
  return acc;
}

describe('PULSO pt-br GLOSSARY.md compliance', () => {
  const glossaryEntries = parseGlossary(readFileSync(path.join(ROOT_DIR, 'GLOSSARY.md'), 'utf8'));
  const avoidedPatterns = glossaryEntries.flatMap((entry) =>
    entry.avoided.map((avoidedTerm) => buildAvoidedTermPattern(avoidedTerm)),
  );

  it('parses all canonical terms and avoided synonyms dynamically from GLOSSARY.md', () => {
    expect(glossaryEntries.length).toBeGreaterThanOrEqual(14);
    const terms = glossaryEntries.map((entry) => entry.term);
    expect(terms).toContain('Segredo do Convite');
    expect(terms).toContain('Código SAS');

    expect(
      findGlossaryViolations(
        'self-test',
        stripContextualGlossaryAllowlist('Envie mensagens e token de convite agora.'),
        avoidedPatterns,
      ).length,
    ).toBeGreaterThanOrEqual(2);

    expect(
      findGlossaryViolations(
        'self-test-ok',
        stripContextualGlossaryAllowlist(
          'Troque Mensagens Efêmeras sem histórico por um canal independente.',
        ),
        avoidedPatterns,
      ),
    ).toEqual([]);
  });

  it('uses every canonical GLOSSARY.md term across pt-br docs and preserves core terms in README.pt-BR.md', () => {
    const ptBrDocsCombined = [
      ...EXPECTED_GUIDE_FILES.map((file) => readGuide('pt-br', file)),
      readFileSync(path.join(ROOT_DIR, 'README.pt-BR.md'), 'utf8'),
      readFileSync(path.join(DOCS_DIR, 'SECURITY.md'), 'utf8'),
      readFileSync(path.join(DOCS_DIR, 'THREAT_MODEL.md'), 'utf8'),
    ].join('\n');

    for (const { term } of glossaryEntries) {
      expect(
        ptBrDocsCombined,
        `Missing canonical GLOSSARY term '${term}' across pt-br docs`,
      ).toContain(term);
    }

    const ptBrReadme = readFileSync(path.join(ROOT_DIR, 'README.pt-BR.md'), 'utf8');
    for (const coreTerm of [
      'Instância',
      'Operador',
      'Sala',
      'Código da Sala',
      'Participante',
      'Anfitrião',
      'Convidado',
      'Modo Normal',
      'Modo Tor',
      'Mensagem Efêmera',
      'Código SAS',
      'Chamada de Vídeo',
      'Contador de Inatividade',
    ]) {
      expect(ptBrReadme, `Missing canonical GLOSSARY term '${coreTerm}' in README.pt-BR.md`).toContain(
        coreTerm,
      );
    }
  });

  it('does not use GLOSSARY.md avoided synonyms in pt-br guides, README.pt-BR.md, docs/tor-mode.md, docs/SECURITY.md, or docs/THREAT_MODEL.md prose', () => {
    const ptBrFiles = [
      ...EXPECTED_GUIDE_FILES.map((file) => path.join(GUIDES_DIR, 'pt-br', file)),
      path.join(DOCS_DIR, 'tor-mode.md'),
      path.join(DOCS_DIR, 'SECURITY.md'),
      path.join(DOCS_DIR, 'THREAT_MODEL.md'),
      path.join(ROOT_DIR, 'README.pt-BR.md'),
    ];

    const violations: string[] = [];
    for (const filePath of ptBrFiles) {
      const prose = stripNonProseForGlossary(readFileSync(filePath, 'utf8'));
      const rel = path.relative(ROOT_DIR, filePath);
      violations.push(...findGlossaryViolations(rel, prose, avoidedPatterns));
    }

    expect(violations, `Glossary violations found:\n${violations.join('\n')}`).toEqual([]);
  });

  it('does not use GLOSSARY.md avoided synonyms in src/i18n/locales/pt-br.ts user-facing copy', () => {
    const entries = collectDictionaryStrings(ptBr);
    expect(entries.length).toBeGreaterThan(80);

    const violations: string[] = [];
    for (const { key, text } of entries) {
      const sanitized = stripContextualGlossaryAllowlist(text);
      violations.push(...findGlossaryViolations(key, sanitized, avoidedPatterns));
    }

    expect(violations, `pt-br.ts glossary violations found:\n${violations.join('\n')}`).toEqual([]);
  });
});

describe('Technical coverage across all 4 locales and tor-mode.md', () => {
  const QUICKSTART_LOCALE_MARKERS: Record<
    Locale,
    { sequoia: string; smartScreen: string; purgeLabel: string; localTitle: string }
  > = {
    'pt-br': {
      sequoia: 'Abrir Mesmo Assim',
      smartScreen: 'Executar assim mesmo',
      purgeLabel: 'Encerrar e purgar rastro',
      localTitle: 'PULSO Local / Túnel',
    },
    en: {
      sequoia: 'Open Anyway',
      smartScreen: 'Run anyway',
      purgeLabel: 'Stop and purge trace',
      localTitle: 'PULSO Local / Tunnel',
    },
    es: {
      sequoia: 'Abrir de todos modos',
      smartScreen: 'Ejecutar de todas formas',
      purgeLabel: 'Cerrar y purgar rastro',
      localTitle: 'PULSO Local / Túnel',
    },
    'zh-CN': {
      sequoia: '仍要打开',
      smartScreen: '仍要运行',
      purgeLabel: '关闭并清除痕迹',
      localTitle: 'PULSO 本地 / 隧道',
    },
  };

  it('covers 3-step v1 opening (Sequoia/SmartScreen/Linux), tray purge, and zero phone-home in host-quickstart.md for all locales', () => {
    for (const locale of LOCALES) {
      const doc = readGuide(locale, 'host-quickstart.md');
      const markers = QUICKSTART_LOCALE_MARKERS[locale];

      expect(doc, `${locale}: missing PULSO Tor`).toContain('PULSO Tor');
      expect(doc, `${locale}: missing ${markers.localTitle}`).toContain(markers.localTitle);
      expect(doc, `${locale}: missing macOS Sequoia Gatekeeper step`).toContain(markers.sequoia);
      expect(doc, `${locale}: missing Windows SmartScreen step`).toContain(markers.smartScreen);
      expect(doc, `${locale}: missing .AppImage`).toContain('.AppImage');
      expect(doc, `${locale}: missing .deb`).toContain('.deb');
      expect(doc, `${locale}: missing tray purge action`).toContain(markers.purgeLabel);
      expect(doc, `${locale}: missing Tor Browser manual check`).toContain('Tor Browser');
    }
  });

  const TURN_GUIDE_LOCALE_MARKERS: Record<
    Locale,
    {
      advancedOptions: string;
      testButton: string;
      turnBadge: string;
      cloudflareQuota: string;
      torMode: string;
      videoCall: string;
    }
  > = {
    'pt-br': {
      advancedOptions: 'Opções avançadas (TURN externo em RAM)',
      testButton: 'Testar conectividade TURN',
      turnBadge: 'TURN externo',
      cloudflareQuota: '1.000 GB',
      torMode: 'Modo Tor',
      videoCall: 'Chamada de Vídeo',
    },
    en: {
      advancedOptions: 'Advanced options (RAM-only external TURN)',
      testButton: 'Test TURN connectivity',
      turnBadge: 'External TURN',
      cloudflareQuota: '1,000 GB',
      torMode: 'Tor Mode',
      videoCall: 'Video Call',
    },
    es: {
      advancedOptions: 'Opciones avanzadas (TURN externo en RAM)',
      testButton: 'Probar conectividad TURN',
      turnBadge: 'TURN externo',
      cloudflareQuota: '1.000 GB',
      torMode: 'Modo Tor',
      videoCall: 'Videollamada',
    },
    'zh-CN': {
      advancedOptions: '高级选项（仅内存中的外部 TURN）',
      testButton: '测试 TURN 连通性',
      turnBadge: '外部 TURN',
      cloudflareQuota: '1,000 GB',
      torMode: 'Tor 模式',
      videoCall: '视频通话',
    },
  };

  it('covers free RAM-only TURN configuration, connectivity testing, and transparency badge in host-quickstart.md for all locales', () => {
    for (const locale of LOCALES) {
      const doc = readGuide(locale, 'host-quickstart.md');
      const markers = TURN_GUIDE_LOCALE_MARKERS[locale];

      for (const [key, expected] of Object.entries(markers)) {
        expect(doc, `${locale}: missing ${key} (${expected})`).toContain(expected);
      }

      for (const sharedMarker of [
        'Cloudflare Realtime TURN',
        'TURN Key ID',
        'API Token',
        'Metered',
        'ExpressTURN',
        'coturn',
        'TURN_SECRET',
        'Always Free',
        'open-relay',
        'phone-home',
        'UDP',
        'TCP',
        'TLS',
        'ms',
        './operator-server.md',
      ]) {
        expect(doc, `${locale}: missing ${sharedMarker}`).toContain(sharedMarker);
      }
    }
  });

  it('covers PGP/SHA-256 verification, offline USB, private bridges, and .onion mirrors in verification-offline-bridges.md for all locales', () => {
    for (const locale of LOCALES) {
      const doc = readGuide(locale, 'verification-offline-bridges.md');

      expect(doc, `${locale}: missing SHA256SUMS`).toContain('SHA256SUMS');
      expect(doc, `${locale}: missing SHA256SUMS.asc`).toContain('SHA256SUMS.asc');
      expect(doc, `${locale}: missing gpg --verify`).toContain('gpg --verify');
      expect(doc, `${locale}: missing sha256sum/shasum`).toMatch(/sha256sum|shasum -a 256/);
      expect(doc, `${locale}: missing bridges.torproject.org`).toContain('bridges.torproject.org');
      expect(doc, `${locale}: missing @GetBridgesBot`).toContain('@GetBridgesBot');
      expect(doc, `${locale}: missing bridges@torproject.org`).toContain('bridges@torproject.org');
      expect(doc, `${locale}: missing Snowflake`).toContain('Snowflake');
      expect(doc, `${locale}: missing lyrebird`).toContain('lyrebird');
      expect(doc, `${locale}: missing obfs4`).toContain('obfs4');
      expect(doc, `${locale}: missing webtunnel`).toContain('webtunnel');
      expect(doc, `${locale}: missing .onion mirror instructions`).toContain('HiddenServiceDir');
      expect(doc, `${locale}: missing mirror-release.mjs reference`).toContain('mirror-release.mjs');
    }
  });

  it('covers PULSO Servidor profiles, firewall ports, env vars, 1-click templates, and external TURN in operator-server.md for all locales', () => {
    for (const locale of LOCALES) {
      const doc = readGuide(locale, 'operator-server.md');

      expect(doc, `${locale}: missing --profile full`).toContain('--profile full');
      expect(doc, `${locale}: missing ghcr.io/gugaucb/pulso`).toContain('ghcr.io/gugaucb/pulso');
      expect(doc, `${locale}: unexpected placeholder <org>`).not.toContain('ghcr.io/<org>/pulso');
      expect(doc, `${locale}: missing deploy/docker-compose.yml`).toContain('deploy/docker-compose.yml');
      expect(doc, `${locale}: missing Caddy`).toContain('Caddy');
      expect(doc, `${locale}: missing coturn`).toContain('coturn');
      expect(doc, `${locale}: missing 80/tcp`).toContain('80/tcp');
      expect(doc, `${locale}: missing 443/tcp`).toContain('443/tcp');
      expect(doc, `${locale}: missing 443/udp`).toContain('443/udp');
      expect(doc, `${locale}: missing 3478/tcp`).toContain('3478/tcp');
      expect(doc, `${locale}: missing 3478/udp`).toContain('3478/udp');
      expect(doc, `${locale}: missing 49160`).toContain('49160');
      expect(doc, `${locale}: missing 49300`).toContain('49300');
      expect(doc, `${locale}: missing DETECT_EXTERNAL_IP`).toContain('DETECT_EXTERNAL_IP');
      expect(doc, `${locale}: missing TRUST_PROXY`).toContain('TRUST_PROXY');
      expect(doc, `${locale}: missing Coolify`).toContain('Coolify');
      expect(doc, `${locale}: missing Portainer.io`).toContain('Portainer');
      expect(doc, `${locale}: missing Render`).toContain('Render');
      expect(doc, `${locale}: missing Fly.io`).toContain('Fly.io');
      expect(doc, `${locale}: missing auto_stop_machines`).toContain('auto_stop_machines');
      expect(doc, `${locale}: missing TURN_URLS`).toContain('TURN_URLS');
      expect(doc, `${locale}: missing TURN_SECRET`).toContain('TURN_SECRET');
    }
  });

  it('updates docs/tor-mode.md to reflect os.tmpdir(), lyrebird, and links to the new guides', () => {
    const torMode = readFileSync(path.join(DOCS_DIR, 'tor-mode.md'), 'utf8');

    expect(torMode).toContain('os.tmpdir()');
    expect(torMode).toContain('lyrebird');
    expect(torMode).toContain('./guides/');
    expect(torMode).not.toContain('./tor_data');
  });

  it('provides docs/SECURITY.md (13 topics) and docs/THREAT_MODEL.md, and research disclaimers in all 4 root READMEs', () => {
    const securityDoc = readFileSync(path.join(DOCS_DIR, 'SECURITY.md'), 'utf8');
    for (const marker of [
      'P256-MLKEM1024',
      'ML-KEM-1024',
      'SHA-384',
      'RTCRtpScriptTransform',
      'Código SAS',
      'anti-replay',
      'mediaSalt',
      'WS_PROTOCOL_VERSION',
      'a=fingerprint:sha-256',
      'TURN',
      'garbage collector',
      'THREAT_MODEL.md',
      'Aprovada nos testes automatizados, pendente de auditoria externa',
    ]) {
      expect(securityDoc, `docs/SECURITY.md missing ${marker}`).toContain(marker);
    }

    const threatModelDoc = readFileSync(path.join(DOCS_DIR, 'THREAT_MODEL.md'), 'utf8');
    for (const marker of [
      'SEC-001',
      'SEC-026',
      'Operador',
      'RTCRtpScriptTransform',
      'verification-offline-bridges.md',
      'tor-mode.md',
    ]) {
      expect(threatModelDoc, `docs/THREAT_MODEL.md missing ${marker}`).toContain(marker);
    }

    const readmeMarkers: Record<(typeof ROOT_README_FILES)[number], RegExp> = {
      'README.md': /Bachelor of Computer Science.*no responsibility/is,
      'README.pt-BR.md': /Ciência da Computação.*não se responsabilizam/is,
      'README.es.md': /Ciencias de la Computación.*no se responsabilizan/is,
      'README.zh-CN.md': /计算机科学学士.*不承担任何责任/is,
    };
    for (const fileName of ROOT_README_FILES) {
      const content = readFileSync(path.join(ROOT_DIR, fileName), 'utf8');
      expect(content).toContain('./docs/SECURITY.md');
      expect(content).toContain('./docs/THREAT_MODEL.md');
      expect(content).toMatch(readmeMarkers[fileName]);
    }
  });
});
