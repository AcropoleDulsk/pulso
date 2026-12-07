// @vitest-environment node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const GENERATOR_SCRIPT = path.join(REPO_ROOT, 'scripts/generate-icons.py');
const CANONICAL_PULSE_PATH = 'M4 26H13L17 31L23 19L28 33L34 8L40 40L46 16L51 26H60';

interface DecodedPng {
  width: number;
  height: number;
  colorType: number;
  pixels: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgbaPngBuffer(buf: Buffer): DecodedPng {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(buf.subarray(0, 8).equals(pngSig)).toBe(true);

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data.readUInt8(8);
      colorType = data.readUInt8(9);
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }

  expect(bitDepth).toBe(8);
  expect(colorType).toBe(6); // RGBA

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  const pixels = new Uint8Array(width * height * bpp);

  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const recon = raw[rowIn + x];
      const a = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const b = y > 0 ? pixels[rowOut - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[rowOut - stride + x - bpp] : 0;
      let val = recon;
      if (filterType === 1) val = (recon + a) & 0xff;
      else if (filterType === 2) val = (recon + b) & 0xff;
      else if (filterType === 3) val = (recon + Math.floor((a + b) / 2)) & 0xff;
      else if (filterType === 4) val = (recon + paethPredictor(a, b, c)) & 0xff;
      pixels[rowOut + x] = val;
    }
  }

  return { width, height, colorType, pixels };
}

function decodeRgbaPng(filePath: string): DecodedPng {
  return decodeRgbaPngBuffer(fs.readFileSync(filePath));
}

const EXPECTED_ICNS_ENTRIES: ReadonlyArray<[string, number]> = [
  ['icp4', 16],
  ['ic11', 32],
  ['icp5', 32],
  ['ic12', 64],
  ['ic07', 128],
  ['ic13', 256],
  ['ic08', 256],
  ['ic14', 512],
  ['ic09', 512],
  ['ic10', 1024],
];

function parseIcnsChunks(filePath: string): Map<string, Buffer> {
  const buf = fs.readFileSync(filePath);
  expect(buf.subarray(0, 4).toString('ascii')).toBe('icns');
  expect(buf.readUInt32BE(4)).toBe(buf.length);

  const chunks = new Map<string, Buffer>();
  let offset = 8;
  while (offset < buf.length) {
    const ostype = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkLen = buf.readUInt32BE(offset + 4);
    expect(chunkLen).toBeGreaterThanOrEqual(8);
    expect(offset + chunkLen).toBeLessThanOrEqual(buf.length);
    chunks.set(ostype, buf.subarray(offset + 8, offset + chunkLen));
    offset += chunkLen;
  }
  return chunks;
}

function hasPythonPillow(): boolean {
  try {
    execFileSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function getPixel(png: DecodedPng, x: number, y: number): [number, number, number, number] {
  const idx = (y * png.width + x) * 4;
  return [png.pixels[idx], png.pixels[idx + 1], png.pixels[idx + 2], png.pixels[idx + 3]];
}

function parseIcoDimensions(filePath: string): number[] {
  const buf = fs.readFileSync(filePath);
  expect(buf.readUInt16LE(0)).toBe(0); // reserved
  expect(buf.readUInt16LE(2)).toBe(1); // ICO type
  const count = buf.readUInt16LE(4);
  const sizes: number[] = [];
  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16;
    const w = buf.readUInt8(entryOffset) || 256;
    const h = buf.readUInt8(entryOffset + 1) || 256;
    expect(w).toBe(h);
    sizes.push(w);
  }
  return sizes;
}

describe('canonical SVG icon sources', () => {
  it.each(['assets/pulso-icon.svg', 'public/favicon.svg'])(
    '%s uses solid #111B21 squircle, #00A884 canonical pulse stroke, and no gradients/filters',
    (relPath) => {
      const svgPath = path.join(REPO_ROOT, relPath);
      expect(fs.existsSync(svgPath)).toBe(true);

      const svg = fs.readFileSync(svgPath, 'utf8');
      expect(svg).toContain('<svg');
      expect(svg).toContain('viewBox="0 0 64 64"');
      expect(svg).toContain('fill="#111B21"');
      expect(svg).toContain(`d="${CANONICAL_PULSE_PATH}"`);
      expect(svg).toContain('stroke="#00A884"');
      expect(svg).toContain('stroke-linecap="round"');
      expect(svg).toContain('stroke-linejoin="round"');
      expect(svg).toContain('fill="none"');

      expect(svg).not.toMatch(/<(linearGradient|radialGradient|filter)\b/i);
      expect(svg).not.toMatch(/drop-shadow|feGaussianBlur|feDropShadow/i);
    },
  );

  it('derives CANONICAL_PULSE_PATH directly from PULSE_POINTS via build_pulse_svg_path', () => {
    const out = execFileSync(
      'python3',
      [
        '-c',
        [
          'import importlib.util, sys',
          'sys.modules["PIL"] = None',
          'spec = importlib.util.spec_from_file_location("gen", sys.argv[1])',
          'mod = importlib.util.module_from_spec(spec)',
          'spec.loader.exec_module(mod)',
          'assert mod.build_pulse_svg_path(mod.PULSE_POINTS) == mod.CANONICAL_PULSE_PATH',
          'assert mod.build_pulse_svg_path(((0.0, 10.0), (5.0, 10.0), (8.5, 12.25))) == "M0 10H5L8.5 12.25"',
          'assert mod.CANONICAL_PULSE_PATH in mod.build_canonical_svg()',
          'print(mod.CANONICAL_PULSE_PATH)',
        ].join('; '),
        GENERATOR_SCRIPT,
      ],
      { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
    ).trim();

    expect(out).toBe(CANONICAL_PULSE_PATH);
  });
});

describe('scripts/generate-icons.py reproducible asset generation', () => {
  const shouldSkipRasterGen = !hasPythonPillow() && !process.env.CI;

  it.skipIf(shouldSkipRasterGen)(
    'generates all desktop, tray, and favicon assets into --output-root cleanly',
    () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pulso-icons-test-'));
    try {
      execFileSync('python3', [GENERATOR_SCRIPT, '--output-root', tmpRoot], {
        stdio: 'pipe',
      });

      const expectedAppPngs: Array<[string, number]> = [
        ['src-tauri/icons/32x32.png', 32],
        ['src-tauri/icons/128x128.png', 128],
        ['src-tauri/icons/128x128@2x.png', 256],
        ['src-tauri/icons/icon.png', 512],
        ['public/favicon-32x32.png', 32],
      ];

      for (const [relPath, size] of expectedAppPngs) {
        const png = decodeRgbaPng(path.join(tmpRoot, relPath));
        expect(png.width).toBe(size);
        expect(png.height).toBe(size);
        // Outer corner is transparent
        expect(getPixel(png, 0, 0)[3]).toBe(0);
        // Inside squircle margin (top-center near margin, away from spike) is solid #111B21
        const bgSample = getPixel(png, Math.floor(size * 0.25), Math.floor(size * 0.14));
        expect(bgSample).toEqual([17, 27, 33, 255]);
        // Center pulse stroke contains pure #00A884 pixels
        let hasAccent = false;
        for (let y = Math.floor(size * 0.2); y < Math.floor(size * 0.8); y++) {
          for (let x = Math.floor(size * 0.2); x < Math.floor(size * 0.8); x++) {
            const [r, g, b, a] = getPixel(png, x, y);
            if (a === 255 && r === 0 && g === 168 && b === 132) {
              hasAccent = true;
              break;
            }
          }
          if (hasAccent) break;
        }
        expect(hasAccent).toBe(true);
      }

      // Tray template (44x44 pure #000000 + alpha, no color fringing)
      const trayTemplate = decodeRgbaPng(path.join(tmpRoot, 'src-tauri/icons/tray-template.png'));
      expect(trayTemplate.width).toBe(44);
      expect(trayTemplate.height).toBe(44);
      expect(getPixel(trayTemplate, 0, 0)[3]).toBe(0);
      let templateOpaqueCount = 0;
      let minX = 44;
      let maxX = -1;
      for (let y = 0; y < 44; y++) {
        for (let x = 0; x < 44; x++) {
          const [r, g, b, a] = getPixel(trayTemplate, x, y);
          if (a > 0) {
            expect([r, g, b]).toEqual([0, 0, 0]);
            if (a === 255) templateOpaqueCount++;
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
          }
        }
      }
      expect(templateOpaqueCount).toBeGreaterThan(40);
      expect(maxX - minX + 1).toBeGreaterThanOrEqual(34);
      expect(maxX - minX + 1).toBeLessThanOrEqual(42);

      // Tray color (44x44 pure #00A884 + alpha, no color fringing)
      const trayColor = decodeRgbaPng(path.join(tmpRoot, 'src-tauri/icons/tray-color.png'));
      expect(trayColor.width).toBe(44);
      expect(trayColor.height).toBe(44);
      expect(getPixel(trayColor, 0, 0)[3]).toBe(0);
      for (let y = 0; y < 44; y++) {
        for (let x = 0; x < 44; x++) {
          const [r, g, b, a] = getPixel(trayColor, x, y);
          if (a > 0) {
            expect([r, g, b]).toEqual([0, 168, 132]);
          }
        }
      }

      // Windows ICO contains all 7 required resolutions
      const icoSizes = parseIcoDimensions(path.join(tmpRoot, 'src-tauri/icons/icon.ico'));
      expect(icoSizes.sort((a, b) => a - b)).toEqual([16, 24, 32, 48, 64, 128, 256]);

      // Apple ICNS contains all 10 iconset sizes up to 1024x1024 and macOS safe margin
      const icnsPath = path.join(tmpRoot, 'src-tauri/icons/icon.icns');
      expect(fs.existsSync(icnsPath)).toBe(true);
      const icnsChunks = parseIcnsChunks(icnsPath);
      expect(icnsChunks.has('ic10')).toBe(true);
      const mac1024 = decodeRgbaPngBuffer(icnsChunks.get('ic10')!);
      expect(mac1024.width).toBe(1024);
      expect(mac1024.height).toBe(1024);
      // ~100px safe margin on macOS icon
      expect(getPixel(mac1024, 50, 512)[3]).toBe(0);
      expect(getPixel(mac1024, 512, 150)).toEqual([17, 27, 33, 255]);

      if (fs.existsSync('/usr/bin/iconutil')) {
        const unpackedIconset = path.join(tmpRoot, 'unpacked.iconset');
        execFileSync('/usr/bin/iconutil', ['-c', 'iconset', icnsPath, '-o', unpackedIconset], {
          stdio: 'pipe',
        });
        const expectedIconsetFiles = [
          'icon_16x16.png',
          'icon_16x16@2x.png',
          'icon_32x32.png',
          'icon_32x32@2x.png',
          'icon_128x128.png',
          'icon_128x128@2x.png',
          'icon_256x256.png',
          'icon_256x256@2x.png',
          'icon_512x512.png',
          'icon_512x512@2x.png',
        ];
        for (const name of expectedIconsetFiles) {
          expect(fs.existsSync(path.join(unpackedIconset, name))).toBe(true);
        }
      } else {
        for (const [ostype, expectedSize] of EXPECTED_ICNS_ENTRIES) {
          const chunk = icnsChunks.get(ostype);
          expect(chunk, `Missing ICNS chunk ${ostype}`).toBeDefined();
          const png = decodeRgbaPngBuffer(chunk!);
          expect(png.width).toBe(expectedSize);
          expect(png.height).toBe(expectedSize);
        }
      }

      // Temp iconset directory must not remain in src-tauri/icons/
      const iconDirEntries = fs.readdirSync(path.join(tmpRoot, 'src-tauri/icons'));
      expect(iconDirEntries.some((entry) => entry.endsWith('.iconset'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('has committed desktop, tray, and favicon assets matching the generator contract', () => {
    const expectedFiles = [
      'src-tauri/icons/32x32.png',
      'src-tauri/icons/128x128.png',
      'src-tauri/icons/128x128@2x.png',
      'src-tauri/icons/icon.png',
      'src-tauri/icons/icon.icns',
      'src-tauri/icons/icon.ico',
      'src-tauri/icons/tray-template.png',
      'src-tauri/icons/tray-color.png',
      'public/favicon-32x32.png',
    ];
    for (const rel of expectedFiles) {
      expect(fs.existsSync(path.join(REPO_ROOT, rel))).toBe(true);
    }

    expect(decodeRgbaPng(path.join(REPO_ROOT, 'src-tauri/icons/icon.png')).width).toBe(512);
    expect(decodeRgbaPng(path.join(REPO_ROOT, 'src-tauri/icons/32x32.png')).width).toBe(32);
    expect(decodeRgbaPng(path.join(REPO_ROOT, 'src-tauri/icons/128x128.png')).width).toBe(128);
    expect(decodeRgbaPng(path.join(REPO_ROOT, 'src-tauri/icons/128x128@2x.png')).width).toBe(256);
    expect(decodeRgbaPng(path.join(REPO_ROOT, 'src-tauri/icons/tray-template.png')).width).toBe(44);
    expect(decodeRgbaPng(path.join(REPO_ROOT, 'src-tauri/icons/tray-color.png')).width).toBe(44);
    expect(decodeRgbaPng(path.join(REPO_ROOT, 'public/favicon-32x32.png')).width).toBe(32);
    expect(parseIcoDimensions(path.join(REPO_ROOT, 'src-tauri/icons/icon.ico')).length).toBe(7);

    const committedIcns = parseIcnsChunks(path.join(REPO_ROOT, 'src-tauri/icons/icon.icns'));
    for (const [ostype, expectedSize] of EXPECTED_ICNS_ENTRIES) {
      const chunk = committedIcns.get(ostype);
      expect(chunk, `Missing committed ICNS chunk ${ostype}`).toBeDefined();
      const decoded = decodeRgbaPngBuffer(chunk!);
      expect(decoded.width).toBe(expectedSize);
      expect(decoded.height).toBe(expectedSize);
    }

    // Ensure placeholders are gone (no #111B21-free gradient pixels at top-center)
    const committed512 = decodeRgbaPng(path.join(REPO_ROOT, 'src-tauri/icons/icon.png'));
    expect(getPixel(committed512, 128, 70)).toEqual([17, 27, 33, 255]);
  });
});

