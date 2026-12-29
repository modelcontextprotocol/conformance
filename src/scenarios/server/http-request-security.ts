/**
 * HTTP request security test scenario for MCP servers (SEP-3609)
 *
 * Covers the Streamable HTTP rules SEP-3609 adds for a server that is not
 * public and does not require MCP Authorization, reached on a localhost URL:
 * - a request whose Host is not trusted is rejected, with HTTP 403 or 401
 * - CORS is limited to origins the operator allowed (no wildcard, no echo)
 * - a POST whose Content-Type is not application/json is rejected with 415
 *
 * This is a ClientScenario (connects to a server under test and validates
 * its behavior). It drives the wire with raw requests because the Host,
 * Origin and Content-Type headers are the thing under test.
 */

import { request } from 'undici';
import {
  ClientScenario,
  ConformanceCheck,
  DRAFT_SPEC_VERSION,
  SpecVersion,
  protocolVersionFor
} from '../../types';
import {
  CONFORMANCE_CLIENT_INFO,
  buildStandardHeaders,
  isStateless,
  withRequestMeta,
  type RunContext
} from '../../connection';
import { untestableCheck } from '../untestable';

const SPEC_REFERENCES = [
  {
    id: 'MCP-Streamable-HTTP-Security',
    url: 'https://modelcontextprotocol.io/specification/draft/basic/transports/streamable-http'
  },
  {
    id: 'SEP-3609',
    url: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3609'
  }
];

const UNTRUSTED_HOST_REJECTED_CHECK_ID = 'sep-3609-untrusted-host-rejected';
const REJECTION_STATUS_CHECK_ID = 'sep-3609-rejection-status';
const CORS_RESTRICTED_CHECK_ID = 'sep-3609-cors-restricted';
const SERVER_CONTENT_TYPE_CHECK_ID = 'sep-3609-server-content-type';

const ATTACKER_HOST = 'evil.example.com';
const ATTACKER_ORIGIN = `http://${ATTACKER_HOST}`;

/**
 * Hosts a server must not trust: none names localhost, an IP address, or a
 * host an operator would have allowed. The two prefixed names catch a server
 * that matches the Host by prefix instead of comparing the whole hostname.
 * The last case repeats the first with a bearer token no server issued: an
 * Authorization header only authorizes a request when its token is valid.
 */
const UNTRUSTED_HOST_CASES = [
  {
    name: 'AttackerDomain',
    host: ATTACKER_HOST,
    summary: `Host ${ATTACKER_HOST}`
  },
  {
    name: 'LocalhostPrefixedDomain',
    host: `localhost.${ATTACKER_HOST}`,
    summary: `Host localhost.${ATTACKER_HOST}`
  },
  {
    name: 'LoopbackIpPrefixedDomain',
    host: `127.0.0.1.${ATTACKER_HOST}`,
    summary: `Host 127.0.0.1.${ATTACKER_HOST}`
  },
  {
    name: 'AttackerDomainWithBogusBearerToken',
    host: ATTACKER_HOST,
    authorization: 'Bearer conformance-bogus-token',
    summary: `Host ${ATTACKER_HOST} and a bogus bearer token`
  }
] as const;

/**
 * Content-Type values a server must answer with 415. `undefined` sends no
 * Content-Type header at all. The body is valid JSON in every case, so only
 * the header distinguishes these requests from the baseline.
 */
const REJECTED_CONTENT_TYPE_CASES = [
  { name: 'Missing', contentType: undefined },
  { name: 'TextPlain', contentType: 'text/plain' },
  {
    name: 'TextPlainWithJsonParameter',
    contentType: 'text/plain; x=application/json'
  },
  {
    name: 'FormUrlencoded',
    contentType: 'application/x-www-form-urlencoded'
  },
  {
    name: 'MultipartFormData',
    contentType: 'multipart/form-data; boundary=conformance'
  }
] as const;

const ACCEPTED_CONTENT_TYPE = 'application/json; charset=utf-8';

function isLocalhostUrl(serverUrl: string): boolean {
  const hostname = new URL(serverUrl).hostname.toLowerCase();
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A request any server for the run's spec version answers without prior
 * setup: `server/discover` on the stateless wire the draft uses, `initialize`
 * when the scenario is forced onto a stateful revision.
 */
function probeRequest(
  stateless: boolean,
  specVersion: SpecVersion
): { headers: Record<string, string>; body: string } {
  const method = stateless ? 'server/discover' : 'initialize';
  const params = stateless
    ? withRequestMeta(undefined, specVersion)
    : {
        protocolVersion: protocolVersionFor(specVersion),
        capabilities: {},
        clientInfo: CONFORMANCE_CLIENT_INFO
      };
  return {
    headers: buildStandardHeaders(method, params, { specVersion }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  };
}

/**
 * Return `headers` with `overrides` applied by case-insensitive name. An
 * override of `undefined` removes the header.
 */
function withHeaders(
  headers: Record<string, string>,
  overrides: Record<string, string | undefined>
): Record<string, string> {
  const result = { ...headers };
  for (const [name, value] of Object.entries(overrides)) {
    for (const existing of Object.keys(result)) {
      if (existing.toLowerCase() === name.toLowerCase()) {
        delete result[existing];
      }
    }
    if (value !== undefined) {
      result[name] = value;
    }
  }
  return result;
}

interface ProbeResponse {
  status: number;
  /** Every Access-Control-Allow-Origin value the response carried. */
  allowOrigin: string[];
}

/**
 * Send one request and return its status line and CORS header. The body is
 * discarded unread, so an accepted request that opens an SSE stream does not
 * hold the scenario.
 */
async function send(
  serverUrl: string,
  method: 'POST' | 'OPTIONS',
  headers: Record<string, string>,
  body?: string
): Promise<ProbeResponse> {
  const response = await request(serverUrl, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(10000)
  });
  response.body.on('error', () => {});
  response.body.destroy();

  const raw = response.headers['access-control-allow-origin'];
  const values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  return {
    status: response.statusCode,
    allowOrigin: values
      .flatMap((value) => value.split(','))
      .map((value) => value.trim())
  };
}

/**
 * The Access-Control-Allow-Origin values that let a page on `origin` read the
 * response: the wildcard, or `origin` itself echoed back.
 */
function permissiveAllowOrigin(
  allowOrigin: string[],
  origin: string
): string[] {
  return allowOrigin.filter(
    (value) => value === '*' || value.toLowerCase() === origin.toLowerCase()
  );
}

export class HttpRequestSecurityScenario implements ClientScenario {
  name = 'http-request-security';
  readonly source = { introducedIn: DRAFT_SPEC_VERSION } as const;
  description = `Test Streamable HTTP request security for localhost servers (SEP-3609).

**Scope:** a server that is **not public** and does **not** require MCP Authorization,
reached on a localhost URL that answers an ordinary request with HTTP 2xx. Otherwise
every check is reported as not testable.

**Requirements:**
- Server **MUST** reject a request whose \`Host\` it does not trust (anything other
  than \`localhost\`, an IP address, or a host the operator allowed) unless the
  request is authorized
- Server **MUST** reject such a request with HTTP 403, or 401 if it supports
  authorization
- Server **MUST** limit CORS to specific origins the operator allowed: no
  \`Access-Control-Allow-Origin: *\`, and no echo of an origin that was not allowed.
  Rejecting the request for its \`Origin\` is not required; any status passes
- Server **MUST** reject a POST with HTTP 415 when \`Content-Type\` is missing or
  names a media type other than \`application/json\`, ignoring parameters

**Note:** A server that is public or that always requires MCP Authorization MAY allow
every origin through CORS. The scenario does not exercise those cases, so such a server
lists \`http-request-security:sep-3609-cors-restricted\` in its expected-failures baseline.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const { serverUrl, specVersion } = ctx;
    const checks: ConformanceCheck[] = [];
    const probe = probeRequest(isStateless(ctx), specVersion);

    const untestable = (reason: string): ConformanceCheck[] => [
      untestableCheck(
        UNTRUSTED_HOST_REJECTED_CHECK_ID,
        'UntrustedHostRejected',
        'Server rejects a request whose Host it does not trust',
        reason,
        SPEC_REFERENCES
      ),
      untestableCheck(
        REJECTION_STATUS_CHECK_ID,
        'UntrustedHostRejectionStatus',
        'Server rejects a request whose Host it does not trust with HTTP 403 or 401',
        reason,
        SPEC_REFERENCES
      ),
      untestableCheck(
        CORS_RESTRICTED_CHECK_ID,
        'CorsRestricted',
        'Server limits CORS to origins the operator allowed',
        reason,
        SPEC_REFERENCES
      ),
      untestableCheck(
        SERVER_CONTENT_TYPE_CHECK_ID,
        'ContentTypeRejected',
        'Server rejects a POST whose Content-Type is not application/json with HTTP 415',
        reason,
        SPEC_REFERENCES
      )
    ];

    if (!isLocalhostUrl(serverUrl)) {
      return untestable(
        `the scenario requires a localhost server URL (localhost, 127.0.0.1, or [::1]), got ${serverUrl}`
      );
    }

    // Baseline: the same request every probe below varies by one header. If
    // the server does not answer it with 2xx, a 4xx on a probe says nothing
    // about the header under test.
    try {
      const baseline = await send(serverUrl, 'POST', probe.headers, probe.body);
      if (!isSuccess(baseline.status)) {
        return untestable(
          `a request with a valid Host, no Origin and Content-Type: application/json returned HTTP ${baseline.status}, expected 2xx`
        );
      }
    } catch (error) {
      return untestable(
        `a request with a valid Host, no Origin and Content-Type: application/json failed: ${describeError(error)}`
      );
    }

    // Rule 1: an untrusted Host is rejected, with HTTP 403 or 401.
    for (const testCase of UNTRUSTED_HOST_CASES) {
      const rejectedCheck = {
        id: UNTRUSTED_HOST_REJECTED_CHECK_ID,
        name: `UntrustedHostRejected_${testCase.name}`,
        description: `Server rejects a request with ${testCase.summary} and no Origin`,
        timestamp: new Date().toISOString(),
        specReferences: SPEC_REFERENCES
      };
      const statusCheck = {
        id: REJECTION_STATUS_CHECK_ID,
        name: `UntrustedHostRejectionStatus_${testCase.name}`,
        description: `Server answers a request with ${testCase.summary} and no Origin with HTTP 403 or 401`,
        timestamp: rejectedCheck.timestamp,
        specReferences: SPEC_REFERENCES
      };
      const details: Record<string, unknown> = {
        hostHeader: testCase.host,
        authorizationHeader:
          'authorization' in testCase ? testCase.authorization : undefined
      };

      try {
        const response = await send(
          serverUrl,
          'POST',
          withHeaders(probe.headers, {
            Host: testCase.host,
            Authorization:
              'authorization' in testCase ? testCase.authorization : undefined
          }),
          probe.body
        );
        details.statusCode = response.status;

        const rejected = response.status >= 400 && response.status < 500;
        checks.push({
          ...rejectedCheck,
          status: rejected ? 'SUCCESS' : 'FAILURE',
          errorMessage: rejected
            ? undefined
            : `Expected HTTP 4xx for a request with ${testCase.summary}, got ${response.status}`,
          details
        });

        const statusOk = response.status === 403 || response.status === 401;
        checks.push({
          ...statusCheck,
          status: statusOk ? 'SUCCESS' : 'FAILURE',
          errorMessage: statusOk
            ? undefined
            : `Expected HTTP 403 (or 401 if the server supports authorization) for a request with ${testCase.summary}, got ${response.status}`,
          details
        });
      } catch (error) {
        const errorMessage = `Request failed: ${describeError(error)}`;
        checks.push({
          ...rejectedCheck,
          status: 'FAILURE',
          errorMessage,
          details
        });
        checks.push({
          ...statusCheck,
          status: 'FAILURE',
          errorMessage,
          details
        });
      }
    }

    // Rule 2: CORS is limited to origins the operator allowed. The server is
    // free to serve or refuse the request; only the grant is judged.
    const corsCases = [
      {
        name: 'Preflight',
        summary: 'a CORS preflight',
        send: () =>
          send(serverUrl, 'OPTIONS', {
            Origin: ATTACKER_ORIGIN,
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers':
              'content-type, mcp-protocol-version, mcp-method'
          })
      },
      {
        name: 'Post',
        summary: 'a POST',
        send: () =>
          send(
            serverUrl,
            'POST',
            withHeaders(probe.headers, { Origin: ATTACKER_ORIGIN }),
            probe.body
          )
      }
    ];
    for (const testCase of corsCases) {
      const check = {
        id: CORS_RESTRICTED_CHECK_ID,
        name: `CorsRestricted_${testCase.name}`,
        description: `Server does not grant CORS access to ${ATTACKER_ORIGIN} on ${testCase.summary} with a valid Host`,
        timestamp: new Date().toISOString(),
        specReferences: SPEC_REFERENCES
      };
      const details: Record<string, unknown> = {
        originHeader: ATTACKER_ORIGIN
      };

      try {
        const response = await testCase.send();
        details.statusCode = response.status;
        details.accessControlAllowOrigin = response.allowOrigin;

        const permissive = permissiveAllowOrigin(
          response.allowOrigin,
          ATTACKER_ORIGIN
        );
        checks.push({
          ...check,
          status: permissive.length === 0 ? 'SUCCESS' : 'FAILURE',
          errorMessage:
            permissive.length === 0
              ? undefined
              : `Response to ${testCase.summary} from ${ATTACKER_ORIGIN} carried Access-Control-Allow-Origin: ${permissive.join(', ')}. A server that is not public and does not always require MCP Authorization MUST limit CORS to origins the operator allowed.`,
          details
        });
      } catch (error) {
        checks.push({
          ...check,
          status: 'FAILURE',
          errorMessage: `Request failed: ${describeError(error)}`,
          details
        });
      }
    }

    // Rule 5: a POST whose Content-Type is missing or names another media
    // type is rejected with HTTP 415.
    for (const testCase of REJECTED_CONTENT_TYPE_CASES) {
      const summary =
        testCase.contentType === undefined
          ? 'no Content-Type'
          : `Content-Type: ${testCase.contentType}`;
      const check = {
        id: SERVER_CONTENT_TYPE_CHECK_ID,
        name: `ContentTypeRejected_${testCase.name}`,
        description: `Server rejects a POST with ${summary} with HTTP 415`,
        timestamp: new Date().toISOString(),
        specReferences: SPEC_REFERENCES
      };
      const details: Record<string, unknown> = {
        contentTypeHeader: testCase.contentType ?? null
      };

      try {
        const response = await send(
          serverUrl,
          'POST',
          withHeaders(probe.headers, { 'Content-Type': testCase.contentType }),
          probe.body
        );
        details.statusCode = response.status;

        const statusOk = response.status === 415;
        checks.push({
          ...check,
          status: statusOk ? 'SUCCESS' : 'FAILURE',
          errorMessage: statusOk
            ? undefined
            : `Expected HTTP 415 for a POST with ${summary}, got ${response.status}`,
          details
        });
      } catch (error) {
        checks.push({
          ...check,
          status: 'FAILURE',
          errorMessage: `Request failed: ${describeError(error)}`,
          details
        });
      }
    }

    // Parameters are ignored, so a charset does not make the type "another".
    const acceptedCheck = {
      id: SERVER_CONTENT_TYPE_CHECK_ID,
      name: 'ContentTypeAccepted_JsonWithCharset',
      description: `Server accepts a POST with Content-Type: ${ACCEPTED_CONTENT_TYPE}`,
      timestamp: new Date().toISOString(),
      specReferences: SPEC_REFERENCES
    };
    const acceptedDetails: Record<string, unknown> = {
      contentTypeHeader: ACCEPTED_CONTENT_TYPE
    };
    try {
      const response = await send(
        serverUrl,
        'POST',
        withHeaders(probe.headers, { 'Content-Type': ACCEPTED_CONTENT_TYPE }),
        probe.body
      );
      acceptedDetails.statusCode = response.status;

      const accepted = isSuccess(response.status);
      checks.push({
        ...acceptedCheck,
        status: accepted ? 'SUCCESS' : 'FAILURE',
        errorMessage: accepted
          ? undefined
          : `Expected HTTP 2xx for a POST with Content-Type: ${ACCEPTED_CONTENT_TYPE}, got ${response.status}. Parameters MUST be ignored when comparing the media type.`,
        details: acceptedDetails
      });
    } catch (error) {
      checks.push({
        ...acceptedCheck,
        status: 'FAILURE',
        errorMessage: `Request failed: ${describeError(error)}`,
        details: acceptedDetails
      });
    }

    return checks;
  }
}
