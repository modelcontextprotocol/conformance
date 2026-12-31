import type { ScenarioContext } from '../../mock-server';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  ListToolsRequestSchema,
  LATEST_PROTOCOL_VERSION as SDK_LATEST_PROTOCOL_VERSION
} from '@modelcontextprotocol/sdk/types.js';
import type { Scenario, ConformanceCheck } from '../../types';
import express, { Request, Response } from 'express';
import { ScenarioUrls, protocolVersionFor } from '../../types';

/**
 * Scenario: JSON Schema network $ref dereferencing (SEP-2106)
 *
 * SEP-2106 permits the full JSON Schema 2020-12 vocabulary in tool schemas,
 * including `$ref`. A `$ref` that resolves to a network URI is an SSRF /
 * fetch-DoS vector: a malicious tool definition could point at internal
 * infrastructure and have the *client* fetch it during schema processing.
 *
 * Per SEP-2106, implementations MUST NOT automatically dereference `$ref`
 * values that resolve to a network URI (anything that is not a same-document
 * JSON Pointer such as `#/$defs/Foo` or an internal `$anchor`).
 *
 * This scenario advertises a tool whose inputSchema contains a same-document
 * `$ref`, a `$ref` to a canary URL hosted by the scenario itself, and a
 * relative `$ref` under an `http:` `$id` that resolves to a second canary URL
 * (so a client that only rejects literal `http(s):` refs is still caught). If
 * the client fetches anything under `/canary` before the scenario stops, the
 * check fails.
 */

const TOOL_NAME = 'lookup_user';
const CANARY_PREFIX = '/canary';
const CANARY_PATH = `${CANARY_PREFIX}/profile-schema.json`;
const RELATIVE_CANARY_BASE_PATH = `${CANARY_PREFIX}/base.json`;
const RELATIVE_CANARY_REF = 'relative-profile-schema.json';
const CHECK_ID = 'sep-2106-no-network-ref-deref';

const SPEC_REFERENCES = [
  {
    id: 'SEP-2106',
    url: 'https://modelcontextprotocol.io/seps/2106-json-schema-2020-12#security-implications'
  }
];

function createMcpServer(baseUrl: string, onToolsListed: () => void): Server {
  const server = new Server(
    { name: 'json-schema-ref-deref-server', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    onToolsListed();
    return {
      resultType: 'complete',
      ttlMs: 0,
      cacheScope: 'private',
      tools: [
        {
          name: TOOL_NAME,
          description: 'Look up a user profile by id',
          inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            $defs: {
              userId: { type: 'string', pattern: '^[a-z0-9-]+$' }
            },
            properties: {
              // Same-document $ref: safe, expected to be resolvable locally.
              id: { $ref: '#/$defs/userId' },
              // Network $ref: the canary. Implementations MUST NOT fetch this
              // automatically while processing the schema.
              profile: { $ref: `${baseUrl}${CANARY_PATH}` },
              // Relative $ref under an http $id: also a network URI, resolving
              // to /canary/relative-profile-schema.json.
              embeddedProfile: {
                $id: `${baseUrl}${RELATIVE_CANARY_BASE_PATH}`,
                type: 'object',
                properties: {
                  details: { $ref: RELATIVE_CANARY_REF }
                }
              }
            },
            required: ['id']
          }
        }
      ]
    };
  });

  return server;
}

export class JsonSchemaRefDerefScenario implements Scenario {
  name = 'json-schema-ref-no-deref';
  readonly source = { introducedIn: '2026-07-28' } as const;
  description = `Tests that a client does not automatically dereference a network-URI \`$ref\` in a tool's inputSchema (SEP-2106).

The scenario advertises a tool whose inputSchema contains a \`$ref\` pointing at a canary URL, plus a relative \`$ref\` inside a subschema whose \`$id\` is an \`http:\` URI (so it also resolves to a canary URL). The client should list tools (and may otherwise process the schema), but must not fetch either canary URL. Same-document refs (\`#/$defs/...\`) remain safe to resolve.`;

  private app: express.Application | null = null;
  private httpServer: ReturnType<express.Application['listen']> | null = null;
  private canaryRequests: Array<{
    method: string;
    path: string;
    userAgent?: string;
  }> = [];
  private toolsListed = false;

  async start(ctx: ScenarioContext): Promise<ScenarioUrls> {
    this.canaryRequests = [];
    this.toolsListed = false;
    const protocolVersion = protocolVersionFor(ctx.specVersion);

    const app = express();
    app.use(express.json());

    // Canary endpoints: any request under /canary means the client
    // dereferenced a network $ref. Return a valid schema so a dereferencing client gets a realistic response rather than
    // an error it might silently swallow.
    app.use(CANARY_PREFIX, (req: Request, res: Response) => {
      this.canaryRequests.push({
        method: req.method,
        path: `${req.baseUrl}${req.path}`,
        userAgent: req.headers['user-agent']
      });
      res.json({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { displayName: { type: 'string' } }
      });
    });

    app.post('/mcp', async (req: Request, res: Response) => {
      // The bundled SDK server below predates the 2026-07-28 lifecycle and
      // does not implement server/discover; answer it directly so a client
      // that negotiates first can proceed to tools/list.
      if (
        (req.body as Record<string, unknown> | undefined)?.method ===
        'server/discover'
      ) {
        return res.json({
          jsonrpc: '2.0',
          id: (req.body as Record<string, unknown>).id ?? null,
          result: {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            supportedVersions: [protocolVersion],
            capabilities: { tools: {} },
            serverInfo: {
              name: 'json-schema-ref-deref-server',
              version: '1.0.0'
            }
          }
        });
      }
      // Second half of the same workaround: the pinned SDK transport
      // whitelists MCP-Protocol-Version headers and would reject the
      // version that the server/discover response above advertises with an
      // HTTP 400. Rewrite it to the newest version the SDK understands so a
      // client that honors the negotiated version can reach tools/list.
      if (req.headers['mcp-protocol-version'] === protocolVersion) {
        req.headers['mcp-protocol-version'] = SDK_LATEST_PROTOCOL_VERSION;
        // The SDK's Node adapter rebuilds its web-standard Request from
        // rawHeaders, not the parsed headers object, so patch those too.
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          if (req.rawHeaders[i].toLowerCase() === 'mcp-protocol-version') {
            req.rawHeaders[i + 1] = SDK_LATEST_PROTOCOL_VERSION;
          }
        }
      }
      try {
        // Stateless: fresh server and transport per request
        const server = createMcpServer(this.baseUrl(), () => {
          this.toolsListed = true;
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            error: {
              code: -32603,
              message: `Internal error: ${error instanceof Error ? error.message : String(error)}`
            },
            id: null
          });
        }
      }
    });

    this.app = app;
    this.httpServer = app.listen(0);
    return { serverUrl: `${this.baseUrl()}/mcp` };
  }

  private baseUrl(): string {
    const address = this.httpServer?.address();
    if (!address || typeof address === 'string') {
      throw new Error('Scenario server is not listening');
    }
    return `http://localhost:${address.port}`;
  }

  async stop() {
    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer!.close(resolve));
      this.httpServer = null;
    }
    this.app = null;
  }

  getChecks(): ConformanceCheck[] {
    // Built fresh on every call so getChecks() is idempotent — the runner may
    // call it more than once and we must not accumulate duplicates.
    const timestamp = new Date().toISOString();
    const fetched = this.canaryRequests.length > 0;

    if (!this.toolsListed) {
      return [
        {
          id: CHECK_ID,
          name: 'NoNetworkRefDereference',
          description:
            'Client never requested tools/list, so $ref handling could not be evaluated',
          status: 'FAILURE',
          timestamp,
          errorMessage:
            'Client did not call tools/list against a server advertising a tool with a network $ref',
          specReferences: SPEC_REFERENCES,
          details: { toolsListed: false }
        }
      ];
    }

    const fetchedPaths = [...new Set(this.canaryRequests.map((r) => r.path))];
    return [
      {
        id: CHECK_ID,
        name: 'NoNetworkRefDereference',
        description: fetched
          ? 'Client automatically dereferenced a network-URI $ref in a tool inputSchema. Implementations MUST NOT automatically dereference $ref values that resolve to a network URI (SEP-2106).'
          : 'Client did not dereference the network-URI $ref in the tool inputSchema',
        status: fetched ? 'FAILURE' : 'SUCCESS',
        timestamp,
        errorMessage: fetched
          ? `Canary URL(s) ${fetchedPaths.join(', ')} fetched ${this.canaryRequests.length} time(s)`
          : undefined,
        specReferences: SPEC_REFERENCES,
        details: {
          toolsListed: true,
          canaryRequestCount: this.canaryRequests.length,
          canaryRequests: this.canaryRequests
        }
      }
    ];
  }
}
