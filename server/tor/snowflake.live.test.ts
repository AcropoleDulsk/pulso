// @vitest-environment node
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { startSidecar, type SidecarEvent } from '../sidecar';
import { TorController, type TorLogEvent } from './torController';

describe.runIf(process.env.PULSO_LIVE_TOR_TEST === '1')(
  'Live Tor Built-in Snowflake communication via lyrebird',
  () => {
    it(
      'bootstraps built-in Snowflake via lyrebird without stalls or Tor errors and publishes a v3 onion service',
      async () => {
        const t0 = Date.now();
        const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(2)}s`;

        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const sidecarEvents: SidecarEvent[] = [];
        const sidecarStderr: string[] = [];
        const torLogs: TorLogEvent[] = [];

        let stdoutBuf = '';
        stdout.on('data', (chunk: Buffer | string) => {
          stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          const lines = stdoutBuf.split('\n');
          stdoutBuf = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            sidecarEvents.push(JSON.parse(trimmed) as SidecarEvent);
          }
        });

        let stderrBuf = '';
        stderr.on('data', (chunk: Buffer | string) => {
          stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          const lines = stderrBuf.split('\n');
          stderrBuf = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            sidecarStderr.push(trimmed);
          }
        });

        const handle = await startSidecar({
          mode: 'tor',
          bridgeMode: 'snowflake',
          port: 0,
          stdout,
          stderr,
          watchStdin: false,
          registerSignals: false,
          createTorController: (opts) => {
            const controller = new TorController(opts);
            controller.on('log', (entry: TorLogEvent) => {
              torLogs.push(entry);
            });
            return controller;
          },
        });

        let onionAddress = '';
        try {
          onionAddress = await handle.torReady!;
          const runtimeResponse = await fetch(`${handle.localUrl}/api/runtime`);
          expect(runtimeResponse.status).toBe(200);
          const runtimeBody = (await runtimeResponse.json()) as {
            runtimeMode: string;
            torStatus?: string;
            onionAddress?: string;
          };
          expect(runtimeBody).toEqual({
            runtimeMode: 'tor',
            torStatus: 'ready',
            onionAddress,
          });
        } finally {
          await handle.stop();
          if (stdoutBuf.trim()) {
            sidecarEvents.push(JSON.parse(stdoutBuf.trim()) as SidecarEvent);
          }
          if (stderrBuf.trim()) {
            sidecarStderr.push(stderrBuf.trim());
          }
        }

        const stalls = sidecarEvents.filter((evt) => evt.event === 'tor_stall');
        const sidecarErrors = sidecarEvents.filter((evt) => evt.event === 'error');
        const torErrors = torLogs.filter((entry) => /\[err\]/i.test(entry.line));
        const stderrErrors = sidecarStderr.filter((line) => /\b(failed|error)\b/i.test(line));
        const milestones = torLogs
          .filter(
            (entry) =>
              /Managed proxy .*lyrebird.*connected|Bootstrapped \d+%|new bridge descriptor/i.test(
                entry.line,
              ),
          )
          .map((entry) => `[${entry.stream}] ${entry.line}`);

        console.info(
          [
            `[snowflake.live.test] Completed in ${elapsed()}`,
            `onionAddress=${onionAddress}`,
            `sidecarEvents=${sidecarEvents.length}, torLogs=${torLogs.length}`,
            `tor_stall=${stalls.length}, sidecar_errors=${sidecarErrors.length}, tor_err_lines=${torErrors.length}, stderr_errors=${stderrErrors.length}`,
            'Key Tor/lyrebird milestones:',
            ...milestones.map((line) => `  ${line}`),
          ].join('\n'),
        );

        expect(onionAddress).toMatch(/^http:\/\/[a-z2-7]{56}\.onion$/);
        expect(stalls).toEqual([]);
        expect(sidecarErrors).toEqual([]);
        expect(torErrors).toEqual([]);
        expect(stderrErrors).toEqual([]);

        expect(sidecarEvents.some((evt) => evt.event === 'listening' && evt.mode === 'tor')).toBe(
          true,
        );
        expect(
          sidecarEvents.some(
            (evt) =>
              evt.event === 'tor_progress' &&
              evt.bridgeMode === 'snowflake' &&
              (evt.phase === 'conn_pt' || evt.phase === 'conn_done_pt'),
          ),
        ).toBe(true);
        expect(
          sidecarEvents.some(
            (evt) =>
              evt.event === 'tor_progress' &&
              evt.bridgeMode === 'snowflake' &&
              evt.progress === 100,
          ),
        ).toBe(true);
        expect(
          sidecarEvents.some(
            (evt) =>
              evt.event === 'tor_progress' &&
              evt.bridgeMode === 'snowflake' &&
              evt.phase === 'hs_desc' &&
              evt.hsDescAction === 'UPLOADED',
          ),
        ).toBe(true);
        expect(
          sidecarEvents.some(
            (evt) =>
              evt.event === 'tor_ready' &&
              evt.bridgeMode === 'snowflake' &&
              evt.onionAddress === onionAddress,
          ),
        ).toBe(true);
        expect(
          sidecarEvents.some((evt) => evt.event === 'stopped' && evt.purgedDataDir === true),
        ).toBe(true);

        expect(
          torLogs.some((entry) => /Managed proxy .*lyrebird.*connected/i.test(entry.line)),
        ).toBe(true);
        expect(
          torLogs.some((entry) =>
            /2B280B23E1107BB62ABFC40DDCC8824814F80A72|8838024498816A039FCBBAB14E6F40A0843051FA/.test(
              entry.line,
            ),
          ),
        ).toBe(true);
        expect(existsSync(handle.dataDir!)).toBe(false);
      },
      210_000,
    );
  },
);
