#!/usr/bin/env node

/**
 * MCP server that requires authorization, for the `server-token-validation`
 * scenario.
 *
 * It is a resource server for the conformance suite's mock authorization
 * server: bearer tokens are verified against the issuer's JWKS, and the issuer,
 * expiry and audience are checked. The keys are fetched on the first token, so
 * the server can start before the mock authorization server exists.
 *
 *   PORT                            Listening port (default 3001)
 *   MCP_CONFORMANCE_AUTH_SERVER_URL  Issuer to trust (default http://localhost:8091)
 *   TOKEN_VALIDATION_BREAK          Leave one check out, for negative tests:
 *                                   skip-audience | skip-expiry | skip-signature
 *
 * Run it against the suite:
 *
 *   npx tsx auth-token-validation-server.ts
 *   npx @modelcontextprotocol/conformance server \
 *     --url http://localhost:3001/mcp --scenario server-token-validation
 */

import express from 'express';
import { randomUUID } from 'crypto';
import * as jose from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

const BREAK_MODES = ['skip-audience', 'skip-expiry', 'skip-signature'];

const PORT = Number.parseInt(process.env.PORT || '3001', 10);
const ISSUER =
  process.env.MCP_CONFORMANCE_AUTH_SERVER_URL || 'http://localhost:8091';
const BREAK = process.env.TOKEN_VALIDATION_BREAK || '';
const REQUIRED_SCOPE = 'mcp:tools';

if (BREAK && !BREAK_MODES.includes(BREAK)) {
  console.error(
    `Unknown TOKEN_VALIDATION_BREAK="${BREAK}". Allowed: ${BREAK_MODES.join(', ')}`
  );
  process.exit(1);
}

// The canonical URI of this server. Tokens must name it in `aud`.
const RESOURCE = `http://localhost:${PORT}/mcp`;
const RESOURCE_METADATA_URL = `http://localhost:${PORT}/.well-known/oauth-protected-resource/mcp`;

const jwks = jose.createRemoteJWKSet(
  new URL(`${ISSUER.replace(/\/+$/, '')}/jwks`)
);

async function verifyAccessToken(token: string): Promise<AuthInfo> {
  let claims: jose.JWTPayload;
  try {
    if (BREAK === 'skip-signature') {
      // BROKEN: reads the claims without verifying who signed them.
      claims = jose.decodeJwt(token);
      if (claims.iss !== ISSUER || claims.aud !== RESOURCE) {
        throw new Error('unexpected issuer or audience');
      }
    } else {
      ({ payload: claims } = await jose.jwtVerify(token, jwks, {
        issuer: ISSUER,
        // BROKEN when skipped: accepts tokens issued for any resource, or none.
        audience: BREAK === 'skip-audience' ? undefined : RESOURCE,
        // BROKEN when skipped: a clock at the epoch never sees a token expire.
        currentDate: BREAK === 'skip-expiry' ? new Date(0) : undefined
      }));
    }
  } catch (error) {
    throw new InvalidTokenError(
      error instanceof Error ? error.message : 'Invalid access token'
    );
  }

  return {
    token,
    clientId: typeof claims.client_id === 'string' ? claims.client_id : '',
    scopes: typeof claims.scope === 'string' ? claims.scope.split(' ') : [],
    // requireBearerAuth checks this itself, so the broken build has to lie.
    expiresAt:
      BREAK === 'skip-expiry' ? Math.floor(Date.now() / 1000) + 60 : claims.exp,
    resource: new URL(RESOURCE)
  };
}

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'auth-token-validation-server',
    version: '1.0.0'
  });
  server.registerTool(
    'test_simple_text',
    { description: 'Returns simple text content' },
    async () => ({
      content: [
        { type: 'text', text: 'This is a simple text response for testing.' }
      ]
    })
  );
  return server;
}

const app = express();
app.use(express.json());

const protectedResourceMetadata = {
  resource: RESOURCE,
  authorization_servers: [ISSUER],
  scopes_supported: [REQUIRED_SCOPE],
  bearer_methods_supported: ['header']
};
app.get(
  [
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource'
  ],
  (_req, res) => {
    res.json(protectedResourceMetadata);
  }
);

const bearerAuth = requireBearerAuth({
  verifier: { verifyAccessToken },
  requiredScopes: [REQUIRED_SCOPE],
  resourceMetadataUrl: RESOURCE_METADATA_URL
});

const transports: Record<string, StreamableHTTPServerTransport> = {};

app.post('/mcp', bearerAuth, async (req, res) => {
  const body = req.body as { method?: string; id?: string | number };

  // The SDK does not serve the stateless lifecycle (2026-07-28) natively
  // yet. Answering `server/discover` is all this scenario needs from it.
  if (body?.method === 'server/discover') {
    res.json({
      jsonrpc: '2.0',
      id: body.id,
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        _meta: {
          'io.modelcontextprotocol/serverInfo': {
            name: 'auth-token-validation-server',
            version: '1.0.0'
          }
        }
      }
    });
    return;
  }

  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  if (sessionId && transports[sessionId]) {
    await transports[sessionId].handleRequest(req, res, req.body);
    return;
  }
  if (sessionId || body?.method !== 'initialize') {
    res.status(sessionId ? 404 : 400).json({
      jsonrpc: '2.0',
      id: body?.id ?? null,
      error: { code: -32000, message: 'Invalid or missing session ID' }
    });
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (newSessionId) => {
      transports[newSessionId] = transport;
    }
  });
  transport.onclose = () => {
    if (transport.sessionId) delete transports[transport.sessionId];
  };
  await createMcpServer().connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.delete('/mcp', bearerAuth, async (req, res) => {
  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  if (!sessionId || !transports[sessionId]) {
    res.status(404).send('Session not found');
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

app.listen(PORT, () => {
  console.log(
    `MCP token validation server running on http://localhost:${PORT}/mcp`
  );
  console.log(`  - Trusted issuer: ${ISSUER}`);
  if (BREAK) console.log(`  - Break mode: ${BREAK}`);
});
