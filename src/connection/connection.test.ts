import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  isStatefulVersion,
  LATEST_NEGOTIABLE_PROTOCOL_VERSION,
  NEGOTIABLE_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
  STATELESS_PROTOCOL_VERSIONS,
  STATELESS_SPEC_VERSIONS
} from './select';
import { connectStateless } from './stateless';
import { JsonRpcError } from './index';
import { DRAFT_PROTOCOL_VERSION, DRAFT_SPEC_VERSION } from '../types';
import { takeWireViolations } from '../validation/wire-schema';

describe('STATELESS_SPEC_VERSIONS', () => {
  it('contains exactly the versions isStatefulVersion rejects', () => {
    expect(STATELESS_SPEC_VERSIONS.length).toBeGreaterThan(0);
    for (const v of STATELESS_SPEC_VERSIONS) {
      expect(isStatefulVersion(v)).toBe(false);
    }
  });
  it('holds every revision from 2026-07-28 on, ending with the draft', () => {
    expect(STATELESS_SPEC_VERSIONS[0]).toBe('2026-07-28');
    expect(STATELESS_SPEC_VERSIONS[STATELESS_SPEC_VERSIONS.length - 1]).toBe(
      DRAFT_SPEC_VERSION
    );
    for (const stateful of [
      '2025-03-26',
      '2025-06-18',
      '2025-11-25'
    ] as const) {
      expect(STATELESS_SPEC_VERSIONS).not.toContain(stateful);
    }
  });
  it('maps to deduplicated wire versions', () => {
    // The draft shares 2026-07-28's wire string until the spec repo gives the
    // next draft its own marker; either way every entry is a wire string.
    expect(STATELESS_PROTOCOL_VERSIONS).toContain('2026-07-28');
    expect(STATELESS_PROTOCOL_VERSIONS).toContain(DRAFT_PROTOCOL_VERSION);
    expect(new Set(STATELESS_PROTOCOL_VERSIONS).size).toBe(
      STATELESS_PROTOCOL_VERSIONS.length
    );
    expect(STATELESS_PROTOCOL_VERSIONS).not.toContain(DRAFT_SPEC_VERSION);
  });
});

describe('NEGOTIABLE_PROTOCOL_VERSIONS', () => {
  it('holds the stateful revisions from 2025-06-18 on and no stateless one', () => {
    expect(NEGOTIABLE_PROTOCOL_VERSIONS).toEqual(['2025-06-18', '2025-11-25']);
    for (const stateless of STATELESS_PROTOCOL_VERSIONS) {
      expect(NEGOTIABLE_PROTOCOL_VERSIONS).not.toContain(stateless);
    }
    expect(LATEST_NEGOTIABLE_PROTOCOL_VERSION).toBe('2025-11-25');
  });

  it('negotiates the requested version when it has the handshake', () => {
    for (const v of NEGOTIABLE_PROTOCOL_VERSIONS) {
      expect(negotiateProtocolVersion(v)).toBe(v);
    }
  });

  it.each([...STATELESS_PROTOCOL_VERSIONS, '2025-03-26', 'bogus', undefined])(
    'answers %s with the newest negotiable version',
    (requested) => {
      expect(negotiateProtocolVersion(requested)).toBe('2025-11-25');
    }
  );
});

describe('connectStateless', () => {
  const mockFetch = vi.fn();
  vi.stubGlobal('fetch', mockFetch);
  afterEach(() => mockFetch.mockReset());

  function jsonResponse(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  }

  function sseResponse(events: string[]) {
    return new Response(events.join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    });
  }

  it('injects required _meta keys and MCP-Protocol-Version header', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: {
          tools: [],
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private'
        }
      })
    );
    const conn = await connectStateless('http://test/mcp');
    await conn.request('tools/list');

    const [, init] = mockFetch.mock.calls[0];
    expect(init.headers['MCP-Protocol-Version']).toBe('2026-07-28');
    const sent = JSON.parse(init.body);
    expect(sent.params._meta['io.modelcontextprotocol/protocolVersion']).toBe(
      '2026-07-28'
    );
    expect(
      sent.params._meta['io.modelcontextprotocol/clientInfo']
    ).toBeDefined();
    expect(
      sent.params._meta['io.modelcontextprotocol/clientCapabilities']
    ).toBeDefined();
  });

  it('throws JsonRpcError on JSON-RPC error responses', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found' }
      })
    );
    const conn = await connectStateless('http://test/mcp');
    await expect(conn.request('nope')).rejects.toSatisfy(
      (e) => e instanceof JsonRpcError && e.code === -32601
    );
  });

  it('throws on non-2xx JSON without a JSON-RPC error envelope', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({ detail: 'gateway rejected' }, 502)
    );
    const conn = await connectStateless('http://test/mcp');
    await expect(conn.request('tools/list')).rejects.toThrow(/HTTP 502/);
    // The gateway body is deliberately not a JSON-RPC message.
    expect(takeWireViolations().violations).toHaveLength(1);
  });

  it('throws a useful error for non-JSON non-SSE responses', async () => {
    mockFetch.mockResolvedValue(
      new Response('<html>500</html>', {
        status: 500,
        headers: { 'content-type': 'text/html' }
      })
    );
    const conn = await connectStateless('http://test/mcp');
    await expect(conn.request('tools/list')).rejects.toThrow(/HTTP 500/);
  });

  it('parses SSE: collects notifications and returns final result (LF)', async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"t1","progress":1}}\n\n',
        'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[],"resultType":"complete","done":true}}\n\n'
      ])
    );
    const conn = await connectStateless('http://test/mcp');
    const result = await conn.request<{ done: boolean }>('tools/call', {
      name: 'echo',
      arguments: {}
    });
    expect(result.done).toBe(true);
    expect(conn.notifications).toHaveLength(1);
    expect(conn.notifications[0].method).toBe('notifications/progress');
  });

  it('parses SSE with CRLF line endings', async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        'event: message\r\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[],"resultType":"complete","ok":true}}\r\n\r\n'
      ])
    );
    const conn = await connectStateless('http://test/mcp');
    const result = await conn.request<{ ok: boolean }>('tools/call', {
      name: 'echo',
      arguments: {}
    });
    expect(result.ok).toBe(true);
  });

  it('rejects server-to-client requests on the SSE stream', async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        'event: message\ndata: {"jsonrpc":"2.0","id":99,"method":"elicitation/create","params":{"message":"Name?","requestedSchema":{"type":"object","properties":{}}}}\n\n'
      ])
    );
    const conn = await connectStateless('http://test/mcp');
    await expect(
      conn.request('tools/call', { name: 'echo', arguments: {} })
    ).rejects.toThrow(/MRTR/);
  });
});
