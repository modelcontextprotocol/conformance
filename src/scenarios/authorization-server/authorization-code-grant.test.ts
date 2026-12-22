import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AuthorizationCodeGrantScenario } from './authorization-code-grant.js';
import { request } from 'undici';
import { startCallbackServer } from '../authorization-server/auth/helpers/createCallbackServer';
import type { ConformanceCheck } from '../../types';

vi.mock('undici', () => ({
  request: vi.fn()
}));

vi.mock('../authorization-server/auth/helpers/createCallbackServer', () => ({
  startCallbackServer: vi.fn()
}));

const mockedRequest = vi.mocked(request);
const mockedStartCallbackServer = vi.mocked(startCallbackServer);

const SERVER_URL = 'https://example.com';
const AUTHORIZATION_ENDPOINT = `${SERVER_URL}/auth`;
const TOKEN_ENDPOINT = `${SERVER_URL}/token`;

const RESOURCE = 'https://mcp.example.com/mcp';

const OPTIONS = {
  url: SERVER_URL,
  clientId: 'client',
  clientSecret: 'secret',
  port: 3000
};

const METADATA = {
  issuer: SERVER_URL,
  authorization_endpoint: AUTHORIZATION_ENDPOINT,
  token_endpoint: TOKEN_ENDPOINT,
  token_endpoint_auth_methods_supported: ['client_secret_post']
};

const METADATA_PRIVATE_KEY_JWT = {
  issuer: SERVER_URL,
  authorization_endpoint: AUTHORIZATION_ENDPOINT,
  token_endpoint: TOKEN_ENDPOINT,
  token_endpoint_auth_methods_supported: ['private_key_jwt']
};

const DETAILS = {
  'authorization-server-metadata-endpoint': {
    body: METADATA
  }
};

const DETAILS_PRIVATE_KEY_JWT = {
  'authorization-server-metadata-endpoint': {
    body: METADATA_PRIVATE_KEY_JWT
  }
};

function mockCallbackServer(
  scenario: AuthorizationCodeGrantScenario,
  buildUrl: (state: string) => string
) {
  mockedStartCallbackServer.mockReturnValue({
    waitForCallback: vi.fn().mockImplementation(async () => {
      return buildUrl((scenario as any).state);
    }),
    close: vi.fn()
  } as any);
}

function mockTokenResponse(body: Record<string, unknown>) {
  mockedRequest.mockResolvedValue({
    statusCode: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store'
    },
    body: {
      json: async () => body
    }
  } as any);
}

const statusOf = (checks: ConformanceCheck[], id: string) =>
  checks.find((c) => c.id === id)?.status;

describe('AuthorizationCodeGrantScenario', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns SUCCESS for valid authorization response and token response', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) =>
        `http://127.0.0.1:3000/callback?code=abc&state=${state}&iss=${SERVER_URL}`
    );

    mockTokenResponse({
      access_token: 'eyJhbGciOiJIUzI1NiJ9.payload.sig0123',
      refresh_token: 'short',
      token_type: 'Bearer'
    });

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(3);
    expect(statusOf(checks, 'refresh-token-rotation')).toBe('SKIPPED');
    expect(statusOf(checks, 'refresh-token-reuse-rejected')).toBe('SKIPPED');

    const check = checks[0];

    expect(check.status).toBe('SUCCESS');
    expect(check.errorMessage).toBeUndefined();

    expect(check.details).toBeDefined();

    expect((check.details as any).authorizationRequest).toContain(
      AUTHORIZATION_ENDPOINT
    );

    expect((check.details as any).authorizationResponseUrl).toContain(
      'code=abc'
    );

    expect((check.details as any).body.access_token).toBe('eyJh…0123 (len=36)');
    expect((check.details as any).body.refresh_token).toBe('[redacted, len=5]');
    expect((check.details as any).body.token_type).toBe('Bearer');
  });

  it('returns FAILURE when state parameter is invalid and does not request a token', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      () => 'http://127.0.0.1:3000/callback?code=abc&state=invalid'
    );

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Invalid state parameter');
    // CSRF enforcement: the token endpoint must never be called when state
    // doesn't bind to the request we sent.
    expect(mockedRequest).not.toHaveBeenCalled();
  });

  it('returns FAILURE when the authorization response carries an error parameter', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      () =>
        'http://127.0.0.1:3000/callback?error=access_denied&error_description=nope'
    );

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Authorization error: access_denied');
    expect(mockedRequest).not.toHaveBeenCalled();
  });

  it('returns FAILURE when code parameter is missing', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?state=${state}`
    );

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Invalid code parameter');
  });

  it('returns FAILURE when iss parameter is invalid', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) =>
        `http://127.0.0.1:3000/callback?code=abc&state=${state}&iss=https://evil.example.com`
    );

    mockTokenResponse({
      access_token: 'access-token',
      token_type: 'Bearer'
    });

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Invalid iss parameter');
  });

  it('returns FAILURE when token response does not include access_token', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );

    mockTokenResponse({
      token_type: 'Bearer'
    });

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Missing access_token');
  });

  it('returns FAILURE when token response does not include token_type', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );

    mockTokenResponse({
      access_token: 'access-token'
    });

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Missing token_type');
  });

  it('returns FAILURE when token response Content-Type is invalid', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );

    mockedRequest.mockResolvedValue({
      statusCode: 200,
      headers: {
        'content-type': 'text/plain',
        'cache-control': 'no-store'
      },
      body: {
        json: async () => ({
          access_token: 'access-token',
          token_type: 'Bearer'
        })
      }
    } as any);

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Invalid Content-Type');
  });

  it('returns FAILURE when token response Cache-Control is invalid', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );

    mockedRequest.mockResolvedValue({
      statusCode: 200,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'public'
      },
      body: {
        json: async () => ({
          access_token: 'access-token',
          token_type: 'Bearer'
        })
      }
    } as any);

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Invalid Cache-Control');
  });

  it('sends the resource parameter in both requests when it is set', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );

    mockTokenResponse({
      access_token: 'access-token',
      token_type: 'Bearer'
    });

    const checks = await scenario.run(
      { ...OPTIONS, resource: RESOURCE },
      DETAILS
    );

    expect(checks[0].status).toBe('SUCCESS');

    const authorizationRequest = new URL(
      (checks[0].details as any).authorizationRequest
    );
    expect(authorizationRequest.searchParams.get('resource')).toBe(RESOURCE);

    const tokenBody = new URLSearchParams(
      mockedRequest.mock.calls[0][1]?.body as string
    );
    expect(tokenBody.get('resource')).toBe(RESOURCE);
  });

  it('omits the resource parameter when it is not set', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );

    mockTokenResponse({
      access_token: 'access-token',
      token_type: 'Bearer'
    });

    const checks = await scenario.run(OPTIONS, DETAILS);

    expect(checks[0].status).toBe('SUCCESS');

    const authorizationRequest = new URL(
      (checks[0].details as any).authorizationRequest
    );
    expect(authorizationRequest.searchParams.has('resource')).toBe(false);

    const tokenBody = new URLSearchParams(
      mockedRequest.mock.calls[0][1]?.body as string
    );
    expect(tokenBody.has('resource')).toBe(false);
  });

  it('catches an authorization server that rejects the resource parameter', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );

    // An AS that 400s when `resource` is present. Before the runner sent the
    // parameter this path could not be reached, so the fault was invisible.
    mockedRequest.mockImplementation(async (_url, opts: any) => {
      const rejected = new URLSearchParams(opts.body).has('resource');
      return {
        statusCode: rejected ? 400 : 200,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store'
        },
        body: {
          json: async () =>
            rejected
              ? { error: 'invalid_target' }
              : { access_token: 'access-token', token_type: 'Bearer' }
        }
      } as any;
    });

    const withResource = await scenario.run(
      { ...OPTIONS, resource: RESOURCE },
      DETAILS
    );
    expect(withResource[0].status).toBe('FAILURE');
    expect(withResource[0].errorMessage).toContain('400');

    const withoutResource = await scenario.run(OPTIONS, DETAILS);
    expect(withoutResource[0].status).toBe('SUCCESS');
  });

  it('returns SKIPPED when client_secret_post and client_secret_basic are missing', async () => {
    const scenario = new AuthorizationCodeGrantScenario();

    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );

    const checks = await scenario.run(OPTIONS, DETAILS_PRIVATE_KEY_JWT);

    expect(checks).toHaveLength(1);

    const check = checks[0];

    expect(check.status).toBe('SKIPPED');
  });
});

describe('AuthorizationCodeGrantScenario — refresh token rotation', () => {
  // A public client: no client secret, and the AS allows the "none" method.
  const PUBLIC_OPTIONS = { url: SERVER_URL, clientId: 'client', port: 3000 };
  const PUBLIC_DETAILS = {
    'authorization-server-metadata-endpoint': {
      body: { ...METADATA, token_endpoint_auth_methods_supported: ['none'] }
    }
  };

  const tokenEndpointResponse = (
    statusCode: number,
    body: Record<string, unknown>
  ) =>
    ({
      statusCode,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store'
      },
      body: { json: async () => body }
    }) as any;

  // Queue the token endpoint responses in the order the scenario asks for
  // them: code exchange, refresh, refresh with the previous token.
  async function runWith(
    ...responses: ReturnType<typeof tokenEndpointResponse>[]
  ): Promise<ConformanceCheck[]> {
    const scenario = new AuthorizationCodeGrantScenario();
    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );
    for (const response of responses) {
      mockedRequest.mockResolvedValueOnce(response);
    }
    return scenario.run(PUBLIC_OPTIONS, PUBLIC_DETAILS);
  }

  const CODE_EXCHANGE = tokenEndpointResponse(200, {
    access_token: 'access-token-1',
    refresh_token: 'refresh-token-1',
    token_type: 'Bearer'
  });
  const ROTATED = tokenEndpointResponse(200, {
    access_token: 'access-token-2',
    refresh_token: 'refresh-token-2',
    token_type: 'Bearer'
  });
  const REFUSED = tokenEndpointResponse(400, { error: 'invalid_grant' });

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns SUCCESS for both checks when the AS rotates and refuses the previous token', async () => {
    const checks = await runWith(CODE_EXCHANGE, ROTATED, REFUSED);

    expect(statusOf(checks, 'authorization-code-grant')).toBe('SUCCESS');
    expect(statusOf(checks, 'refresh-token-rotation')).toBe('SUCCESS');
    expect(statusOf(checks, 'refresh-token-reuse-rejected')).toBe('SUCCESS');

    // Request 2 redeems the issued refresh token as a public client;
    // request 3 presents that same, now previous, token again.
    const refresh = new URLSearchParams(
      mockedRequest.mock.calls[1][1]?.body as string
    );
    expect(refresh.get('grant_type')).toBe('refresh_token');
    expect(refresh.get('refresh_token')).toBe('refresh-token-1');
    expect(refresh.get('client_id')).toBe('client');
    expect(refresh.has('client_secret')).toBe(false);

    const reuse = new URLSearchParams(
      mockedRequest.mock.calls[2][1]?.body as string
    );
    expect(reuse.get('refresh_token')).toBe('refresh-token-1');
  });

  it('does not leak refresh tokens into check details', async () => {
    const checks = await runWith(CODE_EXCHANGE, ROTATED, REFUSED);

    expect(JSON.stringify(checks)).not.toContain('refresh-token-1');
    expect(JSON.stringify(checks)).not.toContain('refresh-token-2');
  });

  it('returns FAILURE for rotation when the refresh response repeats the same refresh token', async () => {
    const checks = await runWith(
      CODE_EXCHANGE,
      tokenEndpointResponse(200, {
        access_token: 'access-token-2',
        refresh_token: 'refresh-token-1',
        token_type: 'Bearer'
      })
    );

    const rotation = checks.find((c) => c.id === 'refresh-token-rotation');
    expect(rotation?.status).toBe('FAILURE');
    expect(rotation?.errorMessage).toContain('same refresh token');

    const reuse = checks.find((c) => c.id === 'refresh-token-reuse-rejected');
    expect(reuse?.status).toBe('FAILURE');
    expect(reuse?.details).toMatchObject({ untestable: true });
    expect(mockedRequest).toHaveBeenCalledTimes(2);
  });

  it('returns FAILURE for rotation when the refresh response carries no refresh token', async () => {
    const checks = await runWith(
      CODE_EXCHANGE,
      tokenEndpointResponse(200, {
        access_token: 'access-token-2',
        token_type: 'Bearer'
      })
    );

    const rotation = checks.find((c) => c.id === 'refresh-token-rotation');
    expect(rotation?.status).toBe('FAILURE');
    expect(rotation?.errorMessage).toContain('does not include');
  });

  it('returns FAILURE for rotation when the refresh request is refused', async () => {
    const checks = await runWith(CODE_EXCHANGE, REFUSED);

    const rotation = checks.find((c) => c.id === 'refresh-token-rotation');
    expect(rotation?.status).toBe('FAILURE');
    expect(rotation?.errorMessage).toContain('status 400');
    expect(rotation?.errorMessage).toContain('invalid_grant');
  });

  it('keeps the grant check SUCCESS when the refresh request itself fails', async () => {
    const scenario = new AuthorizationCodeGrantScenario();
    mockCallbackServer(
      scenario,
      (state) => `http://127.0.0.1:3000/callback?code=abc&state=${state}`
    );
    mockedRequest.mockResolvedValueOnce(CODE_EXCHANGE);
    mockedRequest.mockRejectedValueOnce(new Error('socket hang up'));

    const checks = await scenario.run(PUBLIC_OPTIONS, PUBLIC_DETAILS);

    expect(statusOf(checks, 'authorization-code-grant')).toBe('SUCCESS');
    const rotation = checks.find((c) => c.id === 'refresh-token-rotation');
    expect(rotation?.status).toBe('FAILURE');
    expect(rotation?.errorMessage).toContain('socket hang up');
  });

  it('returns FAILURE for reuse when the previous refresh token is still accepted', async () => {
    const checks = await runWith(
      CODE_EXCHANGE,
      ROTATED,
      tokenEndpointResponse(200, {
        access_token: 'access-token-3',
        refresh_token: 'refresh-token-3',
        token_type: 'Bearer'
      })
    );

    expect(statusOf(checks, 'refresh-token-rotation')).toBe('SUCCESS');

    const reuse = checks.find((c) => c.id === 'refresh-token-reuse-rejected');
    expect(reuse?.status).toBe('FAILURE');
    expect(reuse?.errorMessage).toContain('status 200');
  });

  it('returns SKIPPED for both checks when the AS issues no refresh token', async () => {
    const checks = await runWith(
      tokenEndpointResponse(200, {
        access_token: 'access-token-1',
        token_type: 'Bearer'
      })
    );

    expect(statusOf(checks, 'authorization-code-grant')).toBe('SUCCESS');
    expect(statusOf(checks, 'refresh-token-rotation')).toBe('SKIPPED');
    expect(statusOf(checks, 'refresh-token-reuse-rejected')).toBe('SKIPPED');
    expect(mockedRequest).toHaveBeenCalledTimes(1);
  });
});
