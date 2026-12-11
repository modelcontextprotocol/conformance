/**
 * Tests for the client-conformance runner: spec-version applicability
 * skipping (an explicitly-requested version outside a scenario's window
 * skips rather than silently testing something else; --force overrides)
 * and version inference when --spec-version is omitted.
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, test, expect } from 'vitest';
import { runConformanceTest } from './client';
import {
  DRAFT_PROTOCOL_VERSION,
  DRAFT_SPEC_VERSION,
  LATEST_SPEC_VERSION
} from '../types';

const LAST_STATEFUL = '2025-11-25' as const;

// A "client" that just prints the protocol version handed to it, so tests
// can observe which version the runner resolved.
const PRINT_VERSION_COMMAND =
  'node -e "console.log(process.env.MCP_CONFORMANCE_PROTOCOL_VERSION)"';

describe('runConformanceTest spec-version applicability', () => {
  test('skips a 2026-07-28 scenario at an explicit earlier spec version', async () => {
    // http-custom-headers is introducedIn 2026-07-28, so an earlier version
    // contradicts it. The skip happens before the mock server starts and
    // before the client command is spawned.
    const result = await runConformanceTest(
      PRINT_VERSION_COMMAND,
      'http-custom-headers',
      5000,
      undefined,
      LAST_STATEFUL
    );
    expect(result.skipped).toBe(true);
    expect(result.checks).toEqual([]);
    expect(result.clientOutput).toBeUndefined();
  });

  test('--force runs an inapplicable scenario at the requested version', async () => {
    const result = await runConformanceTest(
      PRINT_VERSION_COMMAND,
      'http-custom-headers',
      10000,
      undefined,
      LAST_STATEFUL,
      true
    );
    expect(result.skipped).toBeUndefined();
    expect(result.clientOutput?.stdout).toContain(LAST_STATEFUL);
  }, 30000);

  test('hands the client the draft wire version, not the word "draft", under --spec-version draft', async () => {
    const result = await runConformanceTest(
      PRINT_VERSION_COMMAND,
      'http-custom-headers',
      10000,
      undefined,
      DRAFT_SPEC_VERSION
    );
    expect(result.skipped).toBeUndefined();
    expect(result.clientOutput?.stdout.trim()).toBe(DRAFT_PROTOCOL_VERSION);
  }, 30000);

  test('infers the latest release for a scenario that applies there when --spec-version is omitted', async () => {
    // tools_call is introducedIn 2025-06-18 and still applicable at the
    // latest release; omitting --spec-version runs it there.
    const result = await runConformanceTest(
      PRINT_VERSION_COMMAND,
      'tools_call',
      10000
    );
    expect(result.skipped).toBeUndefined();
    expect(result.clientOutput?.stdout).toContain(LATEST_SPEC_VERSION);
  }, 30000);

  test('infers the last release before removedIn for a removed scenario when --spec-version is omitted', async () => {
    // initialize is removedIn 2026-07-28; without --spec-version it runs at
    // the newest revision it still applies to rather than being handed a
    // stateless mock server it cannot handshake with.
    const result = await runConformanceTest(
      PRINT_VERSION_COMMAND,
      'initialize',
      10000
    );
    expect(result.skipped).toBeUndefined();
    expect(result.clientOutput?.stdout).toContain(LAST_STATEFUL);
  }, 30000);
});

describe('runConformanceTest client process failures', () => {
  test('fails promptly when a client ignores SIGTERM', async () => {
    const command =
      'node -e "process.on(\'SIGTERM\', () => {}); setTimeout(() => process.exit(0), 4000)"';
    const start = Date.now();
    const result = await runConformanceTest(
      command,
      'file-uploads-client-download',
      250
    );
    expect(Date.now() - start).toBeLessThan(3000);
    expect(result.clientOutput?.timedOut).toBe(true);
    expect(result.checks).toContainEqual(
      expect.objectContaining({
        id: 'client-process-failed',
        status: 'FAILURE',
        errorMessage: 'The client process exceeded 250 ms.'
      })
    );
  });

  test('records an unsuccessful process after the File Uploads checks pass', async () => {
    const output = await mkdtemp(join(tmpdir(), 'mcp-files-runner-test-'));
    const script = join(output, 'client.mjs');
    const fixture = new URL(
      '../../examples/clients/typescript/everything-client.ts',
      import.meta.url
    );
    try {
      await writeFile(
        script,
        [
          `import { getHandler } from ${JSON.stringify(fixture.href)};`,
          "await getHandler('file-uploads-client-download')(process.argv[2]);",
          "console.error('Client diagnostic output.');",
          'process.exitCode = 7;'
        ].join('\n')
      );
      const scriptArgument =
        process.platform === 'win32'
          ? '"' + script + '"'
          : "'" + script.replace(/'/g, "'\\''") + "'";
      const result = await runConformanceTest(
        'node --import tsx ' + scriptArgument,
        'file-uploads-client-download',
        5000,
        output
      );
      expect(result.clientOutput?.exitCode).toBe(7);
      expect(result.clientOutput?.stderr).toBe('');
      const report = await readFile(
        join(result.resultDir!, 'checks.json'),
        'utf8'
      );
      expect(JSON.parse(report)).toEqual([
        expect.objectContaining({
          id: 'files-c19-accept-valid-download',
          status: 'SUCCESS'
        }),
        expect.objectContaining({
          id: 'files-c19-discard-short-download',
          status: 'SUCCESS'
        }),
        expect.objectContaining({
          id: 'files-c19-discard-wrong-digest',
          status: 'SUCCESS'
        }),
        expect.objectContaining({ id: 'wire-schema-valid', status: 'SUCCESS' }),
        expect.objectContaining({
          id: 'client-process-failed',
          status: 'FAILURE',
          errorMessage: 'The client process failed (7).'
        })
      ]);
      expect(report).not.toContain('Client diagnostic output.');
    } finally {
      await rm(output, { recursive: true, force: true });
    }
  });
});

function startClientCli(args: string[], env = process.env) {
  const child = spawn(process.execPath, ['--import', 'tsx', ...args], {
    env,
    stdio: ['ignore', 'pipe', 'ignore']
  });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (data) => {
    stdout += data;
  });
  return { child, stdout: () => stdout, exit: once(child, 'close') };
}

describe.skipIf(process.platform === 'win32')('client CLI', () => {
  test.each([
    ['SIGINT', 130],
    ['SIGTERM', 143]
  ] as const)(
    'stops the detached client group on %s',
    async (signal, exitCode) => {
      const server = createServer();
      await once(server.listen(0, '127.0.0.1'), 'listening');
      const { port } = server.address() as AddressInfo;
      const connected = once(server, 'connection', {
        signal: AbortSignal.timeout(7000)
      });
      const script = [
        "process.on('SIGINT', () => {})",
        "process.on('SIGTERM', () => {})",
        `require('node:net').connect(${port}, '127.0.0.1')`
      ].join('; ');
      // Keep the command shell alive while its client child is connected.
      const cli = startClientCli([
        'src/index.ts',
        'client',
        '--scenario',
        'tools_call',
        '--command',
        `node -e "${script}" && :`
      ]);
      let socket: Socket | undefined;
      try {
        const [connection] = (await connected) as [Socket];
        socket = connection;
        const disconnected = once(socket, 'close', {
          signal: AbortSignal.timeout(3000)
        });
        cli.child.kill(signal);
        const [exit] = await Promise.all([cli.exit, disconnected]);
        expect(exit).toEqual([exitCode, null]);
      } finally {
        socket?.destroy();
        server.close();
        cli.child.kill('SIGKILL');
        await cli.exit;
      }
    }
  );

  test('finishes fixture cleanup after one Ctrl+C through npm start', async () => {
    const preload = `
      import { Server } from 'node:http';
      if (process.argv[1]?.endsWith('src/index.ts')) {
        const close = Server.prototype.close;
        Server.prototype.close = function(callback) {
          return close.call(this, (...args) => {
            setTimeout(() => {
              console.error('Fixture cleanup finished');
              callback?.(...args);
            }, 750);
          });
        };
      }
    `;
    const preloadUrl =
      'data:text/javascript;base64,' + Buffer.from(preload).toString('base64');
    const cli = spawn(
      'npm',
      [
        '--offline',
        '--logs-max=0',
        'start',
        '--',
        'client',
        '--scenario',
        'tools_call',
        '--command',
        'node -e "setTimeout(() => {}, 4000)"'
      ],
      {
        detached: true,
        env: {
          ...process.env,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preloadUrl}`]
            .filter(Boolean)
            .join(' ')
        },
        stdio: ['ignore', 'ignore', 'pipe']
      }
    );
    let output = '';
    cli.stderr.setEncoding('utf8').on('data', (data) => {
      output += data;
    });
    const closed = once(cli, 'close');
    let finished = false;
    try {
      await expect
        .poll(() => output, { timeout: 7000 })
        .toContain('Executing client:');
      const exit = once(cli, 'close', { signal: AbortSignal.timeout(5000) });
      // The terminal sends Ctrl+C to the foreground process group.
      process.kill(-cli.pid!, 'SIGINT');
      const [code, signal] = await exit;
      finished = true;
      expect(code === 130 || signal === 'SIGINT').toBe(true);
      expect(output).toContain('Fixture cleanup finished');
    } finally {
      if (!finished && cli.pid !== undefined) {
        try {
          process.kill(-cli.pid, 'SIGKILL');
        } catch {
          cli.kill('SIGKILL');
        }
      }
      await closed;
    }
  });

  test.each([
    { signal: 'SIGTERM', exitCode: 143, waitMs: 0 },
    { signal: 'SIGINT', exitCode: 130, waitMs: 400 }
  ] as const)('exits on a second interrupt ($signal)', async (probe) => {
    const { signal, exitCode, waitMs } = probe;
    const bootstrap = `
      import { registerScenario } from './src/scenarios/index.ts';
      registerScenario('slow-cleanup', {
        name: 'slow-cleanup',
        description: 'Fixture with slow cleanup.',
        source: { introducedIn: '2025-06-18' },
        async start() { return { serverUrl: 'http://127.0.0.1:1/mcp' }; },
        getChecks() { return []; },
        async stop() {
          console.log('Fixture cleanup started');
          await new Promise(resolve => setTimeout(resolve, 30000));
        }
      });
      process.once('SIGINT', () => console.log('First interrupt received'));
      await import('./src/index.ts');
    `;
    const cli = startClientCli([
      '--input-type=module',
      '--eval',
      bootstrap,
      '--',
      'client',
      '--scenario',
      'slow-cleanup',
      '--command',
      'node -e "0"'
    ]);
    try {
      await expect
        .poll(cli.stdout, { timeout: 7000 })
        .toContain('Fixture cleanup started');
      cli.child.kill('SIGINT');
      await expect.poll(cli.stdout).toContain('First interrupt received');
      if (waitMs) await delay(waitMs);
      const exit = once(cli.child, 'close', {
        signal: AbortSignal.timeout(3000)
      });
      cli.child.kill(signal);
      await expect(exit).resolves.toEqual([exitCode, null]);
    } finally {
      cli.child.kill('SIGKILL');
      await cli.exit;
    }
  });

  test.each([
    {
      scenario: 'file-uploads-client-upload',
      context: {
        reportUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/),
        allowedTransferAddresses: expect.any(Array)
      }
    },
    {
      scenario: 'file-uploads-client-download',
      context: { downloadDirectory: expect.any(String) }
    }
  ])(
    'exports fixture context for $scenario in a POSIX shell',
    async ({ scenario, context }) => {
      const scratch = await mkdtemp(join(tmpdir(), "mcp runner's fixture-"));
      const cli = startClientCli(
        ['src/index.ts', 'client', '--scenario', scenario],
        { ...process.env, TMPDIR: scratch }
      );
      try {
        await expect
          .poll(cli.stdout, { timeout: 7000 })
          .toContain('Press Ctrl+C to stop');
        const commands = cli
          .stdout()
          .split('\n')
          .filter((line) => line.startsWith('export MCP_CONFORMANCE_'));
        expect(commands).toHaveLength(3);
        const inspect = [
          'JSON.stringify({',
          '  scenario: process.env.MCP_CONFORMANCE_SCENARIO,',
          '  version: process.env.MCP_CONFORMANCE_PROTOCOL_VERSION,',
          '  context: JSON.parse(process.env.MCP_CONFORMANCE_CONTEXT)',
          '})'
        ].join('\n');
        const output = execFileSync(
          '/bin/sh',
          [
            '-c',
            [...commands, `"$1" -p '${inspect}'`].join('\n'),
            'fixture-shell',
            process.execPath
          ],
          { encoding: 'utf8', env: {}, timeout: 5000 }
        );
        const settings = JSON.parse(output);
        expect(settings).toEqual({
          scenario,
          version: LATEST_SPEC_VERSION,
          context: { ...context, name: scenario }
        });
        if ('downloadDirectory' in context) {
          expect(settings.context.downloadDirectory).toContain(scratch);
        }
      } finally {
        cli.child.kill('SIGINT');
        await cli.exit;
        await rm(scratch, { recursive: true, force: true });
      }
    }
  );
});
