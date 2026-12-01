/**
 * The authorization endpoint probes against a small authorization server over
 * real HTTP: one that behaves, and one broken in each way a check looks for.
 * A check that cannot fail would pass here as well, so each broken server must
 * turn its own check to FAILURE and leave the others alone. A check that could
 * not be exercised also fails, as "Not testable" (#248), and is told apart here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { runAuthorizationEndpointProbes } from './authorization-endpoint-probes.js';

type Mode =
  | 'strict'
  | 'ignores-pkce'
  | 'drops-state'
  | 'prefix-match'
  | 'login-first'
  | 'optional-pkce'
  | 'inline-login'
  | 'html-400'
  | 'json-400'
  | 'tenant';

const CLIENT_ID = 'client';
const REGISTERED = 'http://127.0.0.1:3000/callback';

/**
 * 'ignores-pkce' accepts any code_verifier. 'optional-pkce' issued a code to a
 * request without a challenge, as a server may for a client that does not use
 * PKCE, but refuses a code_verifier for it, as RFC 9700 2.1.1 requires.
 */
function tokenEndpoint(
  mode: Mode,
  req: http.IncomingMessage,
  res: http.ServerResponse
) {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const form = new URLSearchParams(body);
    res.setHeader('content-type', 'application/json');
    if (mode === 'optional-pkce' && form.has('code_verifier')) {
      res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
      return;
    }
    res
      .writeHead(200)
      .end(JSON.stringify({ access_token: 't', token_type: 'Bearer' }));
  });
}

function authorizationEndpoint(mode: Mode) {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/token') {
      tokenEndpoint(mode, req, res);
      return;
    }
    const q = url.searchParams;
    const redirect = (to: URL) => {
      res.writeHead(302, { location: to.href }).end();
    };

    if (mode === 'inline-login') {
      // A login page shown with a 200 for every request, with no redirect.
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>Please log in</html>');
      return;
    }
    if (mode === 'login-first') {
      res.writeHead(302, { location: '/login' }).end();
      return;
    }
    if (q.get('client_id') !== CLIENT_ID) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_client' }));
      return;
    }
    if (mode === 'tenant' && q.get('tenant') !== 'abc') {
      // An endpoint that needs its own query parameter to be kept.
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_request' }));
      return;
    }
    const redirectUri = q.get('redirect_uri') ?? '';
    if (
      mode === 'json-400' &&
      q.get('response_type') === 'code' &&
      redirectUri === REGISTERED &&
      !q.has('code_challenge')
    ) {
      // Refuses a request without a challenge, but directly, not by redirecting.
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_request' }));
      return;
    }
    if (
      mode === 'html-400' &&
      (!q.has('code_challenge') ||
        q.get('response_type') !== 'code' ||
        redirectUri !== REGISTERED)
    ) {
      // Every invalid request gets an HTML error page, with no OAuth error code.
      res.writeHead(400, { 'content-type': 'text/html' });
      res.end('<html>Bad request</html>');
      return;
    }
    const matches =
      mode === 'prefix-match'
        ? redirectUri.startsWith(REGISTERED)
        : redirectUri === REGISTERED;
    if (!matches) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_request' }));
      return;
    }

    const back = new URL(redirectUri);
    const withState = (target: URL) => {
      if (mode !== 'drops-state' && q.has('state')) {
        target.searchParams.set('state', q.get('state')!);
      }
      return target;
    };
    if (q.get('response_type') !== 'code') {
      back.searchParams.set('error', 'unsupported_response_type');
      redirect(withState(back));
      return;
    }
    if (!q.has('code_challenge')) {
      if (mode === 'ignores-pkce' || mode === 'optional-pkce') {
        back.searchParams.set('code', 'a-code');
      } else {
        back.searchParams.set('error', 'invalid_request');
      }
      redirect(withState(back));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>consent</html>');
  };
}

const servers = new Map<Mode, http.Server>();
const endpoints = new Map<Mode, string>();

beforeAll(async () => {
  for (const mode of [
    'strict',
    'ignores-pkce',
    'drops-state',
    'prefix-match',
    'login-first',
    'optional-pkce',
    'inline-login',
    'html-400',
    'json-400',
    'tenant'
  ] as Mode[]) {
    const server = http.createServer(authorizationEndpoint(mode));
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    servers.set(mode, server);
    endpoints.set(
      mode,
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/authorize`
    );
  }
});

afterAll(async () => {
  await Promise.all(
    [...servers.values()].map(
      (server) => new Promise((resolve) => server.close(resolve))
    )
  );
});

async function statuses(mode: Mode, clientId = CLIENT_ID) {
  const checks = await runAuthorizationEndpointProbes(
    {
      authorization_endpoint:
        mode === 'tenant'
          ? `${endpoints.get(mode)}?tenant=abc`
          : endpoints.get(mode),
      token_endpoint: endpoints.get(mode)!.replace('/authorize', '/token')
    },
    { url: 'http://127.0.0.1', clientId, port: 3000 },
    REGISTERED,
    'none'
  );
  return Object.fromEntries(
    checks.map((c) => [c.id, c.details?.untestable ? 'NOT TESTABLE' : c.status])
  );
}

describe('authorization endpoint probes over HTTP', () => {
  it('passes all three against a server that behaves', async () => {
    expect(await statuses('strict')).toEqual({
      'pkce-downgrade': 'SUCCESS',
      'error-redirect-state': 'SUCCESS',
      'redirect-uri-exact': 'SUCCESS'
    });
  });

  it('fails pkce-downgrade against a server that issues a code without a code_challenge and accepts a code_verifier for it', async () => {
    expect(await statuses('ignores-pkce')).toEqual({
      'pkce-downgrade': 'FAILURE',
      'error-redirect-state': 'SUCCESS',
      'redirect-uri-exact': 'SUCCESS'
    });
  });

  it('passes pkce-downgrade against a server that issues a code but refuses a code_verifier for it', async () => {
    expect(await statuses('optional-pkce')).toEqual({
      'pkce-downgrade': 'SUCCESS',
      'error-redirect-state': 'SUCCESS',
      'redirect-uri-exact': 'SUCCESS'
    });
  });

  it('fails error-redirect-state against a server whose error redirect drops the state', async () => {
    expect(await statuses('drops-state')).toEqual({
      'pkce-downgrade': 'SUCCESS',
      'error-redirect-state': 'FAILURE',
      'redirect-uri-exact': 'SUCCESS'
    });
  });

  it('fails redirect-uri-exact against a server that matches redirect URIs by prefix', async () => {
    expect(await statuses('prefix-match')).toEqual({
      'pkce-downgrade': 'SUCCESS',
      'error-redirect-state': 'SUCCESS',
      'redirect-uri-exact': 'FAILURE'
    });
  });

  it('cannot test any of the three against a server that asks for a login first', async () => {
    expect(await statuses('login-first')).toEqual({
      'pkce-downgrade': 'NOT TESTABLE',
      'error-redirect-state': 'NOT TESTABLE',
      'redirect-uri-exact': 'NOT TESTABLE'
    });
  });

  it('fails pkce-downgrade against a server that refuses directly with a 400 instead of an error redirect', async () => {
    expect(await statuses('json-400')).toEqual({
      'pkce-downgrade': 'FAILURE',
      'error-redirect-state': 'SUCCESS',
      'redirect-uri-exact': 'SUCCESS'
    });
  });

  it('passes all three against an endpoint that has its own query parameter, because it is kept', async () => {
    expect(await statuses('tenant')).toEqual({
      'pkce-downgrade': 'SUCCESS',
      'error-redirect-state': 'SUCCESS',
      'redirect-uri-exact': 'SUCCESS'
    });
  });

  it('does not read a login page shown with a 200 as accepting anything', async () => {
    expect(await statuses('inline-login')).toEqual({
      'pkce-downgrade': 'NOT TESTABLE',
      'error-redirect-state': 'NOT TESTABLE',
      'redirect-uri-exact': 'NOT TESTABLE'
    });
  });

  it('cannot test any of the three against a server that answers every invalid request with an HTML 400, because no error code is seen', async () => {
    expect(await statuses('html-400')).toEqual({
      'pkce-downgrade': 'NOT TESTABLE',
      'error-redirect-state': 'NOT TESTABLE',
      'redirect-uri-exact': 'NOT TESTABLE'
    });
  });

  it('cannot test any of the three when the client is not registered, because the control request is refused', async () => {
    expect(await statuses('strict', 'not-registered')).toEqual({
      'pkce-downgrade': 'NOT TESTABLE',
      'error-redirect-state': 'NOT TESTABLE',
      'redirect-uri-exact': 'NOT TESTABLE'
    });
  });
});
