#!/usr/bin/env node

/**
 * MCP Server WITHOUT MCP-Protocol-Version header validation - Negative Test Case
 *
 * Accepts every request regardless of the MCP-Protocol-Version header value.
 * This server should FAIL the server-protocol-version-header conformance scenario.
 */

import { createServer } from 'http';

const PORT = parseInt(process.env.PORT || '3010', 10);

const server = createServer(async (req, res) => {
  if (req.method === 'DELETE') {
    res.writeHead(200).end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

  if (body.method === 'initialize') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Mcp-Session-Id': 'no-validation-session'
    });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: body.params?.protocolVersion ?? '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: {
            name: 'no-protocol-version-validation',
            version: '1.0.0'
          }
        }
      })
    );
    return;
  }

  if (body.id === undefined) {
    res.writeHead(202).end();
    return;
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: body.method === 'tools/list' ? { tools: [] } : {}
    })
  );
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Broken server running on http://localhost:${PORT}/mcp`);
});
