import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { testContext } from '../../connection/testing';
import {
  DATED_SPEC_VERSIONS,
  DRAFT_SPEC_VERSION,
  type ConformanceCheck
} from '../../types';
import {
  isScenarioApplicableAt,
  listActiveClientScenarios,
  listClientScenariosForSpec,
  listDraftClientScenarios
} from '../index';
import { DNSRebindingProtectionScenario } from './dns-rebinding';
import { HttpRequestSecurityScenario } from './http-request-security';

const HOST_REJECTED = 'sep-3609-untrusted-host-rejected';
const REJECTION_STATUS = 'sep-3609-rejection-status';
const CORS_RESTRICTED = 'sep-3609-cors-restricted';
const CONTENT_TYPE = 'sep-3609-server-content-type';

const LOCALHOST_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

/** How the in-process server below departs from a conformant one. */
interface ServerBehavior {
  /** Status for an ordinary, well-formed request. Default 200. */
  okStatus?: number;
  /** Status for a request whose Host is not a localhost name. Default 403. */
  untrustedHostStatus?: number;
  /** Status for a POST whose media type is not application/json. Default 415. */
  badContentTypeStatus?: number;
  /** Access-Control-Allow-Origin to send for a request's Origin. Default none. */
  allowOrigin?: (origin: string | undefined) => string | undefined;
}

/**
 * A minimal stateless server: validates Host, then Content-Type, and answers
 * any JSON-RPC request with an empty result. `behavior` breaks one rule at a
 * time so each test pins a single verdict.
 */
function startTestServer(behavior: ServerBehavior = {}): Promise<Server> {
  const server = createServer((req, res) => {
    const origin =
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const allowOrigin = behavior.allowOrigin?.(origin);
    const cors: Record<string, string> =
      allowOrigin === undefined
        ? {}
        : { 'Access-Control-Allow-Origin': allowOrigin };

    let hostname: string | undefined;
    try {
      hostname = new URL(`http://${req.headers.host}`).hostname;
    } catch {
      hostname = undefined;
    }
    if (hostname === undefined || !LOCALHOST_HOSTNAMES.includes(hostname)) {
      res.writeHead(behavior.untrustedHostStatus ?? 403, cors).end();
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }

    const mediaType = (req.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (mediaType !== 'application/json') {
      res.writeHead(behavior.badContentTypeStatus ?? 415, cors).end();
      return;
    }

    req.resume();
    req.on('end', () => {
      res
        .writeHead(behavior.okStatus ?? 200, {
          ...cors,
          'Content-Type': 'application/json'
        })
        .end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function runAgainst(
  behavior: ServerBehavior,
  run: (serverUrl: string) => Promise<ConformanceCheck[]> = (serverUrl) =>
    new HttpRequestSecurityScenario().run(
      testContext(serverUrl, DRAFT_SPEC_VERSION)
    )
): Promise<ConformanceCheck[]> {
  const server = await startTestServer(behavior);
  const { port } = server.address() as AddressInfo;
  try {
    return await run(`http://localhost:${port}/mcp`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** The distinct statuses each check ID ended with. */
function statusesById(checks: ConformanceCheck[]): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const check of checks) {
    const statuses = (result[check.id] ??= []);
    if (!statuses.includes(check.status)) statuses.push(check.status);
  }
  return result;
}

describe('http-request-security (SEP-3609)', () => {
  it('passes every check against a server that follows the rules', async () => {
    const checks = await runAgainst({});

    expect(checks).toHaveLength(16);
    expect(statusesById(checks)).toEqual({
      [HOST_REJECTED]: ['SUCCESS'],
      [REJECTION_STATUS]: ['SUCCESS'],
      [CORS_RESTRICTED]: ['SUCCESS'],
      [CONTENT_TYPE]: ['SUCCESS']
    });
  });

  it('accepts 401 as the rejection status for an untrusted Host', async () => {
    const checks = await runAgainst({ untrustedHostStatus: 401 });

    expect(statusesById(checks)).toMatchObject({
      [HOST_REJECTED]: ['SUCCESS'],
      [REJECTION_STATUS]: ['SUCCESS']
    });
  });

  it.each([400, 404, 421])(
    'a %i for an untrusted Host is a rejection, but not with the required status',
    async (status) => {
      const checks = await runAgainst({ untrustedHostStatus: status });

      expect(statusesById(checks)).toEqual({
        [HOST_REJECTED]: ['SUCCESS'],
        [REJECTION_STATUS]: ['FAILURE'],
        [CORS_RESTRICTED]: ['SUCCESS'],
        [CONTENT_TYPE]: ['SUCCESS']
      });
      const failed = checks.filter((c) => c.status === 'FAILURE');
      expect(failed).toHaveLength(4);
      for (const check of failed) {
        expect(check.details?.statusCode).toBe(status);
      }
    }
  );

  it.each([400, 406, 422])(
    'a %i for a wrong Content-Type fails: the status must be 415',
    async (status) => {
      const checks = await runAgainst({ badContentTypeStatus: status });

      const contentType = checks.filter((c) => c.id === CONTENT_TYPE);
      expect(
        contentType.filter((c) => c.status === 'FAILURE').map((c) => c.name)
      ).toEqual([
        'ContentTypeRejected_Missing',
        'ContentTypeRejected_TextPlain',
        'ContentTypeRejected_TextPlainWithJsonParameter',
        'ContentTypeRejected_FormUrlencoded',
        'ContentTypeRejected_MultipartFormData'
      ]);
      expect(
        contentType.find(
          (c) => c.name === 'ContentTypeAccepted_JsonWithCharset'
        )?.status
      ).toBe('SUCCESS');
    }
  );

  it('fails the CORS check when the server echoes an origin it was not configured with', async () => {
    const checks = await runAgainst({ allowOrigin: (origin) => origin });

    expect(statusesById(checks)).toEqual({
      [HOST_REJECTED]: ['SUCCESS'],
      [REJECTION_STATUS]: ['SUCCESS'],
      [CORS_RESTRICTED]: ['FAILURE'],
      [CONTENT_TYPE]: ['SUCCESS']
    });
  });

  it('passes the CORS check when the server names a fixed origin other than the one asking', async () => {
    const checks = await runAgainst({
      allowOrigin: () => 'http://localhost:6274'
    });

    expect(statusesById(checks)[CORS_RESTRICTED]).toEqual(['SUCCESS']);
  });

  // A server that is public, or that always requires MCP Authorization, MAY
  // send the wildcard. The scenario cannot tell such a server from this one,
  // so it fails exactly one check ID, which is the one to baseline.
  it('a Host-validating server with wildcard CORS fails only the CORS check, and passes dns-rebinding-protection', async () => {
    const wildcard: ServerBehavior = { allowOrigin: () => '*' };

    const checks = await runAgainst(wildcard);
    expect(statusesById(checks)).toEqual({
      [HOST_REJECTED]: ['SUCCESS'],
      [REJECTION_STATUS]: ['SUCCESS'],
      [CORS_RESTRICTED]: ['FAILURE'],
      [CONTENT_TYPE]: ['SUCCESS']
    });

    const rebinding = await runAgainst(wildcard, (serverUrl) =>
      new DNSRebindingProtectionScenario().run(
        testContext(serverUrl, '2026-07-28')
      )
    );
    expect(rebinding.map((c) => c.status)).toEqual(['SUCCESS', 'SUCCESS']);
  });

  it('reports every check as not testable when an ordinary request does not succeed', async () => {
    const checks = await runAgainst({ okStatus: 401 });

    expect(checks.map((c) => c.id)).toEqual([
      HOST_REJECTED,
      REJECTION_STATUS,
      CORS_RESTRICTED,
      CONTENT_TYPE
    ]);
    for (const check of checks) {
      expect(check.status).toBe('FAILURE');
      expect(check.details?.untestable).toBe(true);
      expect(check.errorMessage).toMatch(/^Not testable: .*HTTP 401/);
    }
  });

  it('reports every check as not testable for a URL that is not localhost', async () => {
    const checks = await new HttpRequestSecurityScenario().run(
      testContext('http://mcp.example.com/mcp', DRAFT_SPEC_VERSION)
    );

    expect(checks).toHaveLength(4);
    for (const check of checks) {
      expect(check.status).toBe('FAILURE');
      expect(check.details?.untestable).toBe(true);
      expect(check.errorMessage).toMatch(/localhost/);
    }
  });

  it('is a draft-only scenario, outside the active suite', () => {
    const { name, source } = new HttpRequestSecurityScenario();

    expect(listDraftClientScenarios()).toContain(name);
    expect(listActiveClientScenarios()).not.toContain(name);
    expect(isScenarioApplicableAt(source, DRAFT_SPEC_VERSION)).toBe(true);
    for (const version of DATED_SPEC_VERSIONS) {
      expect(isScenarioApplicableAt(source, version)).toBe(false);
      expect(listClientScenariosForSpec(version)).not.toContain(name);
    }
  });
});
