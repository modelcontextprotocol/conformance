/**
 * MCP-Protocol-Version header validation scenario for MCP servers (HTTP transport).
 *
 * Spec (2025-06-18 and 2025-11-25, basic/transports#protocol-version-header):
 *   "If the server receives a request with an invalid or unsupported
 *    MCP-Protocol-Version, it MUST respond with 400 Bad Request."
 */

import {
  ClientScenario,
  ConformanceCheck,
  SpecReference,
  protocolVersionFor
} from '../../types';
import type { RunContext } from '../../connection';
import { terminateSessionRaw } from '../../connection/sdk-client';
import { untestableCheck } from '../untestable';
import { negotiatedProtocolVersion } from './session-lifecycle';

const SPEC_REFERENCES: SpecReference[] = [
  {
    id: 'MCP-Protocol-Version-Header',
    url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#protocol-version-header'
  }
];

const INITIALIZE_REQUEST_ID = 1;

interface CheckDef {
  id: string;
  name: string;
  description: string;
}

const CONTROL_CHECK: CheckDef = {
  id: 'server-protocol-version-header-control',
  name: 'ServerProtocolVersionHeaderControl',
  description:
    'Server accepts a request carrying a valid MCP-Protocol-Version header'
};

const INVALID_HEADER_CASES: Array<CheckDef & { headerValue: string }> = [
  {
    id: 'server-protocol-version-header-malformed',
    name: 'ServerProtocolVersionHeaderMalformed',
    headerValue: 'invalid-protocol-version',
    description:
      'Server MUST respond with 400 Bad Request to a malformed MCP-Protocol-Version header'
  },
  {
    id: 'server-protocol-version-header-unsupported-past',
    name: 'ServerProtocolVersionHeaderUnsupportedPast',
    headerValue: '2000-01-01',
    description:
      'Server MUST respond with 400 Bad Request to an unsupported MCP-Protocol-Version before every MCP revision'
  },
  {
    id: 'server-protocol-version-header-unsupported-future',
    name: 'ServerProtocolVersionHeaderUnsupportedFuture',
    headerValue: '2099-01-01',
    description:
      'Server MUST respond with 400 Bad Request to an unsupported MCP-Protocol-Version after every MCP revision'
  }
];

function check(
  def: CheckDef,
  status: ConformanceCheck['status'],
  extras: Pick<Partial<ConformanceCheck>, 'errorMessage' | 'details'> = {}
): ConformanceCheck {
  return {
    ...def,
    status,
    timestamp: new Date().toISOString(),
    specReferences: SPEC_REFERENCES,
    ...extras
  };
}

export class ServerProtocolVersionHeaderScenario implements ClientScenario {
  name = 'server-protocol-version-header';
  readonly source = {
    introducedIn: '2025-06-18',
    removedIn: '2026-07-28'
  } as const;
  description = `Test that a server rejects invalid or unsupported \`MCP-Protocol-Version\` headers with HTTP 400.

**Spec requirement** (basic/transports#protocol-version-header):
> If the server receives a request with an invalid or unsupported \`MCP-Protocol-Version\`, it **MUST** respond with \`400 Bad Request\`.

After a successful \`initialize\` handshake, this scenario sends a control \`tools/list\` request with the negotiated version, then repeats it with a malformed value and with well-formed dates before (\`2000-01-01\`) and after (\`2099-01-01\`) every MCP revision. The control request fails the scenario if the server rejects valid traffic, so a server that refuses everything cannot pass.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const { serverUrl, specVersion } = ctx;
    const requestedVersion = protocolVersionFor(specVersion);
    const checks: ConformanceCheck[] = [];
    const abort = new AbortController();
    let sessionId: string | null = null;
    let negotiatedVersion = requestedVersion;

    const post = (
      body: Record<string, unknown>,
      headers: Record<string, string>
    ) =>
      fetch(serverUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...headers
        },
        body: JSON.stringify(body),
        signal: abort.signal
      });

    try {
      const initResponse = await post(
        {
          jsonrpc: '2.0',
          id: INITIALIZE_REQUEST_ID,
          method: 'initialize',
          params: {
            protocolVersion: requestedVersion,
            capabilities: {},
            clientInfo: {
              name: 'conformance-protocol-version-header-test',
              version: '1.0.0'
            }
          }
        },
        {}
      );

      if (!initResponse.ok) {
        const reason = `initialize failed with HTTP ${initResponse.status}; cannot exercise MCP-Protocol-Version header validation`;
        checks.push(
          check(CONTROL_CHECK, 'FAILURE', {
            errorMessage: reason,
            details: { statusCode: initResponse.status }
          }),
          ...INVALID_HEADER_CASES.map((c) =>
            untestableCheck(
              c.id,
              c.name,
              c.description,
              reason,
              SPEC_REFERENCES
            )
          )
        );
        return checks;
      }

      sessionId = initResponse.headers.get('mcp-session-id');
      negotiatedVersion =
        (await negotiatedProtocolVersion(initResponse)) ?? requestedVersion;

      const sessionHeaders: Record<string, string> = sessionId
        ? { 'mcp-session-id': sessionId }
        : {};

      const initializedResponse = await post(
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          'MCP-Protocol-Version': negotiatedVersion,
          ...sessionHeaders
        }
      );
      await initializedResponse.body?.cancel();

      const controlResponse = await post(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        {
          'MCP-Protocol-Version': negotiatedVersion,
          ...sessionHeaders
        }
      );
      await controlResponse.body?.cancel();

      if (!controlResponse.ok) {
        const reason = `control request with valid MCP-Protocol-Version '${negotiatedVersion}' returned HTTP ${controlResponse.status}; cannot distinguish header validation from a blanket rejection`;
        checks.push(
          check(CONTROL_CHECK, 'FAILURE', {
            errorMessage: reason,
            details: {
              sentHeader: negotiatedVersion,
              statusCode: controlResponse.status
            }
          }),
          ...INVALID_HEADER_CASES.map((c) =>
            untestableCheck(
              c.id,
              c.name,
              c.description,
              reason,
              SPEC_REFERENCES
            )
          )
        );
        return checks;
      }

      checks.push(
        check(CONTROL_CHECK, 'SUCCESS', {
          details: {
            sentHeader: negotiatedVersion,
            statusCode: controlResponse.status
          }
        })
      );

      for (const c of INVALID_HEADER_CASES) {
        const response = await post(
          { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
          {
            'MCP-Protocol-Version': c.headerValue,
            ...sessionHeaders
          }
        );
        await response.body?.cancel();
        const details = {
          sentHeader: c.headerValue,
          statusCode: response.status
        };
        if (response.status === 400) {
          checks.push(check(c, 'SUCCESS', { details }));
        } else {
          checks.push(
            check(c, 'FAILURE', {
              errorMessage: `Expected HTTP 400 for MCP-Protocol-Version '${c.headerValue}', got ${response.status}`,
              details
            })
          );
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const emitted = new Set(checks.map((c) => c.id));
      for (const def of [CONTROL_CHECK, ...INVALID_HEADER_CASES]) {
        if (!emitted.has(def.id)) {
          checks.push(
            check(def, 'FAILURE', {
              errorMessage: `Failed to exercise MCP-Protocol-Version header validation: ${message}`
            })
          );
        }
      }
    } finally {
      abort.abort();
      if (sessionId) {
        await terminateSessionRaw(serverUrl, sessionId, negotiatedVersion);
      }
    }

    return checks;
  }
}
