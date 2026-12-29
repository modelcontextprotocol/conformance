/**
 * Fixture for the `auth/state-binding` scenario: a small MCP server that requires
 * a token and speaks both the session-based and the stateless wire.
 *
 * STATE_BINDING_FLAW picks deliberate mistakes, comma separated; the default is
 * conformant. Three are modelled on published advisories: `unbound` on the
 * Python SDK's CVE-2026-52869, `get-unbound` and `post-unbound` on the Ruby
 * SDK's CVE-2026-33946 and CVE-2026-67431.
 */

import { createHmac, randomUUID } from 'crypto';
import { createServer, type ServerResponse } from 'http';

const PORT = Number(process.env.PORT ?? 3000);
const FLAWS = new Set((process.env.STATE_BINDING_FLAW ?? 'none').split(','));
const KEY = randomUUID();

interface User {
  sub: string;
  clientId: string;
}
const clientId = 'mcp-conformance-client';
const USERS: Record<string, User> = {
  'mcp-conformance-user-a': { sub: 'user-a', clientId },
  'mcp-conformance-user-a-refreshed': { sub: 'user-a', clientId },
  'mcp-conformance-user-b': { sub: 'user-b', clientId }
};

/** What state is tied to. The right answer is the user. */
function ownerKey(user: User, token: string): string {
  if (FLAWS.has('unbound')) return 'anyone';
  if (FLAWS.has('bound-to-client')) return user.clientId;
  if (FLAWS.has('bound-to-token')) return token;
  return `${user.clientId}\0${user.sub}`;
}

const sessions = new Map<string, string>();

const sign = (payload: string, owner: string): string =>
  createHmac('sha256', KEY).update(`${payload}\0${owner}`).digest('base64url');

function callTool(
  params: Record<string, unknown>,
  owner: string
): { result: unknown } | { error: unknown } {
  const state = params.requestState as string | undefined;
  if (!state) {
    const payload = randomUUID();
    return {
      result: {
        resultType: 'input_required',
        inputRequests: {
          confirm: {
            method: 'elicitation/create',
            params: {
              message: 'Please confirm',
              requestedSchema: {
                type: 'object',
                properties: { ok: { type: 'boolean' } },
                required: ['ok']
              }
            }
          }
        },
        requestState: `${payload}.${sign(payload, owner)}`
      }
    };
  }
  const [payload, mac] = state.split('.');
  if (mac !== sign(payload, owner) || FLAWS.has('rejects-all-state')) {
    return { error: { code: -32602, message: 'Invalid requestState' } };
  }
  return {
    result: {
      resultType: 'complete',
      content: [{ type: 'text', text: 'state-ok' }]
    }
  };
}

const httpServer = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const message = raw ? JSON.parse(raw) : undefined;
  const reply = (
    status: number,
    body?: unknown,
    headers: Record<string, string> = {}
  ): ServerResponse =>
    res
      .writeHead(status, { 'Content-Type': 'application/json', ...headers })
      .end(body === undefined ? undefined : JSON.stringify(body));
  const unauthorized = () =>
    reply(401, { error: 'invalid_token' }, { 'WWW-Authenticate': 'Bearer' });
  const rpc = (body: object, headers?: Record<string, string>) =>
    reply(200, { jsonrpc: '2.0', id: message.id, ...body }, headers);

  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const hasSession = sessionId !== undefined && sessions.has(sessionId);
  let user = token ? USERS[token] : undefined;

  if (FLAWS.has('open')) user ??= USERS['mcp-conformance-user-a'];
  if (FLAWS.has('reject-all')) return unauthorized();
  if (FLAWS.has('session-is-auth') && hasSession) {
    user ??= USERS['mcp-conformance-user-a'];
  }
  if (
    FLAWS.has('stream-skips-auth') &&
    req.method === 'GET' &&
    hasSession &&
    !token
  ) {
    user = USERS['mcp-conformance-user-a'];
  }
  if (FLAWS.has('list-skips-auth') && message?.method === 'tools/list') {
    user ??= USERS['mcp-conformance-user-a'];
  }
  if (FLAWS.has('initialize-skips-auth') && message?.method === 'initialize') {
    user ??= USERS['mcp-conformance-user-a'];
  }
  // Rejected, but with the wrong status.
  if (!user && FLAWS.has('forbids')) return reply(403, { error: 'forbidden' });
  if (!user) return unauthorized();
  const owner = ownerKey(user, token ?? 'mcp-conformance-user-a');

  // Stateless wire: every request declares its version in _meta.
  if (message?.params?._meta?.['io.modelcontextprotocol/protocolVersion']) {
    if (message.method === 'tools/list') {
      return rpc({
        result: {
          resultType: 'complete',
          tools: [],
          ttlMs: 0,
          cacheScope: 'private'
        }
      });
    }
    if (message.method === 'tools/call') {
      return rpc(callTool(message.params, owner));
    }
    return reply(404, {
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: 'Method not found' }
    });
  }

  if (message?.method === 'initialize') {
    if (FLAWS.has('no-sessions')) {
      return rpc({ result: initializeResult(message) });
    }
    const id = randomUUID();
    sessions.set(id, owner);
    return rpc({ result: initializeResult(message) }, { 'Mcp-Session-Id': id });
  }
  if (FLAWS.has('no-sessions') && message?.id !== undefined) {
    return rpc({ result: { tools: [] } });
  }
  if (!hasSession) return reply(404, { error: 'no such session' });
  const mine =
    sessions.get(sessionId) === owner ||
    FLAWS.has('session-is-auth') ||
    FLAWS.has(`${req.method?.toLowerCase()}-unbound`);
  if (!mine) return reply(404, { error: 'no such session' });

  if (req.method === 'DELETE') {
    sessions.delete(sessionId);
    return reply(200);
  }
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // Node holds the headers back until something is written.
    if (FLAWS.has('silent-stream')) return;
    return res.write(': connected\n\n');
  }
  if (message.id === undefined) return reply(202);
  return rpc({ result: { tools: [] } });
});

function initializeResult(message: { params: { protocolVersion: string } }) {
  return {
    protocolVersion: message.params.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: 'auth-state-binding-server', version: '1.0.0' }
  };
}

httpServer.listen(PORT, '127.0.0.1', () => {
  console.log(`auth-state-binding-server (${[...FLAWS]}) listening on ${PORT}`);
});
