#!/usr/bin/env node

/**
 * Prompts Error Handling Negative Test Server (issue #616)
 *
 * Speaks the stateless wire protocol (2026-07-28) but returns an empty
 * messages result for any prompts/get request instead of JSON-RPC -32602.
 * The prompts-get-errors scenario should emit WARNING for both
 * prompts-get-invalid-name and prompts-get-missing-argument against this server.
 */

import express from 'express';

const app = express();
app.use(express.json());

app.post('/mcp', (req, res) => {
  const body = req.body || {};
  const id = body.id ?? null;
  const method = body.method;

  switch (method) {
    case 'server/discover':
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
          supportedVersions: ['2026-07-28'],
          capabilities: { prompts: {} },
          serverInfo: { name: 'prompts-get-errors-negative', version: '1.0.0' }
        }
      });
    case 'prompts/list':
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
          prompts: []
        }
      });
    case 'prompts/get':
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
          messages: []
        }
      });
    default:
      return res.status(404).json({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' }
      });
  }
});

const PORT = parseInt(process.env.PORT || '3010', 10);
app.listen(PORT, '127.0.0.1', () => {
  console.log(
    `prompts-get-errors negative test server running on http://localhost:${PORT}/mcp`
  );
});
