import { describe, it, expect, vi } from 'vitest';
import { AuthorizationServerMetadataEndpointScenario } from './authorization-server-metadata.js';
import { request } from 'undici';
import { runAuthorizationServerConformanceTest } from '../../runner/authorization-server.js';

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

describe('AuthorizationServerMetadataEndpointScenario openid-configuration-pkce check', () => {
  const RFC8414_URL = `${SERVER_URL}/.well-known/oauth-authorization-server`;
  const OIDC_URL = `${SERVER_URL}/.well-known/openid-configuration`;

  function jsonResponse(statusCode: number, body?: Record<string, unknown>) {
    return {
      statusCode,
      headers: { 'content-type': 'application/json' },
      body: { json: async () => body }
    } as any;
  }

  function mockPerUrl(responses: Record<string, any>) {
    mockedRequest.mockImplementation(async (url: any) => {
      const response = responses[String(url)];
      if (!response) {
        throw new Error(`Unexpected URL requested: ${url}`);
      }
      return response;
    });
  }

  function pkceCheck(checks: any[]) {
    const check = checks.find((c) => c.id === 'openid-configuration-pkce');
    expect(check).toBeDefined();
    return check!;
  }

  it('returns FAILURE when the discovery document omits code_challenge_methods_supported', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    const oidcWithoutPkce: Record<string, unknown> = { ...validMetadata };
    delete oidcWithoutPkce.code_challenge_methods_supported;
    mockPerUrl({
      [RFC8414_URL]: jsonResponse(200, validMetadata),
      [OIDC_URL]: jsonResponse(200, oidcWithoutPkce)
    });

    const checks = await scenario.run(OPTIONS, details);

    // The RFC 8414 document alone passes the pre-existing checks...
    expect(checks[0].status).toBe('SUCCESS');
    // ...but the discovery document must carry the field too (issue #612).
    const check = pkceCheck(checks);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('code_challenge_methods_supported');
    expect(check.errorMessage).toContain(OIDC_URL);
    expect(check.source).toEqual({ introducedIn: '2025-11-25' });
  });

  it('returns SUCCESS when the discovery document includes code_challenge_methods_supported', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockPerUrl({
      [RFC8414_URL]: jsonResponse(200, validMetadata),
      [OIDC_URL]: jsonResponse(200, {
        ...validMetadata,
        code_challenge_methods_supported: ['S256']
      })
    });

    const checks = await scenario.run(OPTIONS, details);

    const check = pkceCheck(checks);
    expect(check.status).toBe('SUCCESS');
    expect(check.errorMessage).toBeUndefined();
  });

  it('returns SKIPPED when no discovery document is served', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockPerUrl({
      [RFC8414_URL]: jsonResponse(200, validMetadata),
      [OIDC_URL]: jsonResponse(404)
    });

    const checks = await scenario.run(OPTIONS, details);

    const check = pkceCheck(checks);
    expect(check.status).toBe('SKIPPED');
    expect(check.errorMessage).toContain('optional');
  });

  it('returns FAILURE when a served discovery document has the wrong issuer', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    const wrongIssuer: Record<string, unknown> = {
      ...validMetadata,
      issuer: 'https://other.example.com'
    };
    delete wrongIssuer.code_challenge_methods_supported;
    mockPerUrl({
      [RFC8414_URL]: jsonResponse(200, validMetadata),
      [OIDC_URL]: jsonResponse(200, wrongIssuer)
    });

    const checks = await scenario.run(OPTIONS, details);

    const check = pkceCheck(checks);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('https://other.example.com');
    expect(check.errorMessage).toContain('code_challenge_methods_supported');
  });

  it('returns FAILURE when code_challenge_methods_supported is null', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockPerUrl({
      [RFC8414_URL]: jsonResponse(200, validMetadata),
      [OIDC_URL]: jsonResponse(200, {
        ...validMetadata,
        code_challenge_methods_supported: null
      })
    });

    const checks = await scenario.run(OPTIONS, details);

    const check = pkceCheck(checks);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('expected an array');
  });

  it('records why each URL did not count when SKIPPED', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    const pathedUrl = `${SERVER_URL}/auth`;
    const notJson = {
      statusCode: 200,
      headers: { 'content-type': 'text/html' },
      body: {
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        }
      }
    } as any;
    mockPerUrl({
      [`${SERVER_URL}/.well-known/oauth-authorization-server/auth`]:
        jsonResponse(200, { ...validMetadata, issuer: pathedUrl }),
      [`${SERVER_URL}/.well-known/openid-configuration/auth`]: notJson,
      [`${pathedUrl}/.well-known/openid-configuration`]: jsonResponse(404)
    });

    const checks = await scenario.run({ ...OPTIONS, url: pathedUrl }, details);

    const check = pkceCheck(checks);
    expect(check.status).toBe('SKIPPED');
    expect(check.details!.checkedUrls).toEqual([
      {
        url: `${SERVER_URL}/.well-known/openid-configuration/auth`,
        result: 'status 200, body is not a JSON object'
      },
      {
        url: `${pathedUrl}/.well-known/openid-configuration`,
        result: 'status 404'
      }
    ]);
  });

  it('returns FAILURE when a served JSON object has no issuer', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockPerUrl({
      [RFC8414_URL]: jsonResponse(200, validMetadata),
      [OIDC_URL]: jsonResponse(200, { hello: 'world' })
    });

    const checks = await scenario.run(OPTIONS, details);

    const check = pkceCheck(checks);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain(
      `OpenID Connect Discovery document at ${OIDC_URL} does not include "issuer"`
    );
    expect(check.errorMessage).toContain('code_challenge_methods_supported');
    expect(check.details!.checkedUrls).toEqual([
      { url: OIDC_URL, result: 'status 200, discovery document' }
    ]);
  });

  it('records the status code of each URL when SKIPPED', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    mockPerUrl({
      [RFC8414_URL]: jsonResponse(200, validMetadata),
      [OIDC_URL]: jsonResponse(404)
    });

    const checks = await scenario.run(OPTIONS, details);

    const check = pkceCheck(checks);
    expect(check.status).toBe('SKIPPED');
    expect(check.details!.checkedUrls).toEqual([
      { url: OIDC_URL, result: 'status 404' }
    ]);
  });

  it('is emitted even when the metadata check fails before reading a body', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    const oidcWithoutPkce: Record<string, unknown> = { ...validMetadata };
    delete oidcWithoutPkce.code_challenge_methods_supported;
    mockPerUrl({
      [RFC8414_URL]: {
        ...jsonResponse(200, validMetadata),
        headers: { 'content-type': 'text/plain' }
      },
      [OIDC_URL]: jsonResponse(200, oidcWithoutPkce)
    });

    const checks = await scenario.run(OPTIONS, details);

    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].errorMessage).toContain('Content-Type');
    const check = pkceCheck(checks);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain(OIDC_URL);
  });

  it.each(['2025-11-25', '2026-07-28'] as const)(
    'is reported when running at spec version %s',
    async (specVersion) => {
      const oidcWithoutPkce: Record<string, unknown> = { ...validMetadata };
      delete oidcWithoutPkce.code_challenge_methods_supported;
      mockPerUrl({
        [RFC8414_URL]: jsonResponse(200, validMetadata),
        [OIDC_URL]: jsonResponse(200, oidcWithoutPkce)
      });

      const result = await runAuthorizationServerConformanceTest(
        OPTIONS,
        'authorization-server-metadata-endpoint',
        {},
        undefined,
        specVersion
      );

      const check = pkceCheck(result.checks);
      expect(check.status).toBe('FAILURE');
    }
  );

  it('is not reported when running at spec version 2025-06-18', async () => {
    mockPerUrl({
      [RFC8414_URL]: jsonResponse(200, validMetadata),
      [OIDC_URL]: jsonResponse(404)
    });

    const result = await runAuthorizationServerConformanceTest(
      OPTIONS,
      'authorization-server-metadata-endpoint',
      {},
      undefined,
      '2025-06-18'
    );

    expect(
      result.checks.find((c) => c.id === 'openid-configuration-pkce')
    ).toBeUndefined();
  });

  it('checks each served discovery document when the server has a path', async () => {
    const scenario = new AuthorizationServerMetadataEndpointScenario();
    const pathedUrl = `${SERVER_URL}/auth`;
    const pathedMetadata = { ...validMetadata, issuer: pathedUrl };
    const withoutPkce: Record<string, unknown> = { ...pathedMetadata };
    delete withoutPkce.code_challenge_methods_supported;
    mockPerUrl({
      [`${SERVER_URL}/.well-known/oauth-authorization-server/auth`]:
        jsonResponse(200, pathedMetadata),
      [`${SERVER_URL}/.well-known/openid-configuration/auth`]: jsonResponse(
        200,
        pathedMetadata
      ),
      [`${pathedUrl}/.well-known/openid-configuration`]: jsonResponse(
        200,
        withoutPkce
      )
    });

    const checks = await scenario.run({ ...OPTIONS, url: pathedUrl }, details);

    const check = pkceCheck(checks);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain(
      `${pathedUrl}/.well-known/openid-configuration`
    );
    expect(check.errorMessage).not.toContain(
      'openid-configuration/auth does not'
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
