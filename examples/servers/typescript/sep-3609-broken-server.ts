#!/usr/bin/env node

/**
 * SEP-3609 negative test server.
 *
 * A localhost server that is not public and requires no access token, and
 * breaks every SEP-3609 rule the http-request-security scenario checks:
 *
 * - It validates Origin only. A request with no Origin is served whatever its
 *   Host says, so a DNS-rebinding request is processed.
 * - It allows every origin through CORS (`Access-Control-Allow-Origin: *`).
 * - It parses the POST body as JSON whatever the Content-Type is, including
 *   when the header is missing.
 *
 * Speaks the sessionless 2026-07-28 wire (SEP-2575) and serves only
 * `server/discover`. Every request the scenario expects a rejection for gets a
 * well-formed HTTP 200 here. DO NOT use this pattern in production.
 */

import http from 'http';

const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': '*'
};

function isLocalhostOrigin(origin: string): boolean {
  try {
    return LOCALHOST_HOSTNAMES.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown
): void {
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json'
  });
  res.end(JSON.stringify(payload));
}

const server = http.createServer((req, res) => {
  if (new URL(req.url ?? '/', 'http://localhost').pathname !== '/mcp') {
    res.writeHead(404, CORS_HEADERS).end();
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS).end();
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { ...CORS_HEADERS, Allow: 'POST, OPTIONS' }).end();
    return;
  }

  // BROKEN: Origin is the only header validated. Host is never looked at.
  const origin = req.headers.origin;
  if (origin !== undefined && !isLocalhostOrigin(origin)) {
    sendJson(res, 403, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: `Invalid Origin: ${origin}` }
    });
    return;
  }

  // BROKEN: the body is read as JSON without looking at Content-Type.
  req.setEncoding('utf8');
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    let body: { id?: unknown; method?: unknown };
    try {
      body = JSON.parse(raw);
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' }
      });
      return;
    }

    const id = body.id ?? null;
    if (body.method === 'server/discover') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
          supportedVersions: ['2026-07-28'],
          capabilities: {},
          serverInfo: { name: 'sep-3609-broken-server', version: '1.0.0' }
        }
      });
      return;
    }

    sendJson(res, 404, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found' }
    });
  });
});

const PORT = parseInt(process.env.PORT || '3010', 10);
server.listen(PORT, '127.0.0.1', () => {
  console.log(
    `SEP-3609 negative test server running on http://localhost:${PORT}/mcp`
  );
});
