// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const TAURI_DIR = path.join(REPO_ROOT, 'src-tauri');

describe('HTML favicon declarations', () => {
  it.each(['index.html', 'desktop.html'])(
    '%s declares relative SVG and 32x32 PNG favicon links inside <head>',
    (htmlFile) => {
      const html = readFileSync(path.join(REPO_ROOT, htmlFile), 'utf8');
      const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
      expect(headMatch).not.toBeNull();
      const head = headMatch![1];

      expect(head).toContain('<link rel="icon" type="image/svg+xml" href="./favicon.svg" />');
      expect(head).toContain(
        '<link rel="icon" type="image/png" sizes="32x32" href="./favicon-32x32.png" />',
      );
    },
  );
});

describe('unified Tauri bundle.icon across flavors', () => {
  it('defines bundle.icon only in base tauri.conf.json with no flavor-specific overrides', () => {
    const baseConf = JSON.parse(
      readFileSync(path.join(TAURI_DIR, 'tauri.conf.json'), 'utf8'),
    ) as { bundle?: { icon?: unknown } };

    expect(Array.isArray(baseConf.bundle?.icon)).toBe(true);
    expect((baseConf.bundle?.icon as unknown[]).length).toBeGreaterThan(0);

    const flavorConfigs = [
      'tauri.local.conf.json',
      'tauri.tor.conf.json',
      'tauri.linux.local.conf.json',
      'tauri.linux.tor.conf.json',
    ];

    for (const fileName of flavorConfigs) {
      const conf = JSON.parse(
        readFileSync(path.join(TAURI_DIR, fileName), 'utf8'),
      ) as { bundle?: { icon?: unknown } };
      expect(conf.bundle?.icon).toBeUndefined();
    }
  });
});
