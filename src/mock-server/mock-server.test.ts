import { describe, it, expect, vi } from 'vitest';
import { createServerFor } from './select';
import { createServerStateful } from './stateful';
import {
  createServerStateless,
  validateStatelessRequest,
  withRequiredResultFields,
  CACHEABLE_RESULT_METHODS
} from './stateless';
import { STATELESS_PROTOCOL_VERSIONS } from '../connection/select';
import { takeWireViolations } from '../validation/wire-schema';

// The stateless mock is exercised at the first stateless release; the
// stateful mock at the last stateful one.
const STATELESS = '2026-07-28' as const;
const STATEFUL = '2025-11-25' as const;

const meta = {
  'io.modelcontextprotocol/protocolVersion': STATELESS,
  'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {}
};
const headers = { 'mcp-protocol-version': STATELESS };

async function post(url: string, body: object, headers: object = {}) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json() };
}

describe('validateStatelessRequest', () => {
  it('returns reject for invalid requests', () => {
    const v = validateStatelessRequest(
      {
        headers: {},
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: meta }
        }
      },
      {},
      [STATELESS]
    );
    expect(v).toMatchObject({ kind: 'reject', status: 400 });
  });

  it('returns handled for server/discover', () => {
    const v = validateStatelessRequest(
      {
        headers,
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: { _meta: meta }
        }
      },
      {},
      [STATELESS]
    );
    expect(v).toMatchObject({ kind: 'handled', status: 200 });
  });

  it('returns route for valid non-discover requests', () => {
    const v = validateStatelessRequest(
      {
        headers,
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: meta }
        }
      },
      {},
      [STATELESS]
    );
    expect(v).toMatchObject({ kind: 'route', id: 1, method: 'tools/list' });
  });

  it('includes the draft-required result members on the server/discover result', () => {
    const v = validateStatelessRequest(
      {
        headers,
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: { _meta: meta }
        }
      },
      {},
      [STATELESS]
    );
    expect(v).toMatchObject({
      kind: 'handled',
      body: {
        result: { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }
      }
    });
  });

  it('rejects versions outside the supported list with -32022 and echoes it', () => {
    const v = validateStatelessRequest(
      {
        headers: { 'mcp-protocol-version': '2099-01-01' },
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: {
            _meta: {
              ...meta,
              'io.modelcontextprotocol/protocolVersion': '2099-01-01'
            }
          }
        }
      },
      {},
      [STATELESS]
    );
    expect(v).toMatchObject({
      kind: 'reject',
      status: 400,
      body: {
        error: {
          code: -32022,
          data: { supported: [STATELESS], requested: '2099-01-01' }
        }
      }
    });
  });
});

describe('withRequiredResultFields', () => {
  it('stamps resultType "complete" when the handler omitted it', () => {
    expect(withRequiredResultFields('tools/call', { content: [] })).toEqual({
      resultType: 'complete',
      content: []
    });
  });

  it('adds ttlMs and cacheScope for every cacheable method', () => {
    for (const method of CACHEABLE_RESULT_METHODS) {
      expect(withRequiredResultFields(method, {})).toEqual({
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private'
      });
    }
  });

  it('does not add caching hints to non-cacheable results', () => {
    const result = withRequiredResultFields('tools/call', {
      content: []
    });
    expect(result).not.toHaveProperty('ttlMs');
    expect(result).not.toHaveProperty('cacheScope');
  });

  it('preserves members the handler set itself', () => {
    expect(
      withRequiredResultFields('tools/call', {
        resultType: 'input_required',
        inputRequests: {}
      })
    ).toMatchObject({ resultType: 'input_required' });
    expect(
      withRequiredResultFields('tools/list', {
        ttlMs: 5000,
        cacheScope: 'public',
        tools: []
      })
    ).toMatchObject({ ttlMs: 5000, cacheScope: 'public' });
  });

  it('passes non-object results through untouched', () => {
    expect(withRequiredResultFields('tools/call', null)).toBeNull();
    expect(withRequiredResultFields('tools/call', [1])).toEqual([1]);
  });
});

describe('createServerFor', () => {
  it('returns a stateful factory for dated 2025-x versions', async () => {
    const srv = await createServerFor('2025-11-25')({
      'tools/list': () => ({ tools: [] })
    });
    try {
      // Only the stateful (initialize handshake) impl answers initialize.
      const r = await fetch(srv.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 't', version: '1' }
          }
        })
      });
      expect(r.status).toBe(200);
    } finally {
      await srv.close();
    }
  });
  it('returns a stateless factory bound to the requested version', async () => {
    const srv = await createServerFor(STATELESS)({});
    try {
      const { status, body } = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: { _meta: meta }
        },
        headers
      );
      expect(status).toBe(200);
      expect(body.result.supportedVersions).toEqual([STATELESS]);
    } finally {
      await srv.close();
    }
  });
});

describe('createServerStateless', () => {
  it('redacts malformed JSON from the response and parser logs', async () => {
    const srv = await createServerStateless({}, STATELESS, {
      redactWirePayloads: true,
      mountRoutes: (app) => {
        app.set('env', 'development');
      }
    });
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const marker = 'opaque-file-request-state';
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'x' + marker
      });
      expect(res.status).toBe(400);
      const body = await res.text();
      expect(body).not.toContain(marker);
      expect(JSON.parse(body)).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Could not process the request body.' }
      });
      expect(logError).not.toHaveBeenCalled();
    } finally {
      logError.mockRestore();
      await srv.close();
    }
  });

  it('redacts unexpected handler errors when wire redaction is enabled', async () => {
    const srv = await createServerStateless(
      {
        'tools/list': () => {
          throw new Error('opaque-file-request-state');
        }
      },
      STATELESS,
      { redactWirePayloads: true }
    );
    try {
      const { status, body } = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: meta }
        },
        headers
      );
      expect(status).toBe(500);
      expect(body.error).toEqual({ code: -32603, message: 'Internal error.' });
    } finally {
      await srv.close();
    }
  });

  it('rejects requests missing the version header', async () => {
    const srv = await createServerStateless({});
    try {
      const { status, body } = await post(srv.url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: meta }
      });
      expect(status).toBe(400);
      expect(body.error.code).toBe(-32020);
    } finally {
      await srv.close();
    }
  });

  it('rejects requests missing required _meta keys', async () => {
    const srv = await createServerStateless({});
    try {
      const { status, body } = await post(
        srv.url,
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        { 'mcp-protocol-version': STATELESS }
      );
      expect(status).toBe(400);
      expect(body.error.code).toBe(-32602);
      // The request is deliberately schema-invalid (missing params._meta).
      expect(takeWireViolations().violations).toHaveLength(1);
    } finally {
      await srv.close();
    }
  });

  it('serves server/discover, defaulting to every known stateless wire version', async () => {
    const srv = await createServerStateless({});
    try {
      const { status, body } = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: { _meta: meta }
        },
        { 'mcp-protocol-version': STATELESS }
      );
      expect(status).toBe(200);
      expect(body.result.supportedVersions).toEqual(
        STATELESS_PROTOCOL_VERSIONS
      );
      // Spec PR #3002: server identity lives in the result `_meta`.
      expect(body.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe(
        'conformance-mock-server'
      );
    } finally {
      await srv.close();
    }
  });

  it('accepts the version it was created for and rejects others with -32022', async () => {
    const srv = await createServerStateless(
      { 'tools/list': () => ({ tools: [] }) },
      STATELESS
    );
    try {
      const accepted = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: meta }
        },
        headers
      );
      expect(accepted.status).toBe(200);

      const rejected = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {
            _meta: {
              ...meta,
              'io.modelcontextprotocol/protocolVersion': '2099-01-01'
            }
          }
        },
        { 'mcp-protocol-version': '2099-01-01' }
      );
      expect(rejected.status).toBe(400);
      expect(rejected.body.error.code).toBe(-32022);
      expect(rejected.body.error.data.supported).toEqual([STATELESS]);
      expect(rejected.body.error.data.requested).toBe('2099-01-01');
    } finally {
      await srv.close();
    }
  });

  it('routes to handlers and records requests', async () => {
    const srv = await createServerStateless({
      'tools/list': () => ({
        tools: [{ name: 'x', inputSchema: { type: 'object' } }]
      })
    });
    try {
      const { body } = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: meta }
        },
        { 'mcp-protocol-version': STATELESS }
      );
      expect(body.result.tools[0].name).toBe('x');
      expect(srv.recorded).toHaveLength(1);
      expect(srv.recorded[0].method).toBe('tools/list');
    } finally {
      await srv.close();
    }
  });

  it('records requests rejected by validation (missing _meta)', async () => {
    const srv = await createServerStateless({});
    try {
      const { status } = await post(
        srv.url,
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        { 'mcp-protocol-version': STATELESS }
      );
      expect(status).toBe(400);
      expect(srv.recorded.map((r) => r.method)).toEqual(['tools/list']);
      // The request is deliberately schema-invalid (missing params._meta).
      expect(takeWireViolations().violations).toHaveLength(1);
    } finally {
      await srv.close();
    }
  });

  it('does not record the server/discover preamble', async () => {
    const srv = await createServerStateless({});
    try {
      const { status } = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: { _meta: meta }
        },
        { 'mcp-protocol-version': STATELESS }
      );
      expect(status).toBe(200);
      expect(srv.recorded).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });

  it('stamps the draft-required result members onto handler results', async () => {
    const srv = await createServerStateless({
      'tools/list': () => ({
        tools: [{ name: 'x', inputSchema: { type: 'object' } }]
      }),
      'tools/call': () => ({ content: [{ type: 'text', text: 'ok' }] })
    });
    try {
      const list = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: meta }
        },
        headers
      );
      expect(list.body.result).toMatchObject({
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        tools: [{ name: 'x' }]
      });

      const call = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { _meta: meta, name: 'x' }
        },
        headers
      );
      expect(call.body.result).toMatchObject({ resultType: 'complete' });
      expect(call.body.result).not.toHaveProperty('ttlMs');
      expect(call.body.result).not.toHaveProperty('cacheScope');
    } finally {
      await srv.close();
    }
  });

  it('preserves a resultType the handler set itself', async () => {
    const srv = await createServerStateless({
      'tools/call': () => ({ resultType: 'input_required', inputRequests: {} })
    });
    try {
      const { body } = await post(
        srv.url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { _meta: meta, name: 'x' }
        },
        headers
      );
      expect(body.result.resultType).toBe('input_required');
    } finally {
      await srv.close();
    }
  });

  it('returns -32601 for unknown methods', async () => {
    const srv = await createServerStateless({});
    try {
      const { status, body } = await post(
        srv.url,
        { jsonrpc: '2.0', id: 1, method: 'nope', params: { _meta: meta } },
        { 'mcp-protocol-version': STATELESS }
      );
      expect(status).toBe(404);
      expect(body.error.code).toBe(-32601);
    } finally {
      await srv.close();
    }
  });
});

describe('createServerStateful', () => {
  async function postInit(url: string) {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 't', version: '1' }
        }
      })
    });
    return {
      status: r.status,
      contentType: r.headers.get('content-type') ?? ''
    };
  }

  it('accepts initialize and routes to handlers, recording non-preamble', async () => {
    const srv = await createServerStateful(
      { 'tools/list': () => ({ tools: [] }) },
      STATEFUL
    );
    try {
      // SDK transport in sessionless mode handles initialize internally; we
      // can drive it via the SDK Client.
      const { Client } =
        await import('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } =
        await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const client = new Client(
        { name: 't', version: '1' },
        { capabilities: {} }
      );
      await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
      await client.listTools();
      await client.close();
      expect(srv.recorded.map((r) => r.method)).toEqual(['tools/list']);
    } finally {
      await srv.close();
    }
  });

  it('derives capabilities from handler keys; non-tools handler does not 500 initialize', async () => {
    const srv = await createServerStateful(
      { 'prompts/list': () => ({ prompts: [] }) },
      STATEFUL
    );
    try {
      const { status, contentType } = await postInit(srv.url);
      expect(status).toBe(200);
      expect(contentType).not.toContain('text/html');
    } finally {
      await srv.close();
    }
  });

  it('records requests for unregistered methods (parity with stateless)', async () => {
    const srv = await createServerStateful(
      { 'tools/list': () => ({ tools: [] }) },
      STATEFUL
    );
    try {
      const { Client } =
        await import('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } =
        await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const { ResultSchema } =
        await import('@modelcontextprotocol/sdk/types.js');
      const client = new Client(
        { name: 't', version: '1' },
        { capabilities: {} }
      );
      await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)));
      await client
        .request(
          { method: 'tools/call', params: { name: 'nope' } },
          ResultSchema
        )
        .catch(() => {});
      await client.close();
      expect(srv.recorded.map((r) => r.method)).toContain('tools/call');
    } finally {
      await srv.close();
    }
  });
});

describe('wire violation attribution', () => {
  it('does not blame the harness for the JSON-RPC-mandated id:null on error replies', async () => {
    const srv = await createServerStateless({}, STATELESS);
    try {
      // An id-less, _meta-less message forces a reject reply carrying
      // `id: null` (JSON-RPC 2.0 when the request id cannot be determined).
      await post(srv.url, { jsonrpc: '2.0', method: 'tools/call' }, headers);
      const { violations } = takeWireViolations();
      expect(violations.filter((v) => v.origin === 'harness')).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it('does not record an implementation violation for an unparsed body (wrong Content-Type)', async () => {
    const stateless = await createServerStateless({}, STATELESS);
    const stateful = await createServerStateful({}, STATEFUL);
    try {
      for (const url of [stateless.url, stateful.url]) {
        await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: '{"jsonrpc":"2.0","id":1,"method":"ping"}'
        });
      }
      const { violations } = takeWireViolations();
      expect(violations.filter((v) => v.origin === 'implementation')).toEqual(
        []
      );
    } finally {
      await stateless.close();
      await stateful.close();
    }
  });

  it('validates stateful client traffic against the version the client declares, not the run version', async () => {
    const srv = await createServerStateful({}, '2025-11-25');
    try {
      const batch = [{ jsonrpc: '2.0', id: 1, method: 'ping' }];
      // Batch arrays are only legal at 2025-03-26; a client that negotiated
      // that version declares it on the request.
      await post(srv.url, batch, { 'mcp-protocol-version': '2025-03-26' });
      const negotiated = takeWireViolations();
      expect(
        negotiated.violations.filter((v) => v.origin === 'implementation')
      ).toEqual([]);

      // No header: the header only exists from 2025-06-18, whose spec says
      // to assume 2025-03-26 — where the batch is legal.
      await post(srv.url, batch);
      const headerless = takeWireViolations();
      expect(
        headerless.violations.filter((v) => v.origin === 'implementation')
      ).toEqual([]);

      await post(srv.url, batch, { 'mcp-protocol-version': '2025-11-25' });
      const runVersion = takeWireViolations();
      expect(
        runVersion.violations.some(
          (v) =>
            v.origin === 'implementation' &&
            v.errors.some((e) => e.includes('batch'))
        )
      ).toBe(true);
    } finally {
      await srv.close();
    }
  });
});
