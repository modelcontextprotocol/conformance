import { describe, it, expect, vi } from 'vitest';
import { AuthorizationServerMetadataEndpointScenario } from './authorization-server-metadata.js';
import { request } from 'undici';

vi.mock('undici', () => ({
  request: vi.fn()
}));

const mockedRequest = vi.mocked(request);

const SERVER_URL = 'https://example.com';
const AUTHORIZATION_ENDPOINT = `${SERVER_URL}/auth`;
const TOKEN_ENDPOINT = `${SERVER_URL}/token`;
const OPTIONS = {
  url: SERVER_URL,
  clientId: 'client',
  clientSecret: 'secret',
  port: 3000
};
const details: Record<string, unknown> = {};

const validMetadata = {
  issuer: SERVER_URL,
  authorization_endpoint: AUTHORIZATION_ENDPOINT,
  token_endpoint: TOKEN_ENDPOINT,
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['plain', 'S256']
};

function mockMetadataResponse(body: Record<string, unknown>) {
  mockedRequest.mockResolvedValue({
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: { json: async () => body }
  } as any);
}

describe('AuthorizationServerMetadataEndpointScenario', () => {
  it('returns SUCCESS for valid authorization server metadata', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse(validMetadata);

    const checks = await scenario.run(OPTIONS, details);

    expect(checks).toHaveLength(3);

    const check = checks[0];
    expect(check.status).toBe('SUCCESS');
    expect(check.errorMessage).toBeUndefined();
    expect(check.details).toBeDefined();
    expect(check.details!.contentType).toContain('application/json');
    expect((check.details!.body as any).issuer).toBe(SERVER_URL);
    expect((check.details!.body as any).authorization_endpoint).toBe(
      AUTHORIZATION_ENDPOINT
    );
    expect((check.details!.body as any).token_endpoint).toBe(TOKEN_ENDPOINT);
    expect((check.details!.body as any).response_types_supported).toEqual([
      'code'
    ]);
    expect(
      (check.details!.body as any).code_challenge_methods_supported
    ).toEqual(['plain', 'S256']);
  });

  it('returns FAILURE when code_challenge_methods_supported is missing', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      issuer: validMetadata.issuer,
      authorization_endpoint: validMetadata.authorization_endpoint,
      token_endpoint: validMetadata.token_endpoint,
      response_types_supported: validMetadata.response_types_supported
    });

    const checks = await scenario.run(OPTIONS, details);

    expect(checks).toHaveLength(3);

    const check = checks[0];
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('code_challenge_methods_supported');
  });

  it('returns FAILURE when code_challenge_methods_supported does not include S256', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      code_challenge_methods_supported: ['plain']
    });

    const checks = await scenario.run(OPTIONS, details);

    expect(checks).toHaveLength(3);

    const check = checks[0];
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('code_challenge_methods_supported');
  });

  it('returns SUCCESS for CIMD check when server metadata includes client_id_metadata_document_supported=true', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      client_id_metadata_document_supported: true
    });

    const checks = await scenario.run(OPTIONS, details);

    expect(checks).toHaveLength(3);

    const metadataCheck = checks[0];
    expect(metadataCheck.status).toBe('SUCCESS');

    const cimdCheck = checks[1];
    expect(cimdCheck.id).toBe('authorization-server-metadata-cimd');
    expect(cimdCheck.status).toBe('SUCCESS');
    expect(cimdCheck.errorMessage).toBeUndefined();
    expect(cimdCheck.details).toEqual({
      client_id_metadata_document_supported: true
    });
  });

  it('returns WARNING for CIMD check when server metadata lacks client_id_metadata_document_supported', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse(validMetadata);

    const checks = await scenario.run(OPTIONS, details);

    expect(checks).toHaveLength(3);

    const metadataCheck = checks[0];
    expect(metadataCheck.status).toBe('SUCCESS');

    const cimdCheck = checks[1];
    expect(cimdCheck.id).toBe('authorization-server-metadata-cimd');
    expect(cimdCheck.status).toBe('WARNING');
    expect(cimdCheck.source).toEqual({ introducedIn: '2025-11-25' });
    expect(cimdCheck.errorMessage).toContain(
      'client_id_metadata_document_supported'
    );
  });

  it('returns WARNING for CIMD check when client_id_metadata_document_supported is false', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      client_id_metadata_document_supported: false
    });

    const checks = await scenario.run(OPTIONS, details);

    expect(checks).toHaveLength(3);

    const metadataCheck = checks[0];
    expect(metadataCheck.status).toBe('SUCCESS');

    const cimdCheck = checks[1];
    expect(cimdCheck.id).toBe('authorization-server-metadata-cimd');
    expect(cimdCheck.status).toBe('WARNING');
    expect(cimdCheck.source).toEqual({ introducedIn: '2025-11-25' });
    expect(cimdCheck.errorMessage).toContain(
      'client_id_metadata_document_supported'
    );
    expect(cimdCheck.errorMessage).toContain('false');
  });
});

describe('AuthorizationServerMetadataEndpointScenario endpoints-https check (#626)', () => {
  function httpsCheck(
    checks: Awaited<
      ReturnType<AuthorizationServerMetadataEndpointScenario['run']>
    >
  ) {
    const check = checks.find(
      (c) => c.id === 'authorization-server-endpoints-https'
    );
    expect(check).toBeDefined();
    return check!;
  }

  it('returns SUCCESS when issuer and every listed endpoint use https', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      registration_endpoint: `${SERVER_URL}/register`,
      jwks_uri: `${SERVER_URL}/jwks`,
      revocation_endpoint: `${SERVER_URL}/revoke`,
      introspection_endpoint: `${SERVER_URL}/introspect`,
      pushed_authorization_request_endpoint: `${SERVER_URL}/par`,
      userinfo_endpoint: `${SERVER_URL}/userinfo`
    });

    const check = httpsCheck(await scenario.run(OPTIONS, details));

    expect(check.status).toBe('SUCCESS');
    expect(check.errorMessage).toBeUndefined();
    expect(check.source).toEqual({ introducedIn: '2025-06-18' });
  });

  it('returns FAILURE when a required endpoint uses http', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      token_endpoint: 'http://example.com/token'
    });

    const check = httpsCheck(await scenario.run(OPTIONS, details));

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('token_endpoint');
    expect(check.errorMessage).toContain('http://example.com/token');
  });

  it('returns FAILURE for http on a loopback host and names the baseline escape hatch', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      issuer: 'http://localhost:8080',
      authorization_endpoint: 'http://localhost:8080/auth',
      token_endpoint: 'http://127.0.0.1:8080/token',
      jwks_uri: 'http://[::1]:8080/jwks'
    });

    const check = httpsCheck(await scenario.run(OPTIONS, details));

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('loopback');
    expect(check.errorMessage).toContain('baseline');
    expect(check.errorMessage).toContain('issuer');
    expect(check.errorMessage).toContain('jwks_uri');
  });

  it('returns FAILURE when an optional listed endpoint uses http', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      userinfo_endpoint: 'http://example.com/userinfo'
    });

    const check = httpsCheck(await scenario.run(OPTIONS, details));

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('userinfo_endpoint');
  });

  it('returns FAILURE for a relative or non-string listed endpoint', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      registration_endpoint: '/register',
      revocation_endpoint: 42
    });

    const check = httpsCheck(await scenario.run(OPTIONS, details));

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('registration_endpoint');
    expect(check.errorMessage).toContain('revocation_endpoint');
  });

  it('lists every violating field in one failure', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockMetadataResponse({
      ...validMetadata,
      authorization_endpoint: 'http://example.com/auth',
      introspection_endpoint: 'ftp://example.com/introspect',
      pushed_authorization_request_endpoint: 'not a url'
    });

    const check = httpsCheck(await scenario.run(OPTIONS, details));

    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('authorization_endpoint');
    expect(check.errorMessage).toContain('introspection_endpoint');
    expect(check.errorMessage).toContain(
      'pushed_authorization_request_endpoint'
    );
  });
});

describe('AuthorizationServerOptionsSchema', () => {
  // Dynamic import to avoid circular dependency issues at module level
  async function getSchema() {
    const { AuthorizationServerOptionsSchema } =
      await import('../../schemas.js');
    return AuthorizationServerOptionsSchema;
  }

  it('accepts a valid scenario name', async () => {
    const schema = await getSchema();
    const result = schema.safeParse({
      url: 'https://example.com',
      scenario: 'authorization-server-metadata-endpoint'
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scenario).toBe(
        'authorization-server-metadata-endpoint'
      );
    }
  });

  it('rejects an unknown scenario name', async () => {
    const schema = await getSchema();
    const result = schema.safeParse({
      url: 'https://example.com',
      scenario: 'nonexistent-scenario'
    });
    expect(result.success).toBe(false);
  });

  it('accepts without scenario (optional)', async () => {
    const schema = await getSchema();
    const result = schema.safeParse({
      url: 'https://example.com'
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scenario).toBeUndefined();
    }
  });

  it('accepts an absolute resource URI', async () => {
    const schema = await getSchema();
    const result = schema.safeParse({
      url: 'https://example.com',
      resource: 'https://mcp.example.com/mcp'
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.resource).toBe('https://mcp.example.com/mcp');
    }
  });

  it('rejects a resource URI with a fragment', async () => {
    const schema = await getSchema();
    const result = schema.safeParse({
      url: 'https://example.com',
      resource: 'https://mcp.example.com/mcp#section'
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].message).toContain('fragment');
    }
  });

  it('rejects a resource that is not an absolute URI', async () => {
    const schema = await getSchema();
    const result = schema.safeParse({
      url: 'https://example.com',
      resource: '/mcp'
    });
    expect(result.success).toBe(false);
  });
});

describe('printAuthorizationServerResults', () => {
  async function getPrintFn() {
    const { printAuthorizationServerResults } =
      await import('../../runner/authorization-server.js');
    return printAuthorizationServerResults;
  }

  const successCheck = {
    id: 'test-check',
    name: 'TestCheck',
    description: 'A test check',
    status: 'SUCCESS' as const,
    timestamp: new Date().toISOString()
  };

  const failureCheck = {
    id: 'test-check-fail',
    name: 'TestCheckFail',
    description: 'A failing check',
    status: 'FAILURE' as const,
    timestamp: new Date().toISOString(),
    errorMessage: 'Something went wrong'
  };

  it('prints pretty-printed output when verbose is false', async () => {
    const printFn = await getPrintFn();
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = printFn([successCheck], 'Test scenario description', false);

    expect(result).toEqual({
      passed: 1,
      failed: 0,
      denominator: 1,
      warnings: 0
    });

    // Should print "Checks:" header (pretty format), not raw JSON
    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('Checks:');
    expect(allOutput).not.toContain('"id"');

    consoleSpy.mockRestore();
  });

  it('prints JSON output when verbose is true', async () => {
    const printFn = await getPrintFn();
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = printFn([successCheck], 'Test scenario description', true);

    expect(result).toEqual({
      passed: 1,
      failed: 0,
      denominator: 1,
      warnings: 0
    });

    // Should print raw JSON, not "Checks:" header
    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('"id"');
    expect(allOutput).toContain('"test-check"');
    expect(allOutput).not.toMatch(/^Checks:/m);

    consoleSpy.mockRestore();
  });

  it('reports failed checks with error messages', async () => {
    const printFn = await getPrintFn();
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = printFn(
      [successCheck, failureCheck],
      'Test scenario description',
      false
    );

    expect(result).toEqual({
      passed: 1,
      failed: 1,
      denominator: 2,
      warnings: 0
    });

    const allOutput = consoleSpy.mock.calls.map((c) => c[0]).join('\n');
    expect(allOutput).toContain('Failed Checks');
    expect(allOutput).toContain('Something went wrong');

    consoleSpy.mockRestore();
  });
});
