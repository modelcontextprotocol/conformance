import { describe, it, expect, vi, beforeEach } from 'vitest';
import { request } from 'undici';
import { runAuthorizationEndpointProbes } from './authorization-endpoint-probes.js';
import { AuthorizationCodeGrantScenario } from './authorization-code-grant.js';
import { startCallbackServer } from '../authorization-server/auth/helpers/createCallbackServer';

vi.mock('undici', () => ({
  request: vi.fn()
}));

vi.mock('../authorization-server/auth/helpers/createCallbackServer', () => ({
  startCallbackServer: vi.fn()
}));

const mockedRequest = vi.mocked(request);
const mockedStartCallbackServer = vi.mocked(startCallbackServer);

const AUTHORIZATION_ENDPOINT = 'https://example.com/authorize';
const TOKEN_ENDPOINT = 'https://example.com/token';
const REDIRECT_URI = 'http://127.0.0.1:3000/callback';

const OPTIONS = {
  url: 'https://example.com',
  clientId: 'client',
  port: 3000
};
const METADATA = {
  authorization_endpoint: AUTHORIZATION_ENDPOINT,
  token_endpoint: TOKEN_ENDPOINT
};

type Reply = {
  status: number;
  location?: string;
  body?: string;
  headers?: Record<string, string>;
};
/** A reply, or a function of the state the request sent (for redirects that echo it). */
type Answer = Reply | ((state: string) => Reply);

/** What each kind of request gets. A request kind that is not listed gets a login redirect. */
type Server = Partial<{
  control: Answer;
  downgrade: Answer;
  unsupported: Answer;
  near: Answer;
  token: Reply;
}>;

const LOGIN: Reply = { status: 302, location: 'https://example.com/login' };
const PAGE: Reply = { status: 200 };
const BAD_REQUEST: Reply = { status: 400 };
const json = (status: number, body: object): Reply => ({
  status,
  body: JSON.stringify(body)
});
const errorRedirect =
  (error: string, withState = true): Answer =>
  (state) => ({
    status: 302,
    location: `${REDIRECT_URI}?error=${error}${withState ? `&state=${state}` : ''}`
  });

/** Routes each request by its shape, so tests do not depend on the order of requests. */
function serve(server: Server) {
  mockedRequest.mockReset();
  mockedRequest.mockImplementation((async (input: any) => {
    const url = new URL(String(input));
    let answer: Answer | undefined;
    if (url.origin + url.pathname === TOKEN_ENDPOINT) {
      answer = server.token ?? json(400, { error: 'invalid_grant' });
    } else {
      const q = url.searchParams;
      if (q.get('redirect_uri') !== REDIRECT_URI) answer = server.near;
      else if (q.get('response_type') !== 'code') answer = server.unsupported;
      else if (!q.has('code_challenge')) answer = server.downgrade;
      else answer = server.control;
    }
    const reply =
      typeof answer === 'function'
        ? answer(url.searchParams.get('state') ?? '')
        : (answer ?? LOGIN);
    const text = reply.body ?? '';
    return {
      statusCode: reply.status,
      headers: {
        ...(reply.location ? { location: reply.location } : {}),
        ...(reply.headers ?? {})
      },
      body: {
        text: async () => text,
        json: async () => JSON.parse(text)
      }
    };
  }) as any);
}

async function run(authMethod: 'none' | null = 'none') {
  const checks = await runAuthorizationEndpointProbes(
    METADATA,
    OPTIONS,
    REDIRECT_URI,
    authMethod
  );
  return Object.fromEntries(checks.map((c) => [c.id, c]));
}

/** Expects a check that failed because it could not be exercised (#248). */
function expectNotTestable(check: any, textInReason?: string) {
  expect(check.status).toBe('FAILURE');
  expect(check.details?.untestable).toBe(true);
  expect(check.errorMessage).toMatch(/^Not testable: /);
  if (textInReason) expect(check.errorMessage).toContain(textInReason);
}

describe('authorization endpoint probes', () => {
  beforeEach(() => {
    mockedRequest.mockReset();
    mockedStartCallbackServer.mockReset();
  });

  it('returns no checks without a client id or an authorization endpoint', async () => {
    expect(
      await runAuthorizationEndpointProbes(
        METADATA,
        { url: 'x' } as any,
        REDIRECT_URI
      )
    ).toEqual([]);
    expect(
      await runAuthorizationEndpointProbes({}, OPTIONS, REDIRECT_URI)
    ).toEqual([]);
    expect(mockedRequest).not.toHaveBeenCalled();
  });

  it('sends a valid control, a request without code_challenge, an unsupported response_type and two near-match redirect URIs', async () => {
    serve({ control: PAGE });
    await run();

    const calls = mockedRequest.mock.calls;
    const urls = calls.map((call) => new URL(String(call[0])));
    expect(urls).toHaveLength(5);
    for (const url of urls) {
      expect(url.origin + url.pathname).toBe(AUTHORIZATION_ENDPOINT);
      expect(url.searchParams.get('client_id')).toBe('client');
      expect(url.searchParams.get('state')).toBeTruthy();
    }
    const [control, downgrade, unsupported, near1, near2] = urls;
    // The control is valid in every way.
    expect(control.searchParams.get('response_type')).toBe('code');
    expect(control.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(control.searchParams.get('code_challenge_method')).toBe('S256');
    expect(control.searchParams.get('code_challenge')).toBeTruthy();
    // Each probe changes one thing.
    expect(downgrade.searchParams.has('code_challenge')).toBe(false);
    expect(downgrade.searchParams.has('code_challenge_method')).toBe(false);
    expect(unsupported.searchParams.get('response_type')).toBe(
      'conformance-unsupported'
    );
    expect(unsupported.searchParams.get('code_challenge')).toBeTruthy();
    expect(near1.searchParams.get('redirect_uri')).toBe(
      `${REDIRECT_URI}/extra`
    );
    expect(near2.searchParams.get('redirect_uri')).toBe(`${REDIRECT_URI}x`);
    // The near-match requests elicit the same error as the baseline, so a
    // refusal can be compared with an error redirect for the registered URI.
    expect(near1.searchParams.get('response_type')).toBe(
      'conformance-unsupported'
    );
    expect(near2.searchParams.get('response_type')).toBe(
      'conformance-unsupported'
    );
    // A different state for every request, and a timeout on every request.
    expect(new Set(urls.map((u) => u.searchParams.get('state'))).size).toBe(5);
    for (const call of calls) {
      expect((call[1] as any).headersTimeout).toBeGreaterThan(0);
      expect((call[1] as any).bodyTimeout).toBeGreaterThan(0);
    }
  });

  describe('when the control request is refused', () => {
    it.each([
      ['400 invalid_client', json(400, { error: 'invalid_client' })],
      ['a bare 403', { status: 403 }],
      ['a 429', { status: 429 }],
      ['a 500', { status: 500 }],
      ['an error redirect', errorRedirect('invalid_request')]
    ] as [string, Answer][])(
      'reports all three as not testable, for %s',
      async (_label, control) => {
        serve({ control, downgrade: BAD_REQUEST, near: BAD_REQUEST });
        const checks = await run();
        for (const id of [
          'pkce-downgrade',
          'error-redirect-state',
          'redirect-uri-exact'
        ]) {
          expectNotTestable(checks[id], 'control request');
        }
      }
    );

    it('stops after the control request', async () => {
      serve({ control: { status: 400 } });
      await run();
      expect(mockedRequest).toHaveBeenCalledTimes(1);
    });
  });

  it('reports not testable, not a pass, when every answer is a login page', async () => {
    serve({});
    const checks = await run();
    for (const id of [
      'pkce-downgrade',
      'error-redirect-state',
      'redirect-uri-exact'
    ]) {
      expectNotTestable(checks[id], 'login');
    }
  });

  it('does not read a 200 page as accepting a near-match redirect URI', async () => {
    // A login page or an "invalid redirect URI" page, shown with a 200 for
    // every request, says nothing about how the redirect URI is matched.
    serve({
      control: PAGE,
      downgrade: PAGE,
      unsupported: PAGE,
      near: PAGE
    });
    const checks = await run();
    expectNotTestable(checks['pkce-downgrade']);
    expectNotTestable(checks['error-redirect-state']);
    expectNotTestable(checks['redirect-uri-exact']);
  });

  describe('pkce-downgrade', () => {
    it('passes on an error redirect with invalid_request', async () => {
      serve({ control: PAGE, downgrade: errorRedirect('invalid_request') });
      expect((await run())['pkce-downgrade'].status).toBe('SUCCESS');
    });

    it('fails when the refusal is for another reason (the wrong-reason trap)', async () => {
      serve({ control: PAGE, downgrade: errorRedirect('access_denied') });
      const check = (await run())['pkce-downgrade'];
      expect(check.status).toBe('FAILURE');
      expect(check.details?.untestable).toBeUndefined();
      expect(check.errorMessage).toContain('invalid_request');

      serve({
        control: PAGE,
        downgrade: json(400, { error: 'invalid_scope' })
      });
      const direct = (await run())['pkce-downgrade'];
      expect(direct.status).toBe('FAILURE');
      expect(direct.errorMessage).toContain('invalid_scope');
    });

    it('fails on a direct 400 with invalid_request: it refuses, but is not the authorization error response', async () => {
      serve({
        control: PAGE,
        downgrade: json(400, { error: 'invalid_request' })
      });
      const check = (await run())['pkce-downgrade'];
      expect(check.status).toBe('FAILURE');
      expect(check.details?.untestable).toBeUndefined();
      expect(check.errorMessage).toContain('answered directly');
      expect(check.errorMessage).toContain('redirecting to the redirect URI');
    });

    it.each([401, 403, 404, 429])(
      'is not testable for HTTP %i even when the body says invalid_request',
      async (status) => {
        serve({
          control: PAGE,
          downgrade: json(status, { error: 'invalid_request' })
        });
        expectNotTestable((await run())['pkce-downgrade'], `HTTP ${status}`);
      }
    );

    it.each([
      ['an HTML page', { status: 400, body: '<html>Bad request</html>' }],
      ['malformed JSON', { status: 400, body: '{"error": ' }],
      ['an empty body', { status: 400 }],
      ['JSON with no error', json(400, { message: 'bad' })]
    ] as [string, Reply][])(
      'is not testable for a 400 with %s, because invalid_request is not seen',
      async (_label, downgrade) => {
        serve({ control: PAGE, downgrade });
        expectNotTestable(
          (await run())['pkce-downgrade'],
          'no OAuth error code'
        );
      }
    );

    it.each([401, 403, 404, 429])(
      'is not testable for a bare %i, which is not the server answering the request',
      async (status) => {
        serve({ control: PAGE, downgrade: { status } });
        expectNotTestable((await run())['pkce-downgrade'], `HTTP ${status}`);
      }
    );

    it('is not testable on a server error', async () => {
      serve({ control: PAGE, downgrade: { status: 500 } });
      expectNotTestable((await run())['pkce-downgrade'], 'HTTP 500');
    });

    it('is not testable when the server cannot be reached, because the control fails', async () => {
      mockedRequest.mockReset();
      mockedRequest.mockRejectedValue(new Error('connect ECONNREFUSED'));
      expectNotTestable((await run())['pkce-downgrade'], 'ECONNREFUSED');
    });

    it('does not mistake a malformed Location header for a lost connection', async () => {
      serve({
        control: PAGE,
        downgrade: { status: 302, location: 'http://[' }
      });
      const check = (await run())['pkce-downgrade'];
      expectNotTestable(check, 'login');
      expect(check.errorMessage).not.toContain('no answer');
    });

    describe('when a code is issued to a request without a code_challenge', () => {
      const issued: Answer = {
        status: 302,
        location: `${REDIRECT_URI}?code=abc&state=s`
      };

      it.each([
        [
          'an HTTP 400 that carries an access_token',
          json(400, { error: 'invalid_grant', access_token: 't' })
        ],
        [
          'an HTTP 200 with only a refresh_token',
          json(200, { refresh_token: 'r' })
        ],
        [
          'an HTTP 401 that carries an id_token',
          json(401, { error: 'invalid_client', id_token: 'i' })
        ]
      ] as [string, Reply][])(
        'fails when the token response is %s: a token means the code was redeemed',
        async (_label, token) => {
          serve({ control: PAGE, downgrade: issued, token });
          const check = (await run())['pkce-downgrade'];
          expect(check.status).toBe('FAILURE');
          expect(check.details?.untestable).toBeUndefined();
          expect(check.errorMessage).toContain('redeemed');
        }
      );

      it('passes when the verifier is refused, and records that public-client enforcement was not checked', async () => {
        serve({
          control: PAGE,
          downgrade: issued,
          token: json(400, { error: 'invalid_grant' })
        });
        const check = (await run())['pkce-downgrade'];
        expect(check.status).toBe('SUCCESS');
        expect(check.description).toContain('not checked');
        expect(check.details?.notChecked).toContain(
          'public-client enforcement'
        );
        expect(check.details?.notChecked).toContain('OAuth 2.1 4.1.2.1');
      });

      it('does not add that note when an error redirect refused the request', async () => {
        serve({ control: PAGE, downgrade: errorRedirect('invalid_request') });
        const check = (await run())['pkce-downgrade'];
        expect(check.status).toBe('SUCCESS');
        expect(check.details?.notChecked).toBeUndefined();
      });

      it('fails when the code can be redeemed with a code_verifier', async () => {
        serve({
          control: PAGE,
          downgrade: issued,
          token: json(200, { access_token: 't' })
        });
        const check = (await run())['pkce-downgrade'];
        expect(check.status).toBe('FAILURE');
        expect(check.details?.untestable).toBeUndefined();
        expect(check.errorMessage).toContain('code_verifier');
        // The redemption went to the token endpoint, with the code and a verifier.
        const call = mockedRequest.mock.calls.find(
          (c) => String(c[0]) === TOKEN_ENDPOINT
        )!;
        const body = new URLSearchParams((call[1] as any).body);
        expect(body.get('code')).toBe('abc');
        expect(body.get('code_verifier')).toBeTruthy();
        expect(body.get('client_id')).toBe('client');
      });

      it.each([
        ['invalid_grant', json(400, { error: 'invalid_grant' })],
        ['invalid_request', json(400, { error: 'invalid_request' })]
      ])(
        'passes when the token request is refused with %s',
        async (_e, token) => {
          serve({ control: PAGE, downgrade: issued, token });
          expect((await run())['pkce-downgrade'].status).toBe('SUCCESS');
        }
      );

      it.each([
        ['invalid_client (a 401)', json(401, { error: 'invalid_client' })],
        ['a 429', { status: 429 }],
        ['a 400 with no error', { status: 400 }],
        [
          'unsupported_grant_type',
          json(400, { error: 'unsupported_grant_type' })
        ]
      ] as [string, Reply][])(
        'is not testable when the token request is refused with %s, which does not show the verifier was the reason',
        async (_e, token) => {
          serve({ control: PAGE, downgrade: issued, token });
          expectNotTestable((await run())['pkce-downgrade'], 'verifier');
        }
      );

      it('is not testable when no client authentication method is known', async () => {
        serve({ control: PAGE, downgrade: issued });
        expectNotTestable((await run(null))['pkce-downgrade'], 'not tried');
      });

      it('is not testable when the token endpoint has a server error', async () => {
        serve({ control: PAGE, downgrade: issued, token: { status: 500 } });
        expectNotTestable((await run())['pkce-downgrade'], 'HTTP 500');
      });
    });
  });

  describe('error-redirect-state', () => {
    it('passes when the error redirects carry the state', async () => {
      serve({
        control: PAGE,
        downgrade: errorRedirect('invalid_request'),
        unsupported: errorRedirect('unsupported_response_type')
      });
      expect((await run())['error-redirect-state'].status).toBe('SUCCESS');
    });

    it('fails when the state is missing, wrong or repeated', async () => {
      const bad: Answer[] = [
        errorRedirect('unsupported_response_type', false),
        () => ({
          status: 302,
          location: `${REDIRECT_URI}?error=unsupported_response_type&state=not-the-state`
        }),
        (state) => ({
          status: 302,
          location: `${REDIRECT_URI}?error=unsupported_response_type&state=${state}&state=${state}`
        })
      ];
      for (const unsupported of bad) {
        serve({ control: PAGE, unsupported });
        const check = (await run())['error-redirect-state'];
        expect(check.status).toBe('FAILURE');
        expect(check.details?.untestable).toBeUndefined();
        expect(check.errorMessage).toContain('state');
      }
    });

    it('is not testable when no probe produced an error redirect', async () => {
      serve({
        control: PAGE,
        downgrade: BAD_REQUEST,
        unsupported: BAD_REQUEST
      });
      expectNotTestable((await run())['error-redirect-state']);
    });
  });

  describe('redirect-uri-exact', () => {
    // The baseline: the same request with the registered redirect URI gets an
    // error redirect, so a refusal of a near-match is about the redirect URI.
    const baseline = errorRedirect('unsupported_response_type');

    it('passes when every near-match is refused with a 400 and the registered URI gets an error redirect', async () => {
      serve({ control: PAGE, unsupported: baseline, near: BAD_REQUEST });
      expect((await run())['redirect-uri-exact'].status).toBe('SUCCESS');
    });

    it('is not testable when the registered URI gets no error redirect, because a 400 could be for another reason', async () => {
      serve({ control: PAGE, unsupported: BAD_REQUEST, near: BAD_REQUEST });
      expectNotTestable((await run())['redirect-uri-exact'], 'another reason');
    });

    it('fails when the server redirects an error to a URI that only starts with the registered one', async () => {
      serve({
        control: PAGE,
        unsupported: baseline,
        near: {
          status: 302,
          location: `${REDIRECT_URI}/extra?error=unsupported_response_type&state=s`
        }
      });
      const check = (await run())['redirect-uri-exact'];
      expect(check.status).toBe('FAILURE');
      expect(check.details?.untestable).toBeUndefined();
      expect(check.errorMessage).toContain(`${REDIRECT_URI}/extra`);
    });

    it('fails when the near-match is given a code', async () => {
      serve({
        control: PAGE,
        unsupported: baseline,
        near: { status: 302, location: `${REDIRECT_URI}x?code=abc&state=s` }
      });
      const check = (await run())['redirect-uri-exact'];
      expect(check.status).toBe('FAILURE');
      expect(check.errorMessage).toContain(`${REDIRECT_URI}x`);
    });

    it('fails even if the registered URI gets no error redirect, when a near-match is redirected to', async () => {
      serve({
        control: PAGE,
        unsupported: BAD_REQUEST,
        near: { status: 302, location: `${REDIRECT_URI}x?error=invalid_scope` }
      });
      expect((await run())['redirect-uri-exact'].status).toBe('FAILURE');
    });

    it('is not testable when a near-match gets a 200 page, which says nothing about matching', async () => {
      serve({ control: PAGE, unsupported: baseline, near: PAGE });
      const check = (await run())['redirect-uri-exact'];
      expectNotTestable(check);
      expect(check.errorMessage).not.toContain('redirected to a redirect URI');
    });

    it.each([401, 403, 404, 429])(
      'is not testable when the near-matches get a bare %i',
      async (status) => {
        serve({ control: PAGE, unsupported: baseline, near: { status } });
        expectNotTestable((await run())['redirect-uri-exact']);
      }
    );

    it('is not testable when the server asks for a login', async () => {
      serve({ control: LOGIN, unsupported: LOGIN, near: LOGIN });
      expectNotTestable((await run())['redirect-uri-exact'], 'login');
    });

    it('is not testable on a server error', async () => {
      serve({ control: PAGE, unsupported: baseline, near: { status: 500 } });
      expectNotTestable((await run())['redirect-uri-exact'], 'HTTP 500');
    });
  });

  it("keeps the authorization endpoint's own query parameters (RFC 6749 3.1)", async () => {
    const metadata = {
      authorization_endpoint: `${AUTHORIZATION_ENDPOINT}?tenant=abc`,
      token_endpoint: TOKEN_ENDPOINT
    };
    serve({ control: PAGE });
    await runAuthorizationEndpointProbes(
      metadata,
      OPTIONS,
      REDIRECT_URI,
      'none'
    );
    expect(mockedRequest.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockedRequest.mock.calls) {
      const url = new URL(String(call[0]));
      expect(url.origin + url.pathname).toBe(AUTHORIZATION_ENDPOINT);
      expect(url.searchParams.get('tenant')).toBe('abc');
      expect(url.searchParams.get('client_id')).toBe('client');
      expect(url.searchParams.get('response_type')).toBeTruthy();
    }
  });

  it('keeps the endpoint query in the URL the scenario asks the tester to open', async () => {
    const scenario = new AuthorizationCodeGrantScenario();
    serve({ control: PAGE });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockedStartCallbackServer.mockReturnValue({
      waitForCallback: vi.fn().mockRejectedValue(new Error('stop here')),
      close: vi.fn()
    } as any);
    try {
      await scenario.run(OPTIONS, {
        'authorization-server-metadata-endpoint': {
          body: {
            issuer: 'https://example.com',
            authorization_endpoint: `${AUTHORIZATION_ENDPOINT}?tenant=abc`,
            token_endpoint: TOKEN_ENDPOINT
          }
        }
      });
      const printed = log.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.startsWith(AUTHORIZATION_ENDPOINT))!;
      const url = new URL(printed);
      expect(url.searchParams.get('tenant')).toBe('abc');
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('code_challenge')).toBeTruthy();
    } finally {
      log.mockRestore();
    }
  });

  it('adds the three checks to the authorization-code-grant scenario, before the login', async () => {
    const scenario = new AuthorizationCodeGrantScenario();
    serve({
      control: PAGE,
      token: {
        status: 200,
        body: JSON.stringify({ access_token: 't', token_type: 'Bearer' }),
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store'
        }
      }
    });
    mockedStartCallbackServer.mockReturnValue({
      waitForCallback: vi
        .fn()
        .mockImplementation(
          async () =>
            `${REDIRECT_URI}?code=abc&state=${(scenario as any).state}`
        ),
      close: vi.fn()
    } as any);

    const checks = await scenario.run(OPTIONS, {
      'authorization-server-metadata-endpoint': {
        body: {
          issuer: 'https://example.com',
          authorization_endpoint: AUTHORIZATION_ENDPOINT,
          token_endpoint: TOKEN_ENDPOINT
        }
      }
    });

    expect(checks.map((c) => c.id)).toEqual([
      'pkce-downgrade',
      'error-redirect-state',
      'redirect-uri-exact',
      'authorization-code-grant'
    ]);
    expect(checks[3].status).toBe('SUCCESS');
  });
});
