import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { withOAuth } from '@modelcontextprotocol/sdk/client/middleware.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { LATEST_SPEC_VERSION } from '../../../../src/types.js';
import { STATELESS_PROTOCOL_VERSIONS } from '../../../../src/connection/select.js';

// The SDK Client does not speak the stateless lifecycle (SEP-2575) yet, so
// the example clients pick the wire here from the protocol version the runner
// asks for. The env var is read per call, not at import, so one process can
// run scenarios at different versions (the in-process tests do).

/**
 * True when the runner asked for a stateless revision. The version→lifecycle
 * mapping is spec knowledge a client must own; these in-repo clients import
 * the stateless set from src/ so it cannot drift from the runner's.
 */
export function useStatelessLifecycle(): boolean {
  const version = process.env.MCP_CONFORMANCE_PROTOCOL_VERSION;
  return version !== undefined && STATELESS_PROTOCOL_VERSIONS.includes(version);
}

/**
 * Wire protocolVersion for stateless requests: the runner-resolved version
 * when available, the latest release otherwise.
 */
export function statelessProtocolVersion(): string {
  return process.env.MCP_CONFORMANCE_PROTOCOL_VERSION ?? LATEST_SPEC_VERSION;
}

export const STATELESS_META_BASE = {
  'io.modelcontextprotocol/clientInfo': {
    name: 'conformance-test-client',
    version: '1.0.0'
  },
  'io.modelcontextprotocol/clientCapabilities': {
    tools: {},
    roots: {},
    sampling: {},
    elicitation: {}
  }
};

let nextStatelessId = 1;

/** One stateless JSON-RPC request; resolves to `result`, throws on an error. */
export async function statelessRequest(
  serverUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  fetchFn: FetchLike = fetch,
  extraHeaders?: HeadersInit
): Promise<any> {
  const protocolVersion = statelessProtocolVersion();
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    ...STATELESS_META_BASE,
    ...((params._meta as object | undefined) ?? {})
  };
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json');
  // Servers built on the SDK's StreamableHTTPServerTransport reject
  // requests that don't accept both JSON and SSE responses.
  headers.set('Accept', 'application/json, text/event-stream');
  headers.set('MCP-Protocol-Version', protocolVersion);
  const response = await fetchFn(serverUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: nextStatelessId++,
      method,
      params: { ...params, _meta }
    })
  });
  if (!response.ok) {
    // Error bodies are not always JSON-RPC (e.g. an OAuth error from the
    // resource server's bearer check), so report the status with what there is.
    const detail = await response.text().catch(() => '');
    throw new Error(`${method} failed: HTTP ${response.status} ${detail}`);
  }
  const body = await response.json();
  if (body.error) {
    throw new Error(
      `${method} failed: ${body.error.code} ${body.error.message}`
    );
  }
  return body.result;
}

/** The slice of an MCP session the example clients need, on either wire. */
export interface McpSession {
  listTools(): Promise<{ tools: Array<{ name: string }> }>;
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

type SessionTransportOptions = Pick<
  StreamableHTTPClientTransportOptions,
  'fetch' | 'authProvider' | 'requestInit'
>;

/**
 * Open an MCP session on the lifecycle the run's protocol version uses: the
 * SDK Client (initialize handshake) for stateful revisions, per-request
 * `_meta` POSTs for stateless ones. The same `options` drive both: a custom
 * `fetch` wraps every request, an `authProvider` answers a 401 through the
 * SDK's OAuth flow, and `requestInit` headers are sent as given. One
 * difference: the stateless `authProvider` path does not step up on a 403
 * `insufficient_scope` the way the SDK transport does.
 */
export async function connectMcp(
  serverUrl: string,
  clientName: string,
  options: SessionTransportOptions = {}
): Promise<McpSession> {
  if (useStatelessLifecycle()) {
    let fetchFn: FetchLike = options.fetch ?? fetch;
    if (options.authProvider) {
      fetchFn = withOAuth(options.authProvider, serverUrl)(fetchFn);
    }
    const request = (method: string, params?: Record<string, unknown>) =>
      statelessRequest(
        serverUrl,
        method,
        params,
        fetchFn,
        options.requestInit?.headers
      );
    return {
      listTools: () => request('tools/list'),
      callTool: (name, args = {}) =>
        request('tools/call', { name, arguments: args }),
      close: async () => {}
    };
  }

  const client = new Client(
    { name: clientName, version: '1.0.0' },
    { capabilities: {} }
  );
  const transport = new StreamableHTTPClientTransport(
    new URL(serverUrl),
    options
  );
  await client.connect(transport);
  return {
    listTools: () => client.listTools(),
    callTool: (name, args = {}) => client.callTool({ name, arguments: args }),
    close: () => transport.close()
  };
}
