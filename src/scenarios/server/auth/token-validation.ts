/**
 * Server-side access token validation (issue #78).
 *
 * An MCP server that requires authorization acts as an OAuth 2.1 resource
 * server. This scenario stands up a mock authorization server, mints tokens
 * from it and sends them to the server under test:
 *
 *   1. a valid token issued for this server           -> accepted
 *   2. a token issued for a different resource        -> HTTP 401
 *   3. a token with no `aud` claim                    -> HTTP 401
 *   4. an expired token                               -> HTTP 401
 *   5. the valid claims signed by an untrusted key    -> HTTP 401
 *
 * Tokens are minted from what the server publishes about itself, the way a
 * client would ask for them: the audience is the `resource` in its Protected
 * Resource Metadata and the scope is the one named in its 401 challenge (then
 * `scopes_supported`). The server has to trust the mock authorization server;
 * the README covers the two ways to set that up ("Servers that require
 * authorization").
 */

import {
  ClientScenario,
  ConformanceCheck,
  SpecReference,
  protocolVersionFor,
  type SpecVersion
} from '../../../types';
import {
  buildStandardHeaders,
  isStateless,
  withRequestMeta,
  type RunContext
} from '../../../connection';
import { notTestable, untestableCheck } from '../../untestable';
import { MockTokenAuthServer } from './mock-auth-server';

/** Issuer URL to start the mock authorization server on before the server is contacted. */
export const AUTH_SERVER_URL_ENV = 'MCP_CONFORMANCE_AUTH_SERVER_URL';

/** The suite's fixture tool; the only tool this scenario will ever call. */
const FIXTURE_TOOL = 'test_simple_text';

const WRONG_AUDIENCE = 'https://other-mcp-server.example.com/mcp';

const REQUEST_TIMEOUT_MS = 10_000;
const METADATA_TIMEOUT_MS = 5_000;
/** How long to wait for a server that is started after the mock authorization server. */
const SERVER_WAIT_MS = 15_000;
const SERVER_WAIT_INTERVAL_MS = 250;

const SPEC_REF_TOKEN_HANDLING: SpecReference = {
  id: 'MCP-Token-Handling',
  url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-handling'
};

const SPEC_REF_AUDIENCE_VALIDATION: SpecReference = {
  id: 'MCP-Token-Audience-Binding-And-Validation',
  url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-audience-binding-and-validation'
};

const SPEC_REF_PRIVILEGE_RESTRICTION: SpecReference = {
  id: 'MCP-Access-Token-Privilege-Restriction',
  url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#access-token-privilege-restriction'
};

const SPEC_REF_ERROR_HANDLING: SpecReference = {
  id: 'MCP-Authorization-Error-Handling',
  url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#error-handling'
};

const SPEC_REF_RFC_8707: SpecReference = {
  id: 'RFC-8707-Resource-Indicators',
  url: 'https://www.rfc-editor.org/rfc/rfc8707.html#section-2'
};

interface CheckDefinition {
  id: string;
  name: string;
  description: string;
  specReferences: SpecReference[];
}

const VALID_ACCEPTED: CheckDefinition = {
  id: 'server-token-valid-accepted',
  name: 'TokenValidAccepted',
  description: 'Server accepts a valid access token that was issued for it',
  specReferences: [SPEC_REF_TOKEN_HANDLING, SPEC_REF_AUDIENCE_VALIDATION]
};

const WRONG_AUDIENCE_REJECTED: CheckDefinition = {
  id: 'server-token-audience-validation',
  name: 'TokenAudienceValidation',
  description:
    'Server rejects an access token issued for a different resource with HTTP 401',
  specReferences: [
    SPEC_REF_TOKEN_HANDLING,
    SPEC_REF_AUDIENCE_VALIDATION,
    SPEC_REF_PRIVILEGE_RESTRICTION,
    SPEC_REF_RFC_8707
  ]
};

const MISSING_AUDIENCE_REJECTED: CheckDefinition = {
  id: 'server-token-missing-audience-rejected',
  name: 'TokenMissingAudienceRejected',
  description:
    'Server rejects an access token that has no aud claim with HTTP 401',
  specReferences: [
    SPEC_REF_TOKEN_HANDLING,
    SPEC_REF_AUDIENCE_VALIDATION,
    SPEC_REF_PRIVILEGE_RESTRICTION
  ]
};

const EXPIRED_REJECTED: CheckDefinition = {
  id: 'server-token-expired-rejected',
  name: 'TokenExpiredRejected',
  description: 'Server rejects an expired access token with HTTP 401',
  specReferences: [SPEC_REF_TOKEN_HANDLING, SPEC_REF_ERROR_HANDLING]
};

const INVALID_SIGNATURE_REJECTED: CheckDefinition = {
  id: 'server-token-invalid-signature-rejected',
  name: 'TokenInvalidSignatureRejected',
  description:
    'Server rejects an access token signed by a key its authorization server does not publish with HTTP 401',
  specReferences: [SPEC_REF_TOKEN_HANDLING, SPEC_REF_ERROR_HANDLING]
};

const ALL_CHECKS: CheckDefinition[] = [
  VALID_ACCEPTED,
  WRONG_AUDIENCE_REJECTED,
  MISSING_AUDIENCE_REJECTED,
  EXPIRED_REJECTED,
  INVALID_SIGNATURE_REJECTED
];

/** Every check, failed because a prerequisite for the whole scenario is missing. */
function allUntestable(
  reason: string,
  details: Record<string, unknown> = {}
): ConformanceCheck[] {
  return ALL_CHECKS.map((check) => {
    const untestable = untestableCheck(
      check.id,
      check.name,
      check.description,
      reason,
      check.specReferences
    );
    return { ...untestable, details: { ...untestable.details, ...details } };
  });
}

/** Every check, skipped because the server does not use authorization at all. */
function allSkipped(
  reason: string,
  details: Record<string, unknown>
): ConformanceCheck[] {
  return ALL_CHECKS.map((check) => ({
    ...check,
    status: 'SKIPPED' as const,
    timestamp: new Date().toISOString(),
    errorMessage: reason,
    details
  }));
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error
    ? `${error.message}: ${cause.message}`
    : error.message;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function isAccepted(status: number): boolean {
  return status >= 200 && status < 300;
}

// WWW-Authenticate

/**
 * Read the auth-params of a `WWW-Authenticate` challenge (RFC 9110 section
 * 11.2). Quoted values are consumed whole, so a `scope=` inside an
 * `error_description` is never mistaken for the scope parameter.
 */
function challengeParams(header: string | undefined): Record<string, string> {
  const params: Record<string, string> = {};
  if (!header) return params;
  const pattern = /([A-Za-z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/g;
  for (const match of header.matchAll(pattern)) {
    const name = match[1].toLowerCase();
    if (name in params) continue;
    params[name] =
      match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : match[3];
  }
  return params;
}

function scopeUnion(...scopes: Array<string | undefined>): string | undefined {
  const all = new Set<string>();
  for (const scope of scopes) {
    for (const value of scope?.split(/\s+/) ?? []) {
      if (value) all.add(value);
    }
  }
  return all.size > 0 ? [...all].join(' ') : undefined;
}

// Talking to the server under test

interface Wire {
  serverUrl: string;
  specVersion: SpecVersion;
  stateless: boolean;
}

/**
 * The requests the scenario can aim a token at, from the first thing a client
 * sends to the narrowest one. A server may answer the earlier ones without a
 * token and only protect a later one.
 */
type Target = 'lifecycle' | 'tools/list' | 'tools/call';
const TARGETS: Target[] = ['lifecycle', 'tools/list', 'tools/call'];

interface HttpExchange {
  status: number;
  wwwAuthenticate?: string;
  sessionId?: string;
  message?: Record<string, unknown>;
}

/** The outcome of aiming one token (or none) at a target. */
interface Outcome {
  /** The JSON-RPC method whose response decided the outcome. */
  method: string;
  status: number;
  wwwAuthenticate?: string;
  message?: Record<string, unknown>;
}

let nextRequestId = 1;

/** Find the JSON-RPC response for `id` in a JSON or SSE response body. */
async function readJsonRpcResponse(
  response: Response,
  id: number
): Promise<Record<string, unknown> | undefined> {
  const isResponseFor = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' &&
    value !== null &&
    (value as { id?: unknown }).id === id;

  try {
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      const parsed: unknown = JSON.parse(await response.text());
      return isResponseFor(parsed) ? parsed : undefined;
    }

    if (!response.body) return undefined;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        buffered += decoder.decode(value, { stream: !done });
        const events = buffered.split(/\r?\n\r?\n/);
        buffered = done ? '' : (events.pop() ?? '');
        for (const event of events) {
          const data = event
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (!data) continue;
          try {
            const parsed: unknown = JSON.parse(data);
            if (isResponseFor(parsed)) return parsed;
          } catch {
            // Not JSON: a keep-alive or priming event.
          }
        }
        if (done) return undefined;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch {
    // The body is only read for diagnostics and fixture discovery.
    return undefined;
  }
}

async function post(
  wire: Wire,
  method: string,
  params: Record<string, unknown> | undefined,
  options: {
    token?: string;
    sessionId?: string;
    notification?: boolean;
    readBody?: boolean;
  } = {}
): Promise<HttpExchange> {
  const id = nextRequestId++;
  const response = await fetch(wire.serverUrl, {
    method: 'POST',
    headers: buildStandardHeaders(method, params, {
      specVersion: wire.specVersion,
      headers: {
        ...(options.token !== undefined
          ? { Authorization: `Bearer ${options.token}` }
          : {}),
        ...(options.sessionId ? { 'Mcp-Session-Id': options.sessionId } : {})
      }
    }),
    body: JSON.stringify({
      jsonrpc: '2.0',
      ...(options.notification ? {} : { id }),
      method,
      ...(params !== undefined ? { params } : {})
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  let message: Record<string, unknown> | undefined;
  if (options.readBody) {
    message = await readJsonRpcResponse(response, id);
  } else {
    // Only the status matters. Releasing the body keeps an open SSE stream
    // from holding the connection.
    await response.body?.cancel().catch(() => {});
  }

  return {
    status: response.status,
    wwwAuthenticate: response.headers.get('www-authenticate') ?? undefined,
    sessionId: response.headers.get('mcp-session-id') ?? undefined,
    message
  };
}

/** Best effort: do not leave sessions behind on the server under test. */
async function closeSession(
  wire: Wire,
  sessionId: string,
  token: string | undefined
): Promise<void> {
  try {
    const response = await fetch(wire.serverUrl, {
      method: 'DELETE',
      headers: {
        'MCP-Protocol-Version': protocolVersionFor(wire.specVersion),
        'Mcp-Session-Id': sessionId,
        ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {})
      },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS)
    });
    await response.body?.cancel().catch(() => {});
  } catch {
    // Nothing to do.
  }
}

function targetRequest(target: Exclude<Target, 'lifecycle'>): {
  method: string;
  params: Record<string, unknown>;
} {
  return target === 'tools/list'
    ? { method: 'tools/list', params: {} }
    : { method: 'tools/call', params: { name: FIXTURE_TOOL, arguments: {} } };
}

/**
 * Aim `token` (or no token) at `target` the way a client would, with the
 * token on every request, and report the first response that is not a 2xx or,
 * failing that, the response to the target itself.
 *
 * On the stateless wire that is one request. On the stateful wire a request
 * other than `initialize` needs a session first, so the token is sent on
 * `initialize` and `notifications/initialized` too. A server may reject a bad
 * token at any of those steps.
 */
async function aimAt(
  wire: Wire,
  target: Target,
  token?: string
): Promise<Outcome> {
  if (wire.stateless) {
    const { method, params } =
      target === 'lifecycle'
        ? { method: 'server/discover', params: {} }
        : targetRequest(target);
    const exchange = await post(
      wire,
      method,
      withRequestMeta(params, wire.specVersion),
      { token, readBody: target === 'tools/list' }
    );
    return { method, ...exchange };
  }

  const initialize = await post(
    wire,
    'initialize',
    {
      protocolVersion: protocolVersionFor(wire.specVersion),
      capabilities: {},
      clientInfo: { name: 'conformance-token-validation', version: '1.0.0' }
    },
    { token }
  );
  const sessionId = initialize.sessionId;
  try {
    if (target === 'lifecycle' || !isAccepted(initialize.status)) {
      return { method: 'initialize', ...initialize };
    }
    const initialized = await post(
      wire,
      'notifications/initialized',
      undefined,
      { token, sessionId, notification: true }
    );
    if (!isAccepted(initialized.status)) {
      return { method: 'notifications/initialized', ...initialized };
    }
    const { method, params } = targetRequest(target);
    const exchange = await post(wire, method, params, {
      token,
      sessionId,
      readBody: target === 'tools/list'
    });
    return { method, ...exchange };
  } finally {
    if (sessionId && isAccepted(initialize.status)) {
      await closeSession(wire, sessionId, token);
    }
  }
}

interface ProtectedRequestSearch {
  /** The first target the server refused without a token, if any. */
  target?: Target;
  /** The refusal itself (HTTP 401 or 403). */
  refusal?: Outcome;
  /** A response that was neither a 2xx nor an authorization refusal. */
  unexpected?: Outcome;
  /** What each target answered without a token, for the report. */
  attempts: Array<{ method: string; status: number }>;
  challenges: string[];
}

/**
 * Send each target without a token until the server refuses one. `waitMs`
 * keeps retrying the first request while the connection is refused, for a
 * server that is still starting.
 */
async function findProtectedRequest(
  wire: Wire,
  waitMs: number
): Promise<ProtectedRequestSearch> {
  const search: ProtectedRequestSearch = { attempts: [], challenges: [] };
  const deadline = Date.now() + waitMs;

  for (const target of TARGETS) {
    let outcome: Outcome;
    for (;;) {
      try {
        outcome = await aimAt(wire, target);
        break;
      } catch (error) {
        if (target !== 'lifecycle' || Date.now() >= deadline) throw error;
        await new Promise((r) => setTimeout(r, SERVER_WAIT_INTERVAL_MS));
      }
    }

    search.attempts.push({ method: outcome.method, status: outcome.status });
    if (outcome.wwwAuthenticate)
      search.challenges.push(outcome.wwwAuthenticate);

    if (outcome.status === 401 || outcome.status === 403) {
      search.target = target;
      search.refusal = outcome;
      return search;
    }
    if (!isAccepted(outcome.status)) {
      search.unexpected = outcome;
      return search;
    }
    if (target === 'tools/list' && !listsFixtureTool(outcome.message)) {
      // Never call a tool the suite does not own.
      return search;
    }
  }
  return search;
}

function listsFixtureTool(
  message: Record<string, unknown> | undefined
): boolean {
  const tools = (message?.result as { tools?: unknown } | undefined)?.tools;
  return (
    Array.isArray(tools) &&
    tools.some((tool) => (tool as { name?: unknown })?.name === FIXTURE_TOOL)
  );
}

// Protected Resource Metadata

interface ProtectedResourceMetadata {
  url: string;
  document: Record<string, unknown>;
}

/**
 * Fetch the server's Protected Resource Metadata the way a client discovers
 * it: the `resource_metadata` URL from a challenge, then the well-known URI
 * for the endpoint path, then the one at the root.
 */
async function fetchProtectedResourceMetadata(
  serverUrl: string,
  challenges: string[]
): Promise<ProtectedResourceMetadata | undefined> {
  const server = new URL(serverUrl);
  const candidates: string[] = [];
  for (const challenge of challenges) {
    const advertised = challengeParams(challenge).resource_metadata;
    if (!advertised) continue;
    try {
      const url = new URL(advertised, server);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        candidates.push(url.href);
      }
    } catch {
      // Not a URL; fall through to the well-known locations.
    }
  }
  const path = server.pathname.replace(/\/+$/, '');
  if (path) {
    candidates.push(
      `${server.origin}/.well-known/oauth-protected-resource${path}`
    );
  }
  candidates.push(`${server.origin}/.well-known/oauth-protected-resource`);

  for (const url of new Set(candidates)) {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(METADATA_TIMEOUT_MS)
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      const document: unknown = await response.json();
      if (
        typeof document === 'object' &&
        document !== null &&
        !Array.isArray(document)
      ) {
        return { url, document: document as Record<string, unknown> };
      }
    } catch {
      // Try the next location.
    }
  }
  return undefined;
}

/**
 * True when a token for `resource` is one a client would send to `serverUrl`:
 * same origin, and the resource path is the server path or a parent of it.
 */
function resourceCovers(resource: string, serverUrl: string): boolean {
  try {
    const published = new URL(resource);
    const server = new URL(serverUrl);
    if (published.origin !== server.origin) return false;
    const withSlash = (path: string) =>
      path.endsWith('/') ? path : `${path}/`;
    return withSlash(server.pathname).startsWith(withSlash(published.pathname));
  } catch {
    return false;
  }
}

// Mock authorization server

interface MockAsLocation {
  issuerUrl: string;
  port: number;
  hosts: string[];
}

/**
 * The mock authorization server can only stand in for an issuer on this
 * machine: a plain-http loopback URL with an explicit port and no path.
 */
function parseLoopbackIssuer(candidate: string): MockAsLocation | undefined {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' || !url.port) return undefined;
  if (url.pathname !== '/' || url.search || url.hash) return undefined;
  if (url.username || url.password) return undefined;

  const hosts: Record<string, string[]> = {
    localhost: ['127.0.0.1', '::1'],
    '127.0.0.1': ['127.0.0.1'],
    '[::1]': ['::1']
  };
  const bind = hosts[url.hostname.toLowerCase()];
  if (!bind) return undefined;
  return { issuerUrl: candidate, port: Number(url.port), hosts: bind };
}

async function startMockAs(
  location: MockAsLocation
): Promise<MockTokenAuthServer> {
  const mockAs = new MockTokenAuthServer(location);
  try {
    await mockAs.start();
  } catch (error) {
    await mockAs.stop();
    throw error;
  }
  return mockAs;
}

export class TokenValidationScenario implements ClientScenario {
  name = 'server-token-validation';
  readonly source = { introducedIn: '2025-06-18' } as const;
  description = `Test that a server which requires authorization validates the access tokens it is sent.

**Requirements:**
- "MCP servers, acting in their role as an OAuth 2.1 resource server, **MUST** validate access tokens"
- "MCP servers **MUST** validate that access tokens were issued specifically for them as the intended audience"
- "MCP servers **MUST** only accept tokens specifically intended for themselves and **MUST** reject tokens that do not include them in the audience claim or otherwise verify that they are the intended recipient of the token"
- "Invalid or expired tokens **MUST** receive a HTTP 401 response"

**What is sent:** a valid token (accepted), then four tokens that differ from it in one way each and must get HTTP 401: issued for a different resource, no \`aud\` claim, expired, and signed by a key the authorization server does not publish. The token with no \`aud\` claim carries nothing else that names its recipient, and introspection reports no audience for it either, so there is no other way for the server to verify it is the intended one.

**Server setup:** the server under test has to trust the scenario's mock authorization server, which serves metadata, a JWKS at \`/jwks\` and introspection at \`/introspect\`. Configure the server with a loopback issuer such as \`http://localhost:8091\` and list it in \`authorization_servers\` in its Protected Resource Metadata. If the server needs its authorization server at startup, set \`${AUTH_SERVER_URL_ENV}\` to that issuer and start the runner first. The README has the details under "Servers that require authorization".

Authorization is **OPTIONAL**. A server that answers without a token and publishes no Protected Resource Metadata is reported as SKIPPED.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const wire: Wire = {
      serverUrl: ctx.serverUrl,
      specVersion: ctx.specVersion,
      stateless: isStateless(ctx)
    };
    let mockAs: MockTokenAuthServer | undefined;
    try {
      // Step 1: when the operator named the issuer, bring the mock
      // authorization server up before anything is sent to the server.
      const configuredIssuer = process.env[AUTH_SERVER_URL_ENV];
      if (configuredIssuer) {
        const location = parseLoopbackIssuer(configuredIssuer);
        if (!location) {
          return allUntestable(
            `${AUTH_SERVER_URL_ENV}="${configuredIssuer}" is not an issuer the mock authorization server can serve. Use a loopback http URL with a port and no path, such as http://localhost:8091.`
          );
        }
        try {
          mockAs = await startMockAs(location);
        } catch (error) {
          return allUntestable(
            `Could not start the mock authorization server at ${configuredIssuer}: ${errorText(error)}`
          );
        }
      }

      // Step 2: find a request the server refuses without a token.
      let search: ProtectedRequestSearch;
      try {
        search = await findProtectedRequest(wire, mockAs ? SERVER_WAIT_MS : 0);
      } catch (error) {
        return allUntestable(
          `Could not reach the server at ${wire.serverUrl}: ${errorText(error)}`
        );
      }

      // Step 3: read what the server publishes about itself.
      const prm = await fetchProtectedResourceMetadata(
        wire.serverUrl,
        search.challenges
      );
      const discovery = {
        unauthenticated: search.attempts,
        protectedResourceMetadataUrl: prm?.url ?? null
      };

      if (search.target === undefined || search.refusal === undefined) {
        const answered = search.attempts
          .map((attempt) => `${attempt.method} (HTTP ${attempt.status})`)
          .join(', ');
        if (search.unexpected && search.attempts.length === 1) {
          return allUntestable(
            `The server answered ${search.unexpected.method} without a token with HTTP ${search.unexpected.status}. Expected HTTP 401 if it requires authorization or a 2xx if it does not.`,
            discovery
          );
        }
        if (!prm && !configuredIssuer) {
          return allSkipped(
            `Authorization is optional and this server does not appear to use it: it answered ${answered} without a token and publishes no Protected Resource Metadata.`,
            discovery
          );
        }
        return allUntestable(
          `No request to send a token with: ${prm ? 'the server publishes Protected Resource Metadata' : `${AUTH_SERVER_URL_ENV} is set`} but the server answered ${answered} without a token. Protect the endpoint, or put the ${FIXTURE_TOOL} fixture tool behind authorization.`,
          discovery
        );
      }
      const target = search.target;
      const challenge = challengeParams(search.refusal.wwwAuthenticate);

      // Step 4: start the mock authorization server the server says it trusts.
      if (!mockAs) {
        const listed = stringList(prm?.document.authorization_servers);
        const location = listed
          .map(parseLoopbackIssuer)
          .find((entry) => entry !== undefined);
        if (!location) {
          const reason = !prm
            ? `The server answered ${search.refusal.method} without a token with HTTP ${search.refusal.status} but publishes no Protected Resource Metadata, so the suite cannot tell which authorization server it trusts.`
            : listed.length === 0
              ? `The Protected Resource Metadata at ${prm.url} lists no authorization_servers.`
              : `The Protected Resource Metadata at ${prm.url} lists ${listed.join(', ')}, which the mock authorization server cannot stand in for.`;
          return allUntestable(
            `${reason} Configure the server with a loopback issuer such as http://localhost:8091 and list it in authorization_servers, or set ${AUTH_SERVER_URL_ENV}.`,
            discovery
          );
        }
        try {
          mockAs = await startMockAs(location);
        } catch (error) {
          return allUntestable(
            `Could not start the mock authorization server at ${location.issuerUrl}: ${errorText(error)}. If the server needs its authorization server at startup, set ${AUTH_SERVER_URL_ENV} and start the runner first.`,
            discovery
          );
        }
      }
      const authServer = mockAs;

      // Step 5: decide what a valid token for this server looks like.
      const serverUri = new URL(wire.serverUrl);
      serverUri.hash = '';
      const publishedResource =
        typeof prm?.document.resource === 'string'
          ? prm.document.resource
          : undefined;
      const resourceMatches =
        publishedResource !== undefined &&
        resourceCovers(publishedResource, serverUri.href);
      const audience = resourceMatches ? publishedResource : serverUri.href;

      const supportedScopes = stringList(prm?.document.scopes_supported).join(
        ' '
      );
      let scope: string | undefined =
        challenge.scope || supportedScopes || undefined;
      let scopeSource = challenge.scope
        ? 'WWW-Authenticate challenge'
        : supportedScopes
          ? 'scopes_supported'
          : 'none';

      const context = (): Record<string, unknown> => ({
        ...discovery,
        request: search.refusal?.method,
        issuer: authServer.issuerUrl,
        audience,
        audienceSource: resourceMatches
          ? 'Protected Resource Metadata resource'
          : '--url',
        scope: scope ?? null,
        scopeSource,
        mockAuthorizationServerRequests: authServer.getCounters()
      });

      const checks: ConformanceCheck[] = [];

      // Check 1: a valid token for this server is accepted.
      let validAccepted = false;
      try {
        let outcome = await aimAt(
          wire,
          target,
          await authServer.mintToken({ audience, scope })
        );
        const stepUp = challengeParams(outcome.wwwAuthenticate);
        if (outcome.status === 403 && stepUp.scope) {
          // The server asked for more scope: ask again once, the way a client
          // steps up, keeping what was already granted.
          scope = scopeUnion(scope, stepUp.scope);
          scopeSource = `${scopeSource}, then insufficient_scope challenge`;
          outcome = await aimAt(
            wire,
            target,
            await authServer.mintToken({ audience, scope })
          );
        }
        validAccepted = isAccepted(outcome.status);

        let errorMessage: string | undefined;
        if (!validAccepted) {
          const hints: string[] = [];
          if (outcome.status !== 401 && outcome.status !== 403) {
            hints.push(
              `That is not an authorization error, so the server may have accepted the token and then refused the ${outcome.method} request itself. Check that it serves spec version ${wire.specVersion} at this URL.`
            );
          } else {
            const counters = authServer.getCounters();
            const contacted =
              counters.metadataRequests +
                counters.jwksRequests +
                counters.introspectionRequests >
              0;
            hints.push(
              contacted
                ? 'The server did contact the mock authorization server, so check the issuer, audience and scope it expects against the values in details.'
                : `The server did not fetch metadata, keys or introspection from the mock authorization server at ${authServer.issuerUrl} during this run. Unless it still holds keys from an earlier run, it is not configured to trust that issuer.`
            );
            if (publishedResource !== undefined && !resourceMatches) {
              hints.push(
                `Its Protected Resource Metadata names "${publishedResource}" as the resource, which does not cover ${serverUri.href}, so the token was minted for the URL under test.`
              );
            }
          }
          errorMessage = `Expected a 2xx for a valid token on ${outcome.method}, got HTTP ${outcome.status}. ${hints.join(' ')}`;
        }
        checks.push({
          ...VALID_ACCEPTED,
          status: validAccepted ? 'SUCCESS' : 'FAILURE',
          timestamp: new Date().toISOString(),
          errorMessage,
          details: {
            ...context(),
            statusCode: outcome.status,
            wwwAuthenticate: outcome.wwwAuthenticate ?? null
          }
        });
      } catch (error) {
        checks.push({
          ...VALID_ACCEPTED,
          status: 'FAILURE',
          timestamp: new Date().toISOString(),
          errorMessage: `Request failed: ${errorText(error)}`,
          details: context()
        });
      }

      // The four tokens below each differ from the valid one in a single way.
      // A 401 only shows that the server checks that one thing if the valid
      // token got through; a server that turns every token away would
      // otherwise pass all four.
      const expectRejected = async (
        check: CheckDefinition,
        token: string,
        label: string,
        sent: Record<string, unknown>
      ): Promise<void> => {
        let outcome: Outcome;
        try {
          outcome = await aimAt(wire, target, token);
        } catch (error) {
          checks.push({
            ...check,
            status: 'FAILURE',
            timestamp: new Date().toISOString(),
            errorMessage: `Request failed: ${errorText(error)}`,
            details: { ...context(), ...sent }
          });
          return;
        }

        const details = {
          ...context(),
          ...sent,
          statusCode: outcome.status,
          wwwAuthenticate: outcome.wwwAuthenticate ?? null
        };
        let errorMessage: string | undefined;
        let untestable = false;
        if (isAccepted(outcome.status)) {
          errorMessage = `The server did not reject ${label}: ${outcome.method} returned HTTP ${outcome.status}. It MUST be rejected with HTTP 401.`;
        } else if (!validAccepted) {
          untestable = true;
          errorMessage = notTestable(
            `the valid token was not accepted either, so HTTP ${outcome.status} for ${label} does not show what the server checked`
          );
        } else if (outcome.status !== 401) {
          errorMessage = `The server turned away ${label} with HTTP ${outcome.status}. Invalid or expired tokens MUST receive HTTP 401.`;
        }
        checks.push({
          ...check,
          status: errorMessage === undefined ? 'SUCCESS' : 'FAILURE',
          timestamp: new Date().toISOString(),
          errorMessage,
          details: untestable ? { ...details, untestable: true } : details
        });
      };

      // Check 2: a token issued for a different resource is rejected.
      await expectRejected(
        WRONG_AUDIENCE_REJECTED,
        await authServer.mintToken({ audience: WRONG_AUDIENCE, scope }),
        `a token issued for a different resource (aud="${WRONG_AUDIENCE}")`,
        { sentAudience: WRONG_AUDIENCE }
      );

      // Check 3: a token with no aud claim is rejected.
      await expectRejected(
        MISSING_AUDIENCE_REJECTED,
        await authServer.mintToken({ scope }),
        'a token with no aud claim',
        { sentAudience: null }
      );

      // Check 4: an expired token is rejected.
      await expectRejected(
        EXPIRED_REJECTED,
        await authServer.mintToken({ audience, scope, expired: true }),
        'an expired token',
        { expired: true }
      );

      // Check 5: the valid claims signed by a key the JWKS does not publish.
      await expectRejected(
        INVALID_SIGNATURE_REJECTED,
        await authServer.mintToken({ audience, scope, untrustedKey: true }),
        'a token signed by a key the authorization server does not publish',
        { signedBy: 'untrusted key' }
      );

      return checks;
    } finally {
      await mockAs?.stop();
    }
  }
}
