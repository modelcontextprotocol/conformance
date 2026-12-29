import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createAuthServer,
  type AuthServerOptions
} from '../../client/auth/helpers/createAuthServer';
import { ServerLifecycle } from '../../client/auth/helpers/serverLifecycle';
import { testScenarioContext } from '../../../mock-server/testing';
import type { CheckStatus, ConformanceCheck } from '../../../types';
import { startCallbackServer } from '../auth/helpers/createCallbackServer';
import { mockBrowser } from '../auth/helpers/mockBrowser';
import { AuthorizationCodeGrantScenario } from '../authorization-code-grant';

vi.mock('../auth/helpers/createCallbackServer', () => ({
  startCallbackServer: vi.fn()
}));

const mockedStartCallbackServer = vi.mocked(startCallbackServer);

const MISSING = 'authorization-request-pkce-missing-code-challenge-rejected';
const METHOD = 'authorization-request-pkce-unsupported-method-invalid-request';
const DETAIL =
  'authorization-request-pkce-unsupported-method-error-description';
const ALL_IDS = [MISSING, METHOD, DETAIL] as const;

/**
 * IDs of the negative PKCE checks the scenario emitted. The scenario also
 * emits the happy-path `authorization-code-grant` check, which is covered in
 * ../authorization-code-grant.test.ts and ignored here.
 */
const pkceIds = (checks: ConformanceCheck[]): string[] =>
  checks
    .map((c) => c.id)
    .filter((id) => id !== 'authorization-code-grant')
    .sort();

const statusOf = (
  checks: ConformanceCheck[],
  id: string
): CheckStatus | undefined => checks.find((c) => c.id === id)?.status;

/**
 * Start an in-process test AS, run the scenario against its URL,
 * and return the emitted checks.
 *
 * Like the CLI runner, the AS metadata is handed to the scenario through
 * `details['authorization-server-metadata-endpoint']`; pass
 * `withMetadata: false` to simulate a run where that scenario did not succeed.
 */
async function runAgainst(
  asOptions: Partial<AuthServerOptions>,
  client: { clientId?: string; clientSecret?: string } = {
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret'
  },
  { withMetadata = true }: { withMetadata?: boolean } = {}
): Promise<ConformanceCheck[]> {
  const lifecycle = new ServerLifecycle();
  const app = createAuthServer(testScenarioContext(), [], lifecycle.getUrl, {
    loggingEnabled: false,
    ...asOptions
  });
  await lifecycle.start(app);
  try {
    mockBrowser(lifecycle.getUrl(), async (authorizationRequest) => {
      const res = await fetch(authorizationRequest, { redirect: 'manual' });
      const location = res.headers.get('location');
      if (!location) {
        throw new Error('Timeout: No callback received');
      }
      return new URL(location, authorizationRequest).toString();
    });
    const details: Record<string, unknown> = {};
    if (withMetadata) {
      const res = await fetch(
        `${lifecycle.getUrl()}/.well-known/oauth-authorization-server`
      );
      details['authorization-server-metadata-endpoint'] = {
        body: await res.json()
      };
    }
    return await new AuthorizationCodeGrantScenario().run(
      { url: lifecycle.getUrl(), port: 45679, ...client },
      details
    );
  } finally {
    await lifecycle.stop();
  }
}

/** Run the scenario against a fake AS whose callback is fully scripted. */
async function runWithCallback(
  waitForCallback: () => Promise<string>
): Promise<ConformanceCheck[]> {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mockedStartCallbackServer.mockImplementation(() => ({
    waitForCallback,
    close: vi.fn()
  }));
  return new AuthorizationCodeGrantScenario().run(
    { url: 'http://as.example', port: 45679, clientId: 'test-client-id' },
    {
      'authorization-server-metadata-endpoint': {
        body: {
          issuer: 'http://as.example',
          authorization_endpoint: 'http://as.example/authorize'
        }
      }
    }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AuthorizationCodeGrantScenario negative PKCE checks — compliant AS', () => {
  it('emits all three checks as SUCCESS', async () => {
    const checks = await runAgainst({ authorizationPkceValidation: 'enforce' });
    expect(pkceIds(checks)).toEqual([...ALL_IDS].sort());
    for (const id of ALL_IDS) {
      expect(statusOf(checks, id)).toBe('SUCCESS');
    }
  });

  it('opens one browser round-trip per authorization request (happy path + 2 negative)', async () => {
    await runAgainst({ authorizationPkceValidation: 'enforce' });
    expect(mockedStartCallbackServer).toHaveBeenCalledTimes(3);
    expect(mockedStartCallbackServer).toHaveBeenCalledWith(45679);
  });

  it('records the error response as evidence', async () => {
    const checks = await runAgainst({ authorizationPkceValidation: 'enforce' });
    const method = checks.find((c) => c.id === METHOD);
    expect(method?.details).toMatchObject({
      error: 'invalid_request',
      codeIssued: false
    });
    expect(
      new URL((method?.details as any).authorizationRequest).searchParams.get(
        'code_challenge_method'
      )
    ).toBe('x-conformance-unsupported');
  });

  it('accepts an iss parameter that matches the metadata issuer', async () => {
    const checks = await runAgainst({
      authorizationPkceValidation: 'enforce',
      issInRedirect: 'correct'
    });
    for (const id of ALL_IDS) {
      expect(statusOf(checks, id)).toBe('SUCCESS');
    }
  });
});

describe('AuthorizationCodeGrantScenario negative PKCE checks — one-defect isolation', () => {
  it('fails the missing-code_challenge check when the AS issues a code without PKCE', async () => {
    const checks = await runAgainst({
      authorizationPkceValidation: 'allow-missing-code-challenge'
    });
    expect(statusOf(checks, MISSING)).toBe('FAILURE');
    expect(statusOf(checks, METHOD)).toBe('SUCCESS');
    expect(statusOf(checks, DETAIL)).toBe('SUCCESS');
  });

  it('fails the invalid_request check when the AS uses another error code', async () => {
    const checks = await runAgainst({
      authorizationPkceValidation: 'wrong-error-code'
    });
    expect(statusOf(checks, METHOD)).toBe('FAILURE');
    expect(checks.find((c) => c.id === METHOD)?.errorMessage).toContain(
      'error=access_denied'
    );
    expect(statusOf(checks, MISSING)).toBe('SUCCESS');
    expect(statusOf(checks, DETAIL)).toBe('SUCCESS');
  });

  it('warns (SHOULD) when the error response carries no error_description or error_uri', async () => {
    const checks = await runAgainst({
      authorizationPkceValidation: 'no-error-description'
    });
    expect(statusOf(checks, DETAIL)).toBe('WARNING');
    expect(checks.find((c) => c.id === DETAIL)?.errorMessage).toBe(
      'Error response for an unsupported code_challenge_method carries neither error_description nor error_uri'
    );
    expect(statusOf(checks, MISSING)).toBe('SUCCESS');
    expect(statusOf(checks, METHOD)).toBe('SUCCESS');
  });

  it('fails the invalid_request check when the AS accepts an unsupported method', async () => {
    const checks = await runAgainst({
      authorizationPkceValidation: 'allow-unsupported-method'
    });
    expect(statusOf(checks, METHOD)).toBe('FAILURE');
    expect(checks.find((c) => c.id === METHOD)?.errorMessage).toContain(
      'issued an authorization code'
    );
    // No error response, so neither error_description nor error_uri → warning.
    expect(statusOf(checks, DETAIL)).toBe('WARNING');
    expect(checks.find((c) => c.id === DETAIL)?.errorMessage).toContain(
      'returned no error response'
    );
    expect(statusOf(checks, MISSING)).toBe('SUCCESS');
  });

  it('fails the MUST checks when the AS issues a code alongside the error', async () => {
    const checks = await runAgainst({
      authorizationPkceValidation: 'error-with-code'
    });
    for (const id of [MISSING, METHOD]) {
      const check = checks.find((c) => c.id === id);
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('issued an authorization code');
      expect(check?.details).toMatchObject({
        error: 'invalid_request',
        codeIssued: true
      });
    }
    // The error response itself still explains the problem.
    expect(statusOf(checks, DETAIL)).toBe('SUCCESS');
  });

  it('fails every check against an AS that does not validate PKCE at all', async () => {
    const checks = await runAgainst({});
    expect(statusOf(checks, MISSING)).toBe('FAILURE');
    expect(statusOf(checks, METHOD)).toBe('FAILURE');
    expect(statusOf(checks, DETAIL)).toBe('WARNING');
  });

  it('fails the MUST checks when the redirect carries a mismatched iss', async () => {
    const checks = await runAgainst({
      authorizationPkceValidation: 'enforce',
      issInRedirect: 'wrong'
    });
    for (const id of [MISSING, METHOD]) {
      const check = checks.find((c) => c.id === id);
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('Invalid iss parameter');
    }
    expect(statusOf(checks, DETAIL)).toBe('SUCCESS');
  });
});

describe('AuthorizationCodeGrantScenario negative PKCE checks — authorization response handling', () => {
  it('fails the MUST checks when state does not round-trip', async () => {
    // A redirect whose state is not the one the scenario sent.
    const checks = await runWithCallback(
      async () =>
        'http://127.0.0.1:45679/callback?error=invalid_request&error_description=x&state=forged'
    );
    for (const id of [MISSING, METHOD]) {
      const check = checks.find((c) => c.id === id);
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('Invalid state parameter: forged');
    }
    expect(mockedStartCallbackServer).toHaveBeenCalledTimes(3);
  });

  it('reports negative checks as untestable without additional callbacks when the happy path times out', async () => {
    const checks = await runWithCallback(async () => {
      throw new Error('Timeout: No callback received');
    });
    expect(pkceIds(checks)).toEqual([...ALL_IDS].sort());
    expect(statusOf(checks, MISSING)).toBe('FAILURE');
    expect(statusOf(checks, METHOD)).toBe('FAILURE');
    expect(statusOf(checks, DETAIL)).toBe('WARNING');
    expect(checks[0].errorMessage).toBe('Timeout: No callback received');
    expect(mockedStartCallbackServer).toHaveBeenCalledTimes(1);
    for (const check of checks.slice(1)) {
      expect(check.errorMessage).toBe(
        'Not testable: authorization-code-grant received no authorization response; fix the client/redirect URI setup first'
      );
      expect(check.details).toMatchObject({ untestable: true });
    }
  });

  it('still runs negative requests when the happy path fails after receiving a callback', async () => {
    const waitForCallback = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(
        'http://127.0.0.1:45679/callback?error=access_denied'
      )
      .mockRejectedValue(new Error('Timeout: No callback received'));
    const checks = await runWithCallback(waitForCallback);
    expect(checks[0].errorMessage).toBe('Authorization error: access_denied');
    expect(mockedStartCallbackServer).toHaveBeenCalledTimes(3);
    expect(waitForCallback).toHaveBeenCalledTimes(3);
    for (const check of checks.slice(1)) {
      expect(check.errorMessage).toBe('Timeout: No callback received');
      expect(check.details).not.toHaveProperty('untestable');
    }
  });
});

describe('AuthorizationCodeGrantScenario negative PKCE checks — missing prerequisites', () => {
  it('fails every check when the metadata scenario result is unavailable', async () => {
    const checks = await runAgainst(
      { authorizationPkceValidation: 'enforce' },
      undefined,
      { withMetadata: false }
    );
    expect(pkceIds(checks)).toEqual([...ALL_IDS].sort());
    for (const check of checks) {
      expect(check.status).toBe('FAILURE');
      expect(check.errorMessage).toBe('Invalid authorization server metadata');
    }
  });

  it('skips every check without a client_id', async () => {
    const checks = await runAgainst(
      { authorizationPkceValidation: 'enforce' },
      {}
    );
    expect(pkceIds(checks)).toEqual([...ALL_IDS].sort());
    for (const check of checks) {
      expect(check.status).toBe('SKIPPED');
      expect(check.errorMessage).toContain('--client-id');
    }
    expect(mockedStartCallbackServer).not.toHaveBeenCalled();
  });
});
