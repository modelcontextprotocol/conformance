/**
 * Unit tests for the shared stateless request helper (SEP-2575 + SEP-2243):
 * standard header defaults/overrides, `_meta` injection, and JSON parsing.
 */
import http from 'http';
import { describe, test, expect } from 'vitest';
import {
  buildStandardHeaders,
  withRequestMeta,
  sendStatelessRequest,
  connectStateless,
  CONFORMANCE_CLIENT_INFO,
  DEFAULT_CLIENT_CAPABILITIES
} from './stateless';
import {
  DRAFT_PROTOCOL_VERSION,
  DRAFT_SPEC_VERSION,
  LATEST_SPEC_VERSION
} from '../types';
import { takeWireViolations } from '../validation/wire-schema';

describe('buildStandardHeaders', () => {
  test('sets the standard headers pinned to the latest release', () => {
    const headers = buildStandardHeaders('tools/list');
    expect(headers['Mcp-Method']).toBe('tools/list');
    expect(headers['MCP-Protocol-Version']).toBe(LATEST_SPEC_VERSION);
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Accept).toContain('application/json');
    expect(headers.Accept).toContain('text/event-stream');
    expect(headers['Mcp-Name']).toBeUndefined();
  });

  test('sets Mcp-Name from params.name (tools/call) and params.uri (resources/read)', () => {
    expect(
      buildStandardHeaders('tools/call', { name: 'echo' })['Mcp-Name']
    ).toBe('echo');
    expect(
      buildStandardHeaders('resources/read', { uri: 'file:///a.txt' })[
        'Mcp-Name'
      ]
    ).toBe('file:///a.txt');
  });

  test('overrides replace defaults case-insensitively', () => {
    const headers = buildStandardHeaders('tools/list', undefined, {
      headers: { 'mcp-protocol-version': '2025-06-18' }
    });
    expect(headers['MCP-Protocol-Version']).toBeUndefined();
    expect(headers['mcp-protocol-version']).toBe('2025-06-18');
  });
});

describe('withRequestMeta', () => {
  test('injects the required _meta fields', () => {
    const params = withRequestMeta({ name: 'echo' });
    const meta = params._meta as Record<string, unknown>;
    expect(meta['io.modelcontextprotocol/protocolVersion']).toBe(
      LATEST_SPEC_VERSION
    );
    expect(meta['io.modelcontextprotocol/clientInfo']).toEqual(
      CONFORMANCE_CLIENT_INFO
    );
    expect(meta['io.modelcontextprotocol/clientCapabilities']).toEqual(
      DEFAULT_CLIENT_CAPABILITIES
    );
    expect(params.name).toBe('echo');
  });

  test('keys already present in params._meta win over the defaults', () => {
    const params = withRequestMeta({
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-06-18' }
    });
    const meta = params._meta as Record<string, unknown>;
    expect(meta['io.modelcontextprotocol/protocolVersion']).toBe('2025-06-18');
    expect(meta['io.modelcontextprotocol/clientInfo']).toEqual(
      CONFORMANCE_CLIENT_INFO
    );
  });
});

describe('sendStatelessRequest', () => {
  test('parses a plain JSON response', async () => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const request = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            result: {
              tools: [],
              resultType: 'complete',
              ttlMs: 0,
              cacheScope: 'private'
            }
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const response = await sendStatelessRequest(
        `http://localhost:${port}/`,
        'tools/list'
      );
      expect(response.status).toBe(200);
      expect(response.body?.result).toEqual({
        tools: [],
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private'
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('spec version plumbing', () => {
  test('buildStandardHeaders sends the requested spec version', () => {
    const headers = buildStandardHeaders('tools/list', undefined, {
      specVersion: '2025-11-25'
    });
    expect(headers['MCP-Protocol-Version']).toBe('2025-11-25');
  });

  test('buildStandardHeaders defaults to the latest release', () => {
    const headers = buildStandardHeaders('tools/list');
    expect(headers['MCP-Protocol-Version']).toBe(LATEST_SPEC_VERSION);
  });

  test('buildStandardHeaders sends the draft wire version, not the word draft', () => {
    const headers = buildStandardHeaders('tools/list', undefined, {
      specVersion: DRAFT_SPEC_VERSION
    });
    expect(headers['MCP-Protocol-Version']).toBe(DRAFT_PROTOCOL_VERSION);
    expect(headers['MCP-Protocol-Version']).not.toBe(DRAFT_SPEC_VERSION);
  });

  test('withRequestMeta declares the requested spec version in _meta', () => {
    const params = withRequestMeta({}, '2025-11-25');
    const meta = params._meta as Record<string, unknown>;
    expect(meta['io.modelcontextprotocol/protocolVersion']).toBe('2025-11-25');
  });

  test('withRequestMeta defaults to the latest release', () => {
    const params = withRequestMeta({});
    const meta = params._meta as Record<string, unknown>;
    expect(meta['io.modelcontextprotocol/protocolVersion']).toBe(
      LATEST_SPEC_VERSION
    );
  });

  test('withRequestMeta declares the draft wire version for a draft run', () => {
    const params = withRequestMeta({}, DRAFT_SPEC_VERSION);
    const meta = params._meta as Record<string, unknown>;
    expect(meta['io.modelcontextprotocol/protocolVersion']).toBe(
      DRAFT_PROTOCOL_VERSION
    );
  });
});

describe('connectStateless', () => {
  test.each(['JSON', 'SSE'] as const)(
    'rejects mixed request and result members in %s replies',
    async (format) => {
      const server = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const { id } = JSON.parse(raw);
        const reply = {
          jsonrpc: '2.0',
          id,
          result: { resultType: 'complete', content: [] }
        };
        if (format === 'JSON') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ...reply, method: 'tools/call' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            'data: ' +
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                result: reply.result
              }) +
              '\n\n'
          );
          res.end('data: ' + JSON.stringify(reply) + '\n\n');
        }
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      );
      const { port } = server.address() as { port: number };
      try {
        const conn = await connectStateless(`http://127.0.0.1:${port}/mcp`);
        await expect(
          conn.request('tools/call', { name: 'fixture' })
        ).rejects.toThrow('Expected a JSON-RPC response envelope');
      } finally {
        takeWireViolations();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );

  test.each([
    'rpc error',
    'unexpected JSON',
    'non-JSON',
    'SSE request'
  ] as const)('redacts peer payloads in the %s exception', async (variant) => {
    const marker = 'sensitive-file-state';
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { id } = JSON.parse(raw);
      const base = { jsonrpc: '2.0', id };
      if (variant === 'non-JSON') {
        res.writeHead(502, { 'Content-Type': 'text/plain; marker=' + marker });
        res.end(marker);
      } else if (variant === 'SSE request') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          'data: ' +
            JSON.stringify({ ...base, id: 'server', method: marker }) +
            '\n\n'
        );
        res.end(
          'data: ' +
            JSON.stringify({
              ...base,
              result: {
                resultType: 'complete',
                tools: [],
                ttlMs: 0,
                cacheScope: 'private'
              }
            }) +
            '\n\n'
        );
      } else {
        res.writeHead(variant === 'rpc error' ? 400 : 502, {
          'Content-Type': 'application/json'
        });
        res.end(
          JSON.stringify({
            ...base,
            error:
              variant === 'rpc error'
                ? {
                    code: -32602,
                    message: marker,
                    data: { requestState: marker }
                  }
                : marker
          })
        );
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as { port: number };
    try {
      const conn = await connectStateless(
        `http://127.0.0.1:${port}/mcp`,
        '2026-07-28',
        { redactWirePayloads: true, requireMatchingResponseId: true }
      );
      const request = conn.request('tools/list');
      if (variant === 'rpc error' || variant === 'SSE request') {
        await expect(request).rejects.toMatchObject({
          code: variant === 'rpc error' ? -32602 : -32600,
          data: undefined
        });
      }
      await expect(request).rejects.toBeInstanceOf(Error);
      const error = await request.catch((error: Error) => error);
      expect(String(error)).not.toContain(marker);
    } finally {
      takeWireViolations();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('surfaces HTTP status and body when the error field is not JSON-RPC shaped', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream timeout' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const conn = await connectStateless(`http://localhost:${port}/`);
      await expect(conn.request('tools/list')).rejects.toThrow(
        /HTTP 502.*upstream timeout/
      );
      // The proxy body is deliberately not a JSON-RPC message.
      expect(takeWireViolations().violations).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
