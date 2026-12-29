import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import {
  createAuthServer,
  type AuthServerOptions
} from '../client/auth/helpers/createAuthServer';
import { ServerLifecycle } from '../client/auth/helpers/serverLifecycle';
import { testScenarioContext } from '../../mock-server/testing';
import type { CheckStatus, ConformanceCheck } from '../../types';
import { DPoPAuthorizationServerScenario, negotiateProofAlg } from './dpop';

const ALL_IDS = [
  'sep-1932-as-metadata-alg-values',
  'sep-1932-as-no-none-alg',
  'sep-1932-as-token-binding'
] as const;

const statusOf = (
  checks: ConformanceCheck[],
  id: string
): CheckStatus | undefined => checks.find((c) => c.id === id)?.status;

/** What the scenario put on the wire for one token request. */
interface TokenRequestSeen {
  authorization: string | undefined;
  body: Record<string, string>;
}

/**
 * Start an in-process test AS (real Express app, no mocks) with the given DPoP
 * options, run the scenario against its live URL, and return the emitted checks.
 * The AS 302s straight to the redirect_uri, so the scenario auto-follows headless.
 */
async function runAgainst(
  dpopOptions: Partial<AuthServerOptions>,
  // `false` means "send no client_id" — a plain `undefined` would re-trigger the
  // default via JS default-parameter semantics.
  clientId: string | false = 'test-client-id',
  clientSecret?: string,
  tokenRequests?: TokenRequestSeen[]
): Promise<ConformanceCheck[]> {
  const lifecycle = new ServerLifecycle();
  const authServer = createAuthServer(
    testScenarioContext(),
    [],
    lifecycle.getUrl,
    {
      loggingEnabled: false,
      grantTypesSupported: ['authorization_code', 'refresh_token'],
      ...dpopOptions
    }
  );
  let app = authServer;
  if (tokenRequests) {
    // The test AS answers a DPoP token request without exposing how the client
    // authenticated, so record the request in front of it.
    app = express();
    app.use(express.urlencoded({ extended: true }));
    app.post('/token', (req, _res, next) => {
      tokenRequests.push({
        authorization: req.headers.authorization,
        body: req.body
      });
      next();
    });
    app.use(authServer);
  }
  await lifecycle.start(app);
  try {
    return await new DPoPAuthorizationServerScenario().run(
      {
        url: lifecycle.getUrl(),
        port: 45678,
        clientId: clientId || undefined,
        clientSecret
      },
      {}
    );
  } finally {
    await lifecycle.stop();
  }
}

// A DPoP-capable AS: advertises an asymmetric alg and issues bound tokens.
// (`dpop_bound_access_tokens` is per-client registration metadata, RFC 9449
// §5.2 — not an AS option — so it is deliberately not set here.)
const COMPLIANT: Partial<AuthServerOptions> = {
  dpopSigningAlgValuesSupported: ['ES256']
};

describe('DPoPAuthorizationServerScenario — compliant AS', () => {
  it('emits all three sep-1932-as-* checks as SUCCESS', async () => {
    const checks = await runAgainst(COMPLIANT);
    for (const id of ALL_IDS) {
      expect(statusOf(checks, id)).toBe('SUCCESS');
    }
    expect(checks.filter((c) => c.status === 'FAILURE')).toHaveLength(0);
  });

  it('binds the issued token to the presented proof key (cnf.jkt matches)', async () => {
    const checks = await runAgainst(COMPLIANT);
    const binding = checks.find((c) => c.id === 'sep-1932-as-token-binding');
    expect(binding?.status).toBe('SUCCESS');
    const details = binding?.details as {
      tokenType: string;
      cnfJkt: string;
      expectedJkt: string;
    };
    expect(details.tokenType).toBe('DPoP');
    expect(details.cnfJkt).toBe(details.expectedJkt);
  });
});

// Isolation matrix: each defect fails EXACTLY its target check, the rest stay
// SUCCESS. (`omit-alg-values` is not here — dropping the field means "not a DPoP
// AS", which SKIPs the whole scenario; see the support-gate tests below.)
describe('DPoPAuthorizationServerScenario — one-defect isolation', () => {
  const CASES = [
    {
      misbehavior: 'empty-alg-values',
      target: 'sep-1932-as-metadata-alg-values'
    },
    { misbehavior: 'include-none', target: 'sep-1932-as-no-none-alg' },
    { misbehavior: 'unbound-token', target: 'sep-1932-as-token-binding' }
  ] as const;

  for (const { misbehavior, target } of CASES) {
    it(`misbehaving AS (${misbehavior}) fails only ${target}`, async () => {
      const checks = await runAgainst({
        ...COMPLIANT,
        dpopMisbehavior: misbehavior
      });
      expect(statusOf(checks, target)).toBe('FAILURE');
      for (const id of ALL_IDS.filter((c) => c !== target)) {
        expect(statusOf(checks, id)).toBe('SUCCESS');
      }
    });
  }

  it('fails the no-none-alg check when a symmetric algorithm is advertised', async () => {
    const checks = await runAgainst({
      dpopSigningAlgValuesSupported: ['ES256', 'HS256']
    });
    expect(statusOf(checks, 'sep-1932-as-metadata-alg-values')).toBe('SUCCESS');
    expect(statusOf(checks, 'sep-1932-as-no-none-alg')).toBe('FAILURE');
  });
});

describe('DPoPAuthorizationServerScenario — skip conditions', () => {
  it('skips the token-binding check when no client_id is supplied', async () => {
    const checks = await runAgainst(COMPLIANT, false);
    expect(statusOf(checks, 'sep-1932-as-metadata-alg-values')).toBe('SUCCESS');
    expect(statusOf(checks, 'sep-1932-as-no-none-alg')).toBe('SUCCESS');
    expect(statusOf(checks, 'sep-1932-as-token-binding')).toBe('SKIPPED');
  });

  it('skips token binding when no advertised proof alg is supported (no ES256 fallback)', async () => {
    // ES256K is asymmetric (passes no-none-alg) but not one the harness can
    // produce; the scenario must SKIP rather than send an unadvertised ES256
    // proof the AS would reject and mis-score as a binding failure.
    const checks = await runAgainst({
      dpopSigningAlgValuesSupported: ['ES256K']
    });
    expect(statusOf(checks, 'sep-1932-as-metadata-alg-values')).toBe('SUCCESS');
    expect(statusOf(checks, 'sep-1932-as-no-none-alg')).toBe('SUCCESS');
    expect(statusOf(checks, 'sep-1932-as-token-binding')).toBe('SKIPPED');
  });

  it('skips token binding when the AS offers no client auth method the harness implements', async () => {
    const checks = await runAgainst(
      { ...COMPLIANT, tokenEndpointAuthMethodsSupported: ['private_key_jwt'] },
      'test-client-id',
      'test-client-secret'
    );
    expect(statusOf(checks, 'sep-1932-as-metadata-alg-values')).toBe('SUCCESS');
    expect(statusOf(checks, 'sep-1932-as-no-none-alg')).toBe('SUCCESS');
    const binding = checks.find((c) => c.id === 'sep-1932-as-token-binding');
    expect(binding?.status).toBe('SKIPPED');
    expect(binding?.errorMessage).toContain(
      'neither client_secret_basic nor client_secret_post'
    );
  });

  it('names the client authentication method when the token exchange fails for a non-DPoP reason', async () => {
    // An AS enforcing a registered client_secret_post rejects our Basic auth.
    const lifecycle = new ServerLifecycle();
    const authServer = createAuthServer(
      testScenarioContext(),
      [],
      lifecycle.getUrl,
      {
        loggingEnabled: false,
        grantTypesSupported: ['authorization_code', 'refresh_token'],
        tokenEndpointAuthMethodsSupported: [
          'client_secret_basic',
          'client_secret_post'
        ],
        ...COMPLIANT
      }
    );
    const app = express();
    let tokenRequest: { body: Record<string, string>; authorization?: string } =
      { body: {} };
    app.post('/token', express.urlencoded({ extended: false }), (req, res) => {
      tokenRequest = {
        body: req.body,
        authorization: req.headers.authorization
      };
      res.status(401).json({ error: 'invalid_client' });
    });
    app.use(authServer);
    await lifecycle.start(app);
    let checks: ConformanceCheck[];
    try {
      checks = await new DPoPAuthorizationServerScenario().run(
        {
          url: lifecycle.getUrl(),
          port: 45678,
          clientId: 'test-client-id',
          clientSecret: 'test-client-secret'
        },
        {}
      );
    } finally {
      await lifecycle.stop();
    }

    const binding = checks.find((c) => c.id === 'sep-1932-as-token-binding');
    expect(binding?.status).toBe('SKIPPED');
    expect(binding?.errorMessage).toContain(
      'client authentication=client_secret_basic'
    );
    expect(binding?.details).toMatchObject({
      statusCode: 401,
      error: 'invalid_client',
      clientAuthMethod: 'client_secret_basic'
    });

    // Same request shape as authorization-code-grant: Basic credentials only,
    // no client_id/client_secret in the body.
    expect(tokenRequest.authorization).toBe(
      `Basic ${Buffer.from('test-client-id:test-client-secret').toString('base64')}`
    );
    expect(tokenRequest.body).not.toHaveProperty('client_id');
    expect(tokenRequest.body).not.toHaveProperty('client_secret');
  });

  it('skips the whole scenario when the AS does not advertise DPoP support', async () => {
    // No dpop_signing_alg_values_supported → not a DPoP AS (RFC 9449 §5.1), so
    // the DPoP requirements do not apply: every check SKIPs rather than fails.
    const checks = await runAgainst({ dpopMisbehavior: 'omit-alg-values' });
    for (const id of ALL_IDS) {
      expect(statusOf(checks, id)).toBe('SKIPPED');
    }
    expect(checks.filter((c) => c.status === 'FAILURE')).toHaveLength(0);
  });
});

describe('DPoPAuthorizationServerScenario — client authentication', () => {
  const CLIENT_ID = 'test-client-id';
  const CLIENT_SECRET = 'test-client-secret';
  const BASIC = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('authenticates with client_secret_basic when a secret is set, even if the AS also advertises none', async () => {
    const tokenRequests: TokenRequestSeen[] = [];
    const checks = await runAgainst(
      {
        ...COMPLIANT,
        tokenEndpointAuthMethodsSupported: ['none', 'client_secret_basic']
      },
      CLIENT_ID,
      CLIENT_SECRET,
      tokenRequests
    );
    expect(statusOf(checks, 'sep-1932-as-token-binding')).toBe('SUCCESS');
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].authorization).toBe(BASIC);
    expect(tokenRequests[0].body.client_secret).toBeUndefined();
    expect(tokenRequests[0].body.client_id).toBeUndefined();
  });

  it('authenticates with client_secret_post when that is the only secret method advertised', async () => {
    const tokenRequests: TokenRequestSeen[] = [];
    const checks = await runAgainst(
      {
        ...COMPLIANT,
        tokenEndpointAuthMethodsSupported: ['none', 'client_secret_post']
      },
      CLIENT_ID,
      CLIENT_SECRET,
      tokenRequests
    );
    expect(statusOf(checks, 'sep-1932-as-token-binding')).toBe('SUCCESS');
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].authorization).toBeUndefined();
    expect(tokenRequests[0].body.client_id).toBe(CLIENT_ID);
    expect(tokenRequests[0].body.client_secret).toBe(CLIENT_SECRET);
  });

  it('keeps authenticating on the use_dpop_nonce retry and warns about the none-only fallback once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tokenRequests: TokenRequestSeen[] = [];
    const checks = await runAgainst(
      {
        ...COMPLIANT,
        tokenEndpointAuthMethodsSupported: ['none'],
        dpopRequireNonce: true
      },
      CLIENT_ID,
      CLIENT_SECRET,
      tokenRequests
    );
    expect(statusOf(checks, 'sep-1932-as-token-binding')).toBe('SUCCESS');
    expect(tokenRequests.map((r) => r.authorization)).toEqual([BASIC, BASIC]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('negotiateProofAlg (dpop_signing_alg_values_supported shapes)', () => {
  it('picks the first supported alg from a non-empty array', () => {
    expect(negotiateProofAlg(['ES256'])).toBe('ES256');
    expect(negotiateProofAlg(['RS256', 'ES256'])).toBe('RS256');
  });

  it('returns null for a non-empty array with no supported alg (→ SKIP)', () => {
    expect(negotiateProofAlg(['ES256K'])).toBeNull();
  });

  it('falls back to ES256 only for an empty array or an absent field', () => {
    expect(negotiateProofAlg([])).toBe('ES256');
    // Absent never reaches here in the scenario (the support gate SKIPs upstream),
    // but the contract still treats undefined as the empty/best-effort case.
    expect(negotiateProofAlg(undefined)).toBe('ES256');
  });

  it('returns null for a present-but-non-array (malformed) value (→ SKIP)', () => {
    // Regression guard: a string or JSON null must NOT fall through to the
    // ES256 fallback, which would mis-score token binding.
    expect(negotiateProofAlg('RS256')).toBeNull();
    expect(negotiateProofAlg(null)).toBeNull();
    expect(negotiateProofAlg(42)).toBeNull();
    expect(negotiateProofAlg({ 0: 'ES256' })).toBeNull();
  });
});
