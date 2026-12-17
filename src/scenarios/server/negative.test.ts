import { testContext } from '../../connection/testing';
import { spawn, ChildProcess } from 'child_process';
import { createServer, type IncomingMessage, type Server } from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { DNSRebindingProtectionScenario } from './dns-rebinding';
import { ResourcesNotFoundErrorScenario } from './resources';
import { CachingScenario } from './caching';
import { ServerCardScenario } from './server-card';
import { ToolsListScenario } from './tools';
import {
  JsonSchema2020_12Scenario,
  sep2106KeywordCheckStatus
} from './json-schema-2020-12';
import { DRAFT_SPEC_VERSION } from '../../types';

// These fixtures speak one wire each: the stateless ones 2026-07-28, the
// SDK-based ones the last stateful revision.
const STATELESS = '2026-07-28' as const;
const STATEFUL = '2025-11-25' as const;
import { takeWireViolations } from '../../validation/wire-schema';

function startServer(scriptPath: string, port: number): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const isWindows = process.platform === 'win32';
    const proc = spawn('npx', ['tsx', scriptPath], {
      env: { ...process.env, PORT: port.toString() },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: isWindows
    });
    let stderr = '';
    proc.stderr?.on('data', (d) => (stderr += d.toString()));
    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(
        new Error(`Server ${scriptPath} failed to start within 30s: ${stderr}`)
      );
    }, 30000);
    proc.stdout?.on('data', (data) => {
      if (data.toString().includes('running on')) {
        clearTimeout(timeout);
        resolve(proc);
      }
    });
    proc.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

function stopServer(proc: ChildProcess | null): Promise<void> {
  return new Promise((resolve) => {
    if (!proc || proc.killed) return resolve();
    const t = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve();
    }, 5000);
    proc.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
    proc.kill('SIGTERM');
  });
}

async function readJsonBody(
  req: IncomingMessage
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
    string,
    unknown
  >;
}

function listenOnRandomPort(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(0, () => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Server did not listen on a TCP port'));
        return;
      }
      resolve(`http://localhost:${(address as AddressInfo).port}/mcp`);
    });
  });
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

describe('Server scenario negative tests', () => {
  describe('dns-rebinding-protection', () => {
    let serverProcess: ChildProcess | null = null;
    const PORT = 3004;

    beforeAll(async () => {
      serverProcess = await startServer(
        path.join(
          process.cwd(),
          'examples/servers/typescript/no-dns-rebinding-protection.ts'
        ),
        PORT
      );
    }, 35000);

    afterAll(async () => {
      await stopServer(serverProcess);
    });

    it('emits FAILURE against a server without rebinding protection', async () => {
      const scenario = new DNSRebindingProtectionScenario();
      const checks = await scenario.run(
        testContext(`http://localhost:${PORT}/mcp`, STATEFUL)
      );

      const rebindingCheck = checks.find(
        (c) => c.id === 'localhost-host-rebinding-rejected'
      );
      expect(rebindingCheck?.status).toBe('FAILURE');
    }, 10000);

    it('sends initialized notification after a successful dated initialize', async () => {
      const requests: Array<{
        method?: string;
        host?: string;
        origin?: string;
        sessionId?: string;
      }> = [];
      const sessionId = 'session-338';
      const server = createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/mcp') {
          res.writeHead(404).end();
          return;
        }

        const body = await readJsonBody(req);
        const method =
          typeof body.method === 'string' ? body.method : undefined;
        requests.push({
          method,
          host: req.headers.host,
          origin:
            typeof req.headers.origin === 'string'
              ? req.headers.origin
              : undefined,
          sessionId:
            typeof req.headers['mcp-session-id'] === 'string'
              ? req.headers['mcp-session-id']
              : undefined
        });

        if (
          req.headers.host === 'evil.example.com' ||
          req.headers.origin === 'http://evil.example.com'
        ) {
          res
            .writeHead(403, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: 'forbidden' }));
          return;
        }

        if (method === 'initialize') {
          res
            .writeHead(200, {
              'Content-Type': 'application/json',
              'Mcp-Session-Id': sessionId
            })
            .end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  protocolVersion: STATEFUL,
                  capabilities: {},
                  serverInfo: {
                    name: 'dns-rebinding-lifecycle-test',
                    version: '1.0.0'
                  }
                }
              })
            );
          return;
        }

        if (method === 'notifications/initialized') {
          res.writeHead(
            req.headers['mcp-session-id'] === sessionId ? 202 : 400
          );
          res.end();
          return;
        }

        res.writeHead(500).end();
      });

      const serverUrl = await listenOnRandomPort(server);
      try {
        const checks = await new DNSRebindingProtectionScenario().run(
          testContext(serverUrl, STATEFUL)
        );

        expect(
          checks.find((c) => c.id === 'localhost-host-rebinding-rejected')
            ?.status
        ).toBe('SUCCESS');
        expect(
          checks.find((c) => c.id === 'localhost-host-valid-accepted')?.status
        ).toBe('SUCCESS');

        const validHost = new URL(serverUrl).host;
        expect(requests).toEqual([
          expect.objectContaining({
            method: 'initialize',
            host: 'evil.example.com',
            origin: 'http://evil.example.com'
          }),
          expect.objectContaining({
            method: 'initialize',
            host: validHost,
            origin: `http://${validHost}`
          }),
          expect.objectContaining({
            method: 'notifications/initialized',
            host: validHost,
            origin: `http://${validHost}`,
            sessionId
          })
        ]);
      } finally {
        await closeHttpServer(server);
      }
    }, 10000);

    it('does not send initialized notification for the stateless discover probe', async () => {
      const methods: Array<string | undefined> = [];
      const server = createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/mcp') {
          res.writeHead(404).end();
          return;
        }

        const body = await readJsonBody(req);
        const method =
          typeof body.method === 'string' ? body.method : undefined;
        methods.push(method);

        if (
          req.headers.host === 'evil.example.com' ||
          req.headers.origin === 'http://evil.example.com'
        ) {
          res
            .writeHead(403, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: 'forbidden' }));
          return;
        }

        if (method === 'server/discover') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {}
            })
          );
          return;
        }

        res.writeHead(500).end();
      });

      const serverUrl = await listenOnRandomPort(server);
      try {
        const checks = await new DNSRebindingProtectionScenario().run(
          testContext(serverUrl, STATELESS)
        );

        expect(
          checks.find((c) => c.id === 'localhost-host-rebinding-rejected')
            ?.status
        ).toBe('SUCCESS');
        expect(
          checks.find((c) => c.id === 'localhost-host-valid-accepted')?.status
        ).toBe('SUCCESS');
        expect(methods).toEqual(['server/discover', 'server/discover']);
      } finally {
        await closeHttpServer(server);
      }
    }, 10000);
  });

  describe('sep-2164-resource-not-found', () => {
    let serverProcess: ChildProcess | null = null;
    const PORT = 3005;

    beforeAll(async () => {
      serverProcess = await startServer(
        path.join(
          process.cwd(),
          'examples/servers/typescript/sep-2164-empty-contents.ts'
        ),
        PORT
      );
    }, 35000);

    afterAll(async () => {
      await stopServer(serverProcess);
    });

    it('emits FAILURE for no-empty-contents and WARNING for error-code against a server returning empty contents', async () => {
      const scenario = new ResourcesNotFoundErrorScenario();
      const checks = await scenario.run(
        testContext(`http://localhost:${PORT}/mcp`, STATELESS)
      );

      const noEmpty = checks.find((c) => c.id === 'sep-2164-no-empty-contents');
      expect(noEmpty?.status).toBe('FAILURE');

      const errorCode = checks.find((c) => c.id === 'sep-2164-error-code');
      expect(errorCode?.status).toBe('WARNING');
    }, 10000);
  });

  describe('sep-2549-caching-hints', () => {
    let serverProcess: ChildProcess | null = null;
    const PORT = 3006;

    beforeAll(async () => {
      serverProcess = await startServer(
        path.join(
          process.cwd(),
          'examples/servers/typescript/sep-2549-no-caching-hints.ts'
        ),
        PORT
      );
    }, 35000);

    afterAll(async () => {
      await stopServer(serverProcess);
    });

    it('emits FAILURE for presence checks against a server without caching hints', async () => {
      const scenario = new CachingScenario();
      const checks = await scenario.run(
        testContext(`http://localhost:${PORT}/mcp`, STATELESS)
      );

      // Should have at least 7 checks (5 presence + 2 aggregate)
      expect(checks.length).toBeGreaterThanOrEqual(7);

      const presenceCheckIds = [
        'sep-2549-tools-list-caching-hints',
        'sep-2549-prompts-list-caching-hints',
        'sep-2549-resources-list-caching-hints',
        'sep-2549-resources-templates-list-caching-hints',
        'sep-2549-resources-read-caching-hints'
      ];

      for (const checkId of presenceCheckIds) {
        const check = checks.find((c) => c.id === checkId);
        expect(check).toBeDefined();
        expect(check?.status).toBe('FAILURE');
      }

      // This fixture's whole point is omitting the caching hints the draft
      // schema requires, so its responses are wire-schema-invalid by design.
      expect(takeWireViolations().violations.length).toBeGreaterThan(0);
    }, 15000);
  });

  describe('json-schema-2020-12 (SEP-2106)', () => {
    let serverProcess: ChildProcess | null = null;
    const PORT = 3007;

    beforeAll(async () => {
      serverProcess = await startServer(
        path.join(
          process.cwd(),
          'examples/servers/typescript/sep-2106-stripped-schema.ts'
        ),
        PORT
      );
    }, 35000);

    afterAll(async () => {
      await stopServer(serverProcess);
    });

    it('flags SEP-2106 keyword-preservation checks against a server that strips the 2020-12 vocabulary', async () => {
      const scenario = new JsonSchema2020_12Scenario();
      const checks = await scenario.run(
        testContext(`http://localhost:${PORT}/mcp`, STATEFUL)
      );

      // The tool is still advertised, so it must be found...
      const found = checks.find(
        (c) => c.id === 'json-schema-2020-12-tool-found'
      );
      expect(found?.status).toBe('SUCCESS');

      // ...but the stripped 2020-12 keywords must be flagged. This fixture is
      // driven at 2025-11-25 (before SEP-2106), so the soft version gate
      // reports SKIPPED rather than FAILURE; see sep2106KeywordCheckStatus.
      const composition = checks.find(
        (c) => c.id === 'sep-2106-composition-keywords-preserved'
      );
      expect(composition?.status).toBe('SKIPPED');

      const conditional = checks.find(
        (c) => c.id === 'sep-2106-conditional-keywords-preserved'
      );
      expect(conditional?.status).toBe('SKIPPED');

      const anchor = checks.find(
        (c) => c.id === 'sep-2106-anchor-keyword-preserved'
      );
      expect(anchor?.status).toBe('SKIPPED');
    }, 10000);
  });

  describe('tools-list-deterministic-order', () => {
    let serverProcess: ChildProcess | null = null;
    const PORT = 3008;

    beforeAll(async () => {
      serverProcess = await startServer(
        path.join(
          process.cwd(),
          'examples/servers/typescript/tools-list-rotated-order.ts'
        ),
        PORT
      );
    }, 35000);

    afterAll(async () => {
      await stopServer(serverProcess);
    });

    it('emits WARNING for deterministic-order while tools-list still passes against a server that rotates its tool list', async () => {
      const scenario = new ToolsListScenario();
      const checks = await scenario.run(
        testContext(`http://localhost:${PORT}/mcp`, STATELESS)
      );

      const list = checks.find((c) => c.id === 'tools-list');
      expect(list?.status).toBe('SUCCESS');

      const order = checks.find(
        (c) => c.id === 'tools-list-deterministic-order'
      );
      expect(order?.status).toBe('WARNING');
      expect(order?.errorMessage).toMatch(/different order/);
      expect(order?.details).toMatchObject({ toolCount: 4, probes: 3 });
      expect(order?.details?.untestable).toBeUndefined();
    }, 10000);
  });

  describe('tools-name-format', () => {
    let serverProcess: ChildProcess | null = null;
    const PORT = 3009;

    beforeAll(async () => {
      serverProcess = await startServer(
        path.join(
          process.cwd(),
          'examples/servers/typescript/invalid-tool-names.ts'
        ),
        PORT
      );
    }, 35000);

    afterAll(async () => {
      await stopServer(serverProcess);
    });

    it('emits WARNING for tools-name-format against a server advertising invalid tool names', async () => {
      const scenario = new ToolsListScenario();
      const checks = await scenario.run(
        testContext(`http://localhost:${PORT}/mcp`, '2025-11-25')
      );

      const formatCheck = checks.find((c) => c.id === 'tools-name-format');
      expect(formatCheck?.status).toBe('WARNING');
      expect(formatCheck?.errorMessage).toContain('bad tool name');
      expect(formatCheck?.details).toMatchObject({
        results: expect.objectContaining({
          'bad tool name': expect.stringMatching(/invalid:/)
        })
      });
    }, 10000);
  });

  describe('sep2106KeywordCheckStatus (soft version gate)', () => {
    it('passes preserved keywords at any target version', () => {
      expect(sep2106KeywordCheckStatus(true, STATELESS)).toBe('SUCCESS');
      expect(sep2106KeywordCheckStatus(true, STATEFUL)).toBe('SUCCESS');
    });

    it('fails stripped keywords only from 2026-07-28 onward', () => {
      expect(sep2106KeywordCheckStatus(false, STATELESS)).toBe('FAILURE');
      expect(sep2106KeywordCheckStatus(false, DRAFT_SPEC_VERSION)).toBe(
        'FAILURE'
      );
      expect(sep2106KeywordCheckStatus(false, STATEFUL)).toBe('SKIPPED');
    });
  });

  describe('sep-2127-server-card', () => {
    let serverProcess: ChildProcess | null = null;
    const PORT = 3010;
    const base = `http://localhost:${PORT}`;
    const statusOf = (checks: { id: string; status: string }[], id: string) =>
      checks.find((c) => c.id === id)?.status;
    const run = (url: string) =>
      new ServerCardScenario().run(testContext(url, DRAFT_PROTOCOL_VERSION));

    beforeAll(async () => {
      serverProcess = await startServer(
        path.join(
          process.cwd(),
          'examples/servers/typescript/sep-2127-server-card-fixture.ts'
        ),
        PORT
      );
    }, 35000);

    afterAll(async () => {
      await stopServer(serverProcess);
    });

    it('passes every check against a correct card that agrees with server/discover', async () => {
      const checks = await run(`${base}/good/mcp`);
      expect(checks.length).toBe(17);
      for (const c of checks)
        expect([c.id, c.status]).toEqual([c.id, 'SUCCESS']);
      expect(takeWireViolations().violations).toEqual([]);
    }, 15000);

    it('passes every check with a trailing slash on the server URL', async () => {
      const checks = await run(`${base}/good/mcp/`);
      expect(checks.length).toBe(17);
      for (const c of checks)
        expect([c.id, c.status]).toEqual([c.id, 'SUCCESS']);
      takeWireViolations();
    }, 15000);

    it('fails an HTML page at the card location instead of skipping it', async () => {
      const checks = await run(`${base}/html/mcp`);
      expect(statusOf(checks, 'sep-2127-card-schema-valid')).toBe('FAILURE');
      expect(statusOf(checks, 'sep-2127-card-media-type')).toBe('WARNING');
      for (const id of [
        'sep-2127-cors-allow-origin',
        'sep-2127-cors-expose-headers',
        'sep-2127-cors-preflight',
        'sep-2127-cors-allow-methods',
        'sep-2127-cors-allow-headers'
      ]) {
        expect(statusOf(checks, id)).toBe('FAILURE');
      }
      expect(statusOf(checks, 'sep-2127-cache-control')).toBe('WARNING');
      expect(checks.some((c) => c.status === 'SKIPPED')).toBe(false);
      takeWireViolations();
    }, 15000);

    it('warns on every field where the card contradicts server/discover', async () => {
      const checks = await run(`${base}/contradict/mcp`);
      for (const id of [
        'sep-2127-card-schema-valid',
        'sep-2127-cors-allow-origin',
        'sep-2127-cors-preflight',
        'sep-2127-cors-allow-methods',
        'sep-2127-cors-allow-headers',
        'sep-2127-if-none-match'
      ]) {
        expect(statusOf(checks, id)).toBe('SUCCESS');
      }
      for (const id of [
        'sep-2127-consistent-transport',
        'sep-2127-consistent-protocol-version',
        'sep-2127-consistent-version',
        'sep-2127-consistent-name',
        'sep-2127-consistent-title',
        'sep-2127-consistent-description'
      ]) {
        expect(statusOf(checks, id)).toBe('WARNING');
      }
      // The fixture's server/discover is wire-valid: only the card is wrong.
      expect(takeWireViolations().violations).toEqual([]);
    }, 15000);

    it('warns unless Cache-Control has both public and max-age=3600, naming what it got', async () => {
      for (const [p, got] of [
        ['cache', 'max-age=600'],
        ['cachepub', 'public, max-age=600'],
        ['cacheage', 'max-age=3600']
      ] as const) {
        const checks = await run(`${base}/${p}/mcp`);
        const cache = checks.find((c) => c.id === 'sep-2127-cache-control');
        expect([p, cache?.status]).toEqual([p, 'WARNING']);
        expect(cache?.errorMessage).toContain(`"${got}"`);
        expect(cache?.errorMessage).toContain('public, max-age=3600');
        for (const c of checks.filter((c) => c.id !== 'sep-2127-cache-control'))
          expect([p, c.id, c.status]).toEqual([p, c.id, 'SUCCESS']);
      }
      takeWireViolations();
    }, 30000);

    it('accepts public and max-age=3600 in any case, among other directives', async () => {
      const checks = await run(`${base}/cachemixed/mcp`);
      for (const c of checks)
        expect([c.id, c.status]).toEqual([c.id, 'SUCCESS']);
      takeWireViolations();
    }, 15000);

    it('skips, not fails, when a no-card server rejects the probe Origin', async () => {
      const checks = await run(`${base}/originguard/mcp`);
      expect(checks.length).toBe(17);
      expect(checks.every((c) => c.status === 'SKIPPED')).toBe(true);
    }, 15000);

    it('follows a same-origin redirect and grades the card it reaches', async () => {
      const checks = await run(`${base}/redirect/mcp`);
      for (const id of [
        'sep-2127-card-schema-valid',
        'sep-2127-card-media-type',
        'sep-2127-cors-allow-origin',
        'sep-2127-cors-expose-headers',
        'sep-2127-cors-preflight',
        'sep-2127-cache-control',
        'sep-2127-etag',
        'sep-2127-if-none-match'
      ]) {
        expect([id, statusOf(checks, id)]).toEqual([id, 'SUCCESS']);
      }
      takeWireViolations();
    }, 15000);

    it('grades CORS at the reserved location: a redirect without CORS fails it', async () => {
      const checks = await run(`${base}/redirectnocors/mcp`);
      expect(statusOf(checks, 'sep-2127-card-schema-valid')).toBe('SUCCESS');
      expect(statusOf(checks, 'sep-2127-cors-allow-origin')).toBe('FAILURE');
      expect(statusOf(checks, 'sep-2127-cors-preflight')).toBe('FAILURE');
      takeWireViolations();
    }, 15000);

    it('fails the GET CORS checks when a card rejects a foreign Origin, naming the status', async () => {
      const checks = await run(`${base}/origin403/mcp`);
      expect(statusOf(checks, 'sep-2127-card-schema-valid')).toBe('SUCCESS');
      for (const id of [
        'sep-2127-cors-allow-origin',
        'sep-2127-cors-expose-headers'
      ]) {
        const c = checks.find((x) => x.id === id);
        expect([id, c?.status]).toEqual([id, 'FAILURE']);
        expect(c?.errorMessage).toMatch(
          /^The GET with Origin answered HTTP 403/
        );
      }
      takeWireViolations();
    }, 15000);

    it('reads the CORS headers from the GET that carries an Origin', async () => {
      const checks = await run(`${base}/corswithorigin/mcp`);
      for (const c of checks)
        expect([c.id, c.status]).toEqual([c.id, 'SUCCESS']);
      takeWireViolations();
    }, 15000);

    it('fails a redirect to another origin, saying it is not followed', async () => {
      const checks = await run(`${base}/xredirect/mcp`);
      const schema = checks.find((c) => c.id === 'sep-2127-card-schema-valid');
      expect(schema?.status).toBe('FAILURE');
      expect(schema?.errorMessage).toContain('another origin');
      expect(schema?.errorMessage).toContain('not followed');
      expect(checks.some((c) => c.status === 'SKIPPED')).toBe(false);
      expect(checks.some((c) => c.status === 'SUCCESS')).toBe(false);
    }, 15000);

    it('skips every check when the card path answers "no card" (400, 404, 405, 406, 410)', async () => {
      for (const p of [
        'none',
        'nomethod',
        'badrequest',
        'notacceptable',
        'gone'
      ]) {
        const checks = await run(`${base}/${p}/mcp`);
        expect(checks.length).toBe(17);
        expect(checks.every((c) => c.status === 'SKIPPED')).toBe(true);
      }
    }, 15000);

    it('fails on any other status at the card location, naming it', async () => {
      for (const [p, code] of [
        ['auth', 401],
        ['forbidden', 403],
        ['proxyauth', 407],
        ['ratelimit', 429],
        ['broken', 500]
      ] as const) {
        const checks = await run(`${base}/${p}/mcp`);
        expect(checks.length).toBe(17);
        const schema = checks.find(
          (c) => c.id === 'sep-2127-card-schema-valid'
        );
        expect(schema?.status).toBe('FAILURE');
        expect(schema?.errorMessage).toContain(`HTTP ${code}`);
        expect(schema?.errorMessage).toContain('neither a card');
        expect(checks.some((c) => c.status === 'SKIPPED')).toBe(false);
        expect(checks.some((c) => c.status === 'SUCCESS')).toBe(false);
      }
    }, 15000);

    it('fails, rather than throws, when nothing answers', async () => {
      // A port the OS just handed out and we closed: nothing listens on it.
      // `localhost` makes undici try ::1 and 127.0.0.1, whose AggregateError
      // has an empty message; the check must still name the cause.
      const probe = createServer();
      await new Promise<void>((r) => probe.listen(0, r));
      const freePort = (probe.address() as AddressInfo).port;
      await new Promise<void>((r) => probe.close(() => r()));

      const checks = await run(`http://localhost:${freePort}/mcp`);
      expect(checks.length).toBe(17);
      const schema = checks.find((c) => c.id === 'sep-2127-card-schema-valid');
      expect(schema?.status).toBe('FAILURE');
      expect(schema?.errorMessage).toMatch(/failed: \S/);
    }, 15000);
  });
});
