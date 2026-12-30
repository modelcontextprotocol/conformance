import { spawn, type ChildProcess } from 'child_process';
import http from 'http';
import { createServer as createNetServer, type AddressInfo } from 'net';
import path from 'path';
import * as jose from 'jose';
import { testContext } from '../../../connection/testing';
import type { ConformanceCheck } from '../../../types';
import {
  AUTH_SERVER_URL_ENV,
  TokenValidationScenario
} from './token-validation';

// The fixtures below speak both wires; the SDK-based example server speaks
// the stateful one and answers `server/discover` for the stateless one.
const STATEFUL = '2025-11-25' as const;
const STATELESS = '2026-07-28' as const;

const VALID = 'server-token-valid-accepted';
const WRONG_AUDIENCE = 'server-token-audience-validation';
const MISSING_AUDIENCE = 'server-token-missing-audience-rejected';
const EXPIRED = 'server-token-expired-rejected';
const BAD_SIGNATURE = 'server-token-invalid-signature-rejected';
const ALL = [VALID, WRONG_AUDIENCE, MISSING_AUDIENCE, EXPIRED, BAD_SIGNATURE];

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/** An issuer on a free loopback port for the scenario's mock AS to take. */
async function freeIssuer(host = 'localhost'): Promise<string> {
  return `http://${host}:${await getFreePort()}`;
}

type Flaw =
  | 'skip-audience'
  | 'allow-missing-audience'
  | 'skip-expiry'
  | 'skip-signature'
  | 'reject-all'
  | 'reject-with-403'
  | 'accept-anything'
  | 'errors-in-band';

interface FixtureOptions {
  /** The issuer this server trusts. */
  issuer: string;
  port?: number;
  validation?: 'jwks' | 'introspection';
  flaw?: Flaw;
  /** Which requests need a token. */
  protect?: 'everything' | 'tools/list' | 'tools/call' | 'nothing';
  publishMetadata?: boolean;
  authorizationServers?: string[];
  /** `resource` in the metadata, and the audience tokens must carry. */
  resource?: (endpoint: string) => string;
  /** Audience tokens must carry when it differs from the published resource. */
  expectedAudience?: (endpoint: string) => string;
  requiredScope?: string;
  /** Name the required scope in the 401 challenge. */
  challengeScope?: boolean;
  scopesSupported?: string[];
  tools?: string[];
  /** Answer with SSE; 'open' never ends the stream. */
  sse?: 'closed' | 'open';
  /** Fetch the issuer's keys at startup, so it has to be up already. */
  eagerKeys?: boolean;
  /** Answer every request that has no token with this status. */
  unauthenticatedStatus?: number;
  /** Answer every request that got past authorization with this status. */
  authorizedStatus?: number;
  /** Serve the endpoint at `/mcp/` and redirect `/mcp` to it. */
  redirect?: boolean;
}

interface Fixture {
  url: string;
  toolCalls: number;
  sessionsOpened: number;
  sessionsClosed: number;
  close(): Promise<void>;
}

class Refused extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly error: string,
    readonly scope?: string
  ) {
    super(error);
  }
}

/**
 * A small MCP server acting as an OAuth resource server, with switches for
 * the ways token validation goes wrong.
 */
async function startFixture(options: FixtureOptions): Promise<Fixture> {
  const base = options.issuer.replace(/\/+$/, '');
  const protect = options.protect ?? 'everything';
  const publishMetadata = options.publishMetadata ?? true;
  const tools = options.tools ?? ['test_simple_text'];

  let keys: ReturnType<typeof jose.createLocalJWKSet> | undefined;
  const getKeys = async () => {
    if (!keys) {
      const response = await fetch(`${base}/jwks`);
      keys = jose.createLocalJWKSet(
        (await response.json()) as jose.JSONWebKeySet
      );
    }
    return keys;
  };
  if (options.eagerKeys) await getKeys();

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, resolve);
  });
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  const endpoint = `${origin}/mcp`;
  const metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
  const resource = options.resource?.(endpoint) ?? endpoint;
  const expectedAudience = options.expectedAudience?.(endpoint) ?? resource;

  const fixture: Fixture = {
    url: endpoint,
    toolCalls: 0,
    sessionsOpened: 0,
    sessionsClosed: 0,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };

  async function authenticate(token: string): Promise<void> {
    if (options.flaw === 'reject-all') throw new Refused(401, 'invalid_token');
    if (options.flaw === 'accept-anything') return;

    let claims: jose.JWTPayload;
    if (options.validation === 'introspection') {
      const response = await fetch(`${base}/introspect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString()
      });
      const result = (await response.json()) as jose.JWTPayload & {
        active?: boolean;
      };
      if (!result.active) throw new Refused(401, 'invalid_token');
      claims = result;
    } else if (options.flaw === 'skip-signature') {
      claims = jose.decodeJwt(token);
    } else {
      try {
        const { payload } = await jose.compactVerify(token, await getKeys());
        claims = JSON.parse(new TextDecoder().decode(payload));
      } catch {
        throw new Refused(401, 'invalid_token');
      }
    }

    if (claims.iss !== options.issuer) throw new Refused(401, 'invalid_token');
    const now = Math.floor(Date.now() / 1000);
    if (
      options.flaw !== 'skip-expiry' &&
      !(typeof claims.exp === 'number' && claims.exp > now)
    ) {
      throw new Refused(401, 'invalid_token');
    }

    const audiences = ([] as string[]).concat(claims.aud ?? []);
    const audienceStatus = options.flaw === 'reject-with-403' ? 403 : 401;
    if (options.flaw !== 'skip-audience') {
      if (audiences.length === 0) {
        if (options.flaw !== 'allow-missing-audience') {
          throw new Refused(audienceStatus, 'invalid_token');
        }
      } else if (!audiences.includes(expectedAudience)) {
        throw new Refused(audienceStatus, 'invalid_token');
      }
    }

    const granted =
      typeof claims.scope === 'string' ? claims.scope.split(' ') : [];
    if (options.requiredScope && !granted.includes(options.requiredScope)) {
      throw new Refused(403, 'insufficient_scope', options.requiredScope);
    }
  }

  function refuse(res: http.ServerResponse, refusal?: Refused): void {
    const params: string[] = [];
    if (refusal) params.push(`error="${refusal.error}"`);
    if (refusal?.scope) {
      params.push(`scope="${refusal.scope}"`);
    } else if (!refusal && options.requiredScope && options.challengeScope) {
      // The description comes first and mentions a scope of its own, which a
      // careless parser would pick up instead of the real parameter.
      params.push('error_description="ask for scope=decoy, not this"');
      params.push(`scope="${options.requiredScope}"`);
    }
    if (publishMetadata) params.push(`resource_metadata="${metadataUrl}"`);
    res.writeHead(refusal?.status ?? 401, {
      'WWW-Authenticate': `Bearer ${params.join(', ')}`,
      'Content-Type': 'application/json'
    });
    res.end(JSON.stringify({ error: refusal?.error ?? 'unauthorized' }));
  }

  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const pathname = new URL(req.url ?? '/', origin).pathname;
    if (pathname.startsWith('/.well-known/oauth-protected-resource')) {
      if (!publishMetadata) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          resource,
          authorization_servers: options.authorizationServers ?? [
            options.issuer
          ],
          ...(options.scopesSupported
            ? { scopes_supported: options.scopesSupported }
            : {})
        })
      );
      return;
    }
    if (options.redirect && pathname === '/mcp') {
      res.writeHead(307, { Location: '/mcp/' }).end();
      return;
    }
    if (pathname !== (options.redirect ? '/mcp/' : '/mcp')) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'DELETE') {
      fixture.sessionsClosed += 1;
      res.writeHead(200).end();
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string };
    };

    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (token === undefined && options.unauthenticatedStatus) {
      res.writeHead(options.unauthenticatedStatus).end();
      return;
    }
    if (protect === 'everything' || protect === body.method) {
      if (token === undefined) return refuse(res);
      try {
        await authenticate(token);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        if (options.flaw === 'errors-in-band') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              error: { code: -32001, message: 'Unauthorized' }
            })
          );
          return;
        }
        return refuse(res, error);
      }
    }

    if (options.authorizedStatus) {
      res.writeHead(options.authorizedStatus).end();
      return;
    }

    const reply = (
      result: Record<string, unknown>,
      headers: Record<string, string> = {}
    ): void => {
      const message = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
      if (!options.sse) {
        res.writeHead(200, { 'Content-Type': 'application/json', ...headers });
        res.end(message);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', ...headers });
      res.write(`: keep-alive\n\nevent: message\ndata: ${message}\n\n`);
      if (options.sse === 'closed') res.end();
    };

    switch (body.method) {
      case 'initialize':
        fixture.sessionsOpened += 1;
        return reply(
          {
            protocolVersion: body.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'token-validation-fixture', version: '1.0.0' }
          },
          { 'Mcp-Session-Id': `session-${fixture.sessionsOpened}` }
        );
      case 'notifications/initialized':
        res.writeHead(202).end();
        return;
      case 'server/discover':
        return reply({
          resultType: 'complete',
          supportedVersions: [STATELESS],
          capabilities: { tools: {} }
        });
      case 'tools/list':
        return reply({
          tools: tools.map((name) => ({
            name,
            inputSchema: { type: 'object' }
          }))
        });
      case 'tools/call':
        fixture.toolCalls += 1;
        return reply({ content: [{ type: 'text', text: 'ok' }] });
      default:
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32601, message: 'Method not found' }
          })
        );
    }
  }

  return fixture;
}

const statusOf = (checks: ConformanceCheck[], id: string) =>
  checks.find((check) => check.id === id)?.status;
const messageOf = (checks: ConformanceCheck[], id: string) =>
  checks.find((check) => check.id === id)?.errorMessage ?? '';

/** Exactly the five checks, with `failing` failed and the rest passing. */
function expectResults(checks: ConformanceCheck[], failing: string[]): void {
  expect(checks.map((check) => check.id)).toEqual(ALL);
  for (const id of ALL) {
    expect([id, statusOf(checks, id)]).toEqual([
      id,
      failing.includes(id) ? 'FAILURE' : 'SUCCESS'
    ]);
  }
}

/** Every check failed as not testable, for a reason matching `reason`. */
function expectUntestable(checks: ConformanceCheck[], reason: RegExp): void {
  expect(checks.map((check) => check.id)).toEqual(ALL);
  for (const check of checks) {
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toMatch(/^Not testable: /);
    expect(check.errorMessage).toMatch(reason);
    expect(check.details?.untestable).toBe(true);
  }
}

describe('server-token-validation', () => {
  const scenario = new TokenValidationScenario();
  let fixture: Fixture | undefined;

  const run = async (
    options: FixtureOptions,
    specVersion: typeof STATEFUL | typeof STATELESS = STATEFUL
  ): Promise<ConformanceCheck[]> => {
    fixture = await startFixture(options);
    return scenario.run(testContext(fixture.url, specVersion));
  };

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fixture?.close();
    fixture = undefined;
  });

  describe.each([STATEFUL, STATELESS])('at %s', (specVersion) => {
    it('passes a server that validates tokens against the JWKS', async () => {
      const checks = await run({ issuer: await freeIssuer() }, specVersion);
      expectResults(checks, []);
    });

    it('passes a server that validates tokens through introspection', async () => {
      const checks = await run(
        { issuer: await freeIssuer(), validation: 'introspection' },
        specVersion
      );
      expectResults(checks, []);
    });

    it('fails only the audience checks when the audience is never checked', async () => {
      const checks = await run(
        { issuer: await freeIssuer(), flaw: 'skip-audience' },
        specVersion
      );
      expectResults(checks, [WRONG_AUDIENCE, MISSING_AUDIENCE]);
      expect(messageOf(checks, WRONG_AUDIENCE)).toMatch(
        /did not reject a token/
      );
    });

    it('fails only the missing-audience check when a token without aud gets through', async () => {
      const checks = await run(
        { issuer: await freeIssuer(), flaw: 'allow-missing-audience' },
        specVersion
      );
      expectResults(checks, [MISSING_AUDIENCE]);
    });

    it('fails only the expiry check when expiry is never checked', async () => {
      const checks = await run(
        { issuer: await freeIssuer(), flaw: 'skip-expiry' },
        specVersion
      );
      expectResults(checks, [EXPIRED]);
    });

    it('fails only the signature check when signatures are never verified', async () => {
      const checks = await run(
        { issuer: await freeIssuer(), flaw: 'skip-signature' },
        specVersion
      );
      expectResults(checks, [BAD_SIGNATURE]);
    });

    it('finds the protected request when only tools/list needs a token', async () => {
      const checks = await run(
        { issuer: await freeIssuer(), protect: 'tools/list' },
        specVersion
      );
      expectResults(checks, []);
      expect(checks[0].details?.request).toBe('tools/list');
    });

    it('finds the protected request when only the fixture tool needs a token', async () => {
      const checks = await run(
        { issuer: await freeIssuer(), protect: 'tools/call', sse: 'closed' },
        specVersion
      );
      expectResults(checks, []);
      expect(checks[0].details?.request).toBe('tools/call');
      // Only the valid token reaches the tool.
      expect(fixture?.toolCalls).toBe(1);
    });

    it('still catches a missing audience check behind tools/call', async () => {
      const checks = await run(
        {
          issuer: await freeIssuer(),
          protect: 'tools/call',
          flaw: 'skip-audience'
        },
        specVersion
      );
      expectResults(checks, [WRONG_AUDIENCE, MISSING_AUDIENCE]);
    });

    it('skips a server that does not use authorization', async () => {
      const checks = await run(
        {
          issuer: await freeIssuer(),
          protect: 'nothing',
          publishMetadata: false
        },
        specVersion
      );
      expect(checks.map((check) => check.id)).toEqual(ALL);
      for (const check of checks) {
        expect(check.status).toBe('SKIPPED');
        expect(check.errorMessage).toMatch(/Authorization is optional/);
      }
    });
  });

  it('fails every rejection check when any bearer token gets in', async () => {
    const checks = await run({
      issuer: await freeIssuer(),
      flaw: 'accept-anything'
    });
    expectResults(checks, [
      WRONG_AUDIENCE,
      MISSING_AUDIENCE,
      EXPIRED,
      BAD_SIGNATURE
    ]);
  });

  it('fails a server that reports bad tokens inside a 200 instead of with a 401', async () => {
    const checks = await run({
      issuer: await freeIssuer(),
      flaw: 'errors-in-band'
    });
    expectResults(checks, [
      WRONG_AUDIENCE,
      MISSING_AUDIENCE,
      EXPIRED,
      BAD_SIGNATURE
    ]);
    expect(messageOf(checks, EXPIRED)).toMatch(
      /did not reject an expired token: initialize returned HTTP 200/
    );
  });

  it('follows a redirect to the endpoint and keeps the token on it', async () => {
    const checks = await run({ issuer: await freeIssuer(), redirect: true });
    expectResults(checks, []);
  });

  it('reports a rejection with the wrong status separately from an acceptance', async () => {
    const checks = await run({
      issuer: await freeIssuer(),
      flaw: 'reject-with-403'
    });
    expectResults(checks, [WRONG_AUDIENCE, MISSING_AUDIENCE]);
    expect(messageOf(checks, WRONG_AUDIENCE)).toMatch(
      /turned away .* with HTTP 403\. Invalid or expired tokens MUST receive HTTP 401/
    );
  });

  it('does not credit a server that turns every token away', async () => {
    const checks = await run({
      issuer: await freeIssuer(),
      flaw: 'reject-all'
    });
    expectResults(checks, ALL);
    expect(messageOf(checks, VALID)).toMatch(
      /Expected a 2xx for a valid token on initialize, got HTTP 401\. The server did not fetch/
    );
    for (const id of [
      WRONG_AUDIENCE,
      MISSING_AUDIENCE,
      EXPIRED,
      BAD_SIGNATURE
    ]) {
      expect(messageOf(checks, id)).toMatch(
        /^Not testable: the valid token was not accepted either/
      );
    }
  });

  it('does not blame the token when the server refuses the request itself', async () => {
    const checks = await run({
      issuer: await freeIssuer(),
      authorizedStatus: 400
    });
    expectResults(checks, ALL);
    expect(messageOf(checks, VALID)).toMatch(
      /got HTTP 400\. That is not an authorization error/
    );
    expect(messageOf(checks, EXPIRED)).toMatch(/^Not testable: /);
  });

  describe('scope', () => {
    it('uses the scope named in the 401 challenge', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        requiredScope: 'tools:read',
        challengeScope: true,
        scopesSupported: ['something:else']
      });
      expectResults(checks, []);
      expect(checks[0].details).toMatchObject({
        scope: 'tools:read',
        scopeSource: 'WWW-Authenticate challenge'
      });
    });

    it('falls back to scopes_supported', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        requiredScope: 'tools:read',
        scopesSupported: ['tools:read', 'tools:write']
      });
      expectResults(checks, []);
      expect(checks[0].details).toMatchObject({
        scope: 'tools:read tools:write',
        scopeSource: 'scopes_supported'
      });
    });

    it('steps up once when the server answers insufficient_scope', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        requiredScope: 'tools:read'
      });
      expectResults(checks, []);
      expect(checks[0].details?.scope).toBe('tools:read');
    });

    it('mints no scope claim when the server asks for none', async () => {
      const checks = await run({ issuer: await freeIssuer() });
      expectResults(checks, []);
      expect(checks[0].details).toMatchObject({
        scope: null,
        scopeSource: 'none'
      });
    });
  });

  describe('audience', () => {
    it('uses the resource the server publishes when it covers the URL', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        resource: (endpoint) => new URL(endpoint).origin
      });
      expectResults(checks, []);
      expect(checks[0].details).toMatchObject({
        audience: new URL(fixture!.url).origin,
        audienceSource: 'Protected Resource Metadata resource'
      });
    });

    it('uses the URL under test when the published resource does not cover it', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        resource: () => 'https://mcp.example.com/mcp',
        expectedAudience: (endpoint) => endpoint
      });
      expectResults(checks, []);
      expect(checks[0].details).toMatchObject({
        audience: fixture!.url,
        audienceSource: '--url'
      });
    });

    it('says so when the published resource is why the valid token fails', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        resource: () => 'https://mcp.example.com/mcp'
      });
      expect(statusOf(checks, VALID)).toBe('FAILURE');
      expect(messageOf(checks, VALID)).toMatch(
        /names "https:\/\/mcp\.example\.com\/mcp" as the resource, which does not cover/
      );
    });
  });

  describe('when there is nothing to test against', () => {
    it('fails a server that publishes metadata but protects nothing', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        protect: 'nothing'
      });
      expectUntestable(checks, /publishes Protected Resource Metadata but/);
    });

    it('does not call tools it does not own to look for a protected one', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        protect: 'tools/call',
        tools: ['delete_everything']
      });
      expectUntestable(checks, /No request to send a token with/);
      expect(fixture?.toolCalls).toBe(0);
    });

    it('fails when the metadata lists no issuer the mock AS can serve', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        authorizationServers: ['https://login.example.com']
      });
      expectUntestable(
        checks,
        /lists https:\/\/login\.example\.com, which the mock authorization server cannot stand in for/
      );
    });

    it('fails when the server requires a token but publishes no metadata', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        publishMetadata: false
      });
      expectUntestable(checks, /publishes no Protected Resource Metadata/);
    });

    it('fails when the issuer port is already taken', async () => {
      const squatter = http.createServer();
      await new Promise<void>((resolve) =>
        squatter.listen(0, '127.0.0.1', resolve)
      );
      try {
        const port = (squatter.address() as AddressInfo).port;
        const checks = await run({ issuer: `http://127.0.0.1:${port}` });
        expectUntestable(
          checks,
          /Could not start the mock authorization server .*EADDRINUSE/
        );
      } finally {
        squatter.close();
      }
    });

    it('fails when the server cannot be reached', async () => {
      const port = await getFreePort();
      const checks = await scenario.run(
        testContext(`http://localhost:${port}/mcp`)
      );
      expectUntestable(checks, /Could not reach the server/);
    });

    it('fails when the server answers the first request with an error', async () => {
      const checks = await run({
        issuer: await freeIssuer(),
        unauthenticatedStatus: 500
      });
      expectUntestable(checks, /without a token with HTTP 500/);
    });
  });

  describe(`with ${AUTH_SERVER_URL_ENV}`, () => {
    it('has the mock AS up before the server starts', async () => {
      const issuer = await freeIssuer();
      // This server fetches its keys at startup, so it cannot start first.
      await expect(startFixture({ issuer, eagerKeys: true })).rejects.toThrow();

      vi.stubEnv(AUTH_SERVER_URL_ENV, issuer);
      const port = await getFreePort();
      const pending = scenario.run(testContext(`http://localhost:${port}/mcp`));
      await new Promise((resolve) => setTimeout(resolve, 750));
      fixture = await startFixture({ issuer, eagerKeys: true, port });

      expectResults(await pending, []);
    });

    it('wins over the issuer in the metadata', async () => {
      const issuer = await freeIssuer('127.0.0.1');
      vi.stubEnv(AUTH_SERVER_URL_ENV, issuer);
      const checks = await run({
        issuer,
        authorizationServers: ['https://login.example.com']
      });
      expectResults(checks, []);
    });

    it('fails a server that answers everything without a token', async () => {
      vi.stubEnv(AUTH_SERVER_URL_ENV, await freeIssuer());
      const checks = await run({
        issuer: 'unused',
        protect: 'nothing',
        publishMetadata: false
      });
      expectUntestable(checks, new RegExp(`${AUTH_SERVER_URL_ENV} is set but`));
    });

    it.each([
      'https://localhost:8091',
      'http://localhost',
      'http://localhost:8091/tenant',
      'http://auth.example.com:8091',
      'not a url'
    ])('rejects %s as an issuer', async (issuer) => {
      vi.stubEnv(AUTH_SERVER_URL_ENV, issuer);
      const checks = await scenario.run(testContext('http://localhost:1/mcp'));
      expectUntestable(
        checks,
        /is not an issuer the mock authorization server can serve/
      );
    });
  });

  it('closes every session it opens', async () => {
    await run({ issuer: await freeIssuer(), protect: 'tools/list' });
    expect(fixture?.sessionsOpened).toBeGreaterThan(0);
    expect(fixture?.sessionsClosed).toBe(fixture?.sessionsOpened);
  });

  it('does not wait on a response stream the server leaves open', async () => {
    const checks = await run({
      issuer: await freeIssuer(),
      protect: 'tools/call',
      sse: 'open'
    });
    expectResults(checks, []);
  });

  it('gives the same answer when run again against the same server', async () => {
    // A long-running server keeps the keys it fetched on the first run.
    fixture = await startFixture({ issuer: await freeIssuer() });
    expectResults(await scenario.run(testContext(fixture.url)), []);
    expectResults(await scenario.run(testContext(fixture.url)), []);
  });
});

describe('server-token-validation against the example server', () => {
  const scriptPath = path.join(
    process.cwd(),
    'examples/servers/typescript/auth-token-validation-server.ts'
  );
  let server: ChildProcess | undefined;

  async function startExample(breakMode?: string): Promise<string> {
    const port = await getFreePort();
    const issuer = await freeIssuer();
    // One process, so stopping it leaves nothing behind (npx does not pass
    // the signal on to the server it started).
    const child = spawn(process.execPath, ['--import', 'tsx', scriptPath], {
      env: {
        ...process.env,
        PORT: String(port),
        [AUTH_SERVER_URL_ENV]: issuer,
        ...(breakMode ? { TOKEN_VALIDATION_BREAK: breakMode } : {})
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    server = child;
    await new Promise<void>((resolve, reject) => {
      let stderr = '';
      child.stderr?.on('data', (data) => (stderr += data.toString()));
      const timeout = setTimeout(
        () => reject(new Error(`Example server did not start: ${stderr}`)),
        30000
      );
      child.stdout?.on('data', (data) => {
        if (data.toString().includes('running on')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.on('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    return `http://localhost:${port}/mcp`;
  }

  afterEach(async () => {
    const child = server;
    server = undefined;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  });

  const scenario = new TokenValidationScenario();

  it('passes on both wires', async () => {
    const url = await startExample();
    expectResults(await scenario.run(testContext(url, STATEFUL)), []);
    expectResults(await scenario.run(testContext(url, STATELESS)), []);
  }, 60000);

  it('fails the audience checks with TOKEN_VALIDATION_BREAK=skip-audience', async () => {
    const url = await startExample('skip-audience');
    expectResults(await scenario.run(testContext(url)), [
      WRONG_AUDIENCE,
      MISSING_AUDIENCE
    ]);
  }, 60000);

  it('fails the expiry check with TOKEN_VALIDATION_BREAK=skip-expiry', async () => {
    const url = await startExample('skip-expiry');
    expectResults(await scenario.run(testContext(url)), [EXPIRED]);
  }, 60000);

  it('fails the signature check with TOKEN_VALIDATION_BREAK=skip-signature', async () => {
    const url = await startExample('skip-signature');
    expectResults(await scenario.run(testContext(url)), [BAD_SIGNATURE]);
  }, 60000);
});
