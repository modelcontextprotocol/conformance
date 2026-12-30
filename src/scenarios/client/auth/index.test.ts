import {
  authScenariosList,
  backcompatScenariosList,
  extensionScenariosList
} from './index';
import {
  runClientAgainstScenario,
  InlineClientRunner
} from './test_helpers/testClient';
import { runClient as badPrmClient } from '../../../../examples/clients/typescript/auth-test-bad-prm';
import {
  runWifJwtBearerWrongAudience,
  runWifJwtBearerMissingAssertion,
  runWifJwtBearerExpiredAssertion,
  runWifJwtBearerScopeRejected,
  runWifJwtBearerGrantFallback,
  runWifJwtBearerRetry
} from '../../../../examples/clients/typescript/wif-broken-clients';
import { runClient as noCimdClient } from '../../../../examples/clients/typescript/auth-test-no-cimd';
import { runClient as ignoreScopeClient } from '../../../../examples/clients/typescript/auth-test-ignore-scope';
import { runClient as partialScopesClient } from '../../../../examples/clients/typescript/auth-test-partial-scopes';
import { runClient as ignore403Client } from '../../../../examples/clients/typescript/auth-test-ignore-403';
import { runClient as noRetryLimitClient } from '../../../../examples/clients/typescript/auth-test-no-retry-limit';
import { runClient as noPkceClient } from '../../../../examples/clients/typescript/auth-test-no-pkce';
import { runClient as reuseCredsClient } from '../../../../examples/clients/typescript/auth-test-reuse-credentials';
import { runClient as noAppTypeClient } from '../../../../examples/clients/typescript/auth-test-no-application-type';
import { runClient as noIssValidationClient } from '../../../../examples/clients/typescript/auth-test';
import { runClient as inertClient } from '../../../../examples/clients/typescript/auth-test-inert';
import { runClient as issNormalizeClient } from '../../../../examples/clients/typescript/auth-test-iss-normalize';
import { runClient as echoScopeClient } from '../../../../examples/clients/typescript/auth-test-echo-scope';
import { runClient as dpopBearerClient } from '../../../../examples/clients/typescript/auth-test-dpop-bearer';
import { runClient as dpopReplayClient } from '../../../../examples/clients/typescript/auth-test-dpop-replay';
import { runClient as dpopNoTokenProofClient } from '../../../../examples/clients/typescript/auth-test-dpop-no-token-proof';
import { runClient as dpopNoAsNonceClient } from '../../../../examples/clients/typescript/auth-test-dpop-no-as-nonce';
import { runClient as dpopNoRsNonceClient } from '../../../../examples/clients/typescript/auth-test-dpop-no-rs-nonce';
import { runClient as dpopNoNonceClient } from '../../../../examples/clients/typescript/auth-test-dpop-no-nonce';
import { runClient as dpopClient } from '../../../../examples/clients/typescript/auth-test-dpop';
import { runClient as resourceSlashClient } from '../../../../examples/clients/typescript/auth-test-resource-slash';
import { getHandler } from '../../../../examples/clients/typescript/everything-client';
import { setLogLevel } from '../../../../examples/clients/typescript/helpers/logger';
import {
  DEFAULT_TEST_SPEC_VERSION,
  testScenarioContext
} from '../../../mock-server/testing';
import { ClientConformanceContextSchema } from '../../../schemas/context';
import { defaultSpecVersionFor, isScenarioApplicableAt } from '../../index';
import {
  specVersionAtLeast,
  type Scenario,
  type SpecVersion
} from '../../../types';

beforeAll(() => {
  setLogLevel('error');
});

const skipScenarios = new Set<string>([
  // Add scenarios that should be skipped here
]);

const allowClientErrorScenarios = new Set<string>([
  // Client is expected to give up (error) after limited retries, but check should pass
  'auth/scope-retry-limit',
  // Client is expected to error when PRM resource doesn't match server URL
  'auth/resource-mismatch',
  // The post-migration retry path may surface as a client error after
  // re-registering; the SEP-2352 checks are evaluated in getChecks()
  'auth/authorization-server-migration',
  // Client is expected to error when iss validation fails
  'auth/iss-supported-missing',
  'auth/iss-wrong-issuer',
  'auth/iss-unexpected',
  'auth/iss-normalized',
  // Client is expected to error when AS metadata issuer validation fails
  'auth/metadata-issuer-mismatch'
]);

/**
 * Checks the everything-client is known to fail because of a bug in the SDK
 * release it depends on. Each entry is asserted to still fail, so the entry
 * must be removed as soon as the pinned SDK passes.
 *
 * - `resource-parameter-matches-prm` on the root-PRM scenario:
 *   @modelcontextprotocol/sdk 1.x re-serializes a pathless PRM `resource`
 *   through `URL.href`, adding a trailing slash (typescript-sdk#1968, fixed
 *   on 2.x by #2581; 1.x backport #1972). Remove once the example's SDK
 *   dependency includes the backport.
 */
const knownExampleClientFailures: Record<string, string[]> = {
  'auth/metadata-var2': ['resource-parameter-matches-prm']
};

/**
 * Checks gated to 2026-07-28 that a passing run at that revision or later
 * must emit as SUCCESS, so each is shown to pass and not only to fail.
 */
const gatedSuccessSlugs: Record<string, string[]> = {
  'auth/metadata-default': ['sep-837-application-type-present'],
  'auth/scope-step-up': ['sep-2350-scope-union-on-reauth']
};

/**
 * The versions a scenario's passing run is proven at: the one a run without
 * `--spec-version` uses for it and, when the scenario also applies there (or
 * is an off-timeline extension), the last stateful revision. That covers
 * both wires for every scenario that spans them.
 */
function passVersionsFor(scenario: Scenario): SpecVersion[] {
  const versions = [defaultSpecVersionFor(scenario.source)];
  if (
    !versions.includes(DEFAULT_TEST_SPEC_VERSION) &&
    ('extensionId' in scenario.source ||
      isScenarioApplicableAt(scenario.source, DEFAULT_TEST_SPEC_VERSION))
  ) {
    versions.push(DEFAULT_TEST_SPEC_VERSION);
  }
  return versions;
}

function describePassingRuns(title: string, scenarios: Scenario[]): void {
  describe(title, () => {
    for (const scenario of scenarios) {
      for (const specVersion of passVersionsFor(scenario)) {
        test(`${scenario.name} passes at ${specVersion}`, async () => {
          if (skipScenarios.has(scenario.name)) {
            // TODO: skip in a native way?
            return;
          }
          const clientFn = getHandler(scenario.name);
          if (!clientFn) {
            throw new Error(
              `No handler registered for scenario: ${scenario.name}`
            );
          }
          const runner = new InlineClientRunner(clientFn);
          await runClientAgainstScenario(runner, scenario.name, {
            specVersion,
            allowClientError: allowClientErrorScenarios.has(scenario.name),
            expectedFailureSlugs: knownExampleClientFailures[scenario.name],
            exactFailures: true,
            expectedSuccessSlugs: specVersionAtLeast(specVersion, '2026-07-28')
              ? gatedSuccessSlugs[scenario.name]
              : undefined
          });
        });
      }
    }
  });
}

describePassingRuns('Client Auth Scenarios', authScenariosList);
describePassingRuns('Client Back-compat Scenarios', backcompatScenariosList);

describe('auth/pre-registration context', () => {
  // Authorization Server Binding: the context issuer is only usable as a
  // binding key if it equals the issuer the mock AS publishes in its metadata.
  test('supplies the issuer the mock AS publishes in its metadata', async () => {
    const scenario = authScenariosList.find(
      (s) => s.name === 'auth/pre-registration'
    );
    if (!scenario) {
      throw new Error('auth/pre-registration scenario not found');
    }
    const urls = await scenario.start(testScenarioContext());
    try {
      const context = ClientConformanceContextSchema.parse({
        name: 'auth/pre-registration',
        ...urls.context
      });
      if (context.name !== 'auth/pre-registration') {
        throw new Error(`Unexpected context variant: ${context.name}`);
      }
      const res = await fetch(
        `${context.issuer}/.well-known/oauth-authorization-server`
      );
      expect(res.ok).toBe(true);
      const metadata = (await res.json()) as { issuer?: string };
      expect(metadata.issuer).toBe(context.issuer);
    } finally {
      await scenario.stop();
    }
  });
});

describe('Negative tests', () => {
  test('bad client requests root PRM location', async () => {
    const runner = new InlineClientRunner(badPrmClient);
    await runClientAgainstScenario(runner, 'auth/metadata-default', {
      expectedFailureSlugs: ['prm-priority-order']
    });
  });

  test('client appends a trailing slash to the PRM resource identifier', async () => {
    // auth/metadata-var2 serves the PRM at the root, so its `resource` is a
    // bare origin: exactly the value a URL parser rewrites with a "/".
    const runner = new InlineClientRunner(resourceSlashClient);
    await runClientAgainstScenario(runner, 'auth/metadata-var2', {
      expectedFailureSlugs: ['resource-parameter-matches-prm']
    });
  });

  test('client ignores scope from WWW-Authenticate header', async () => {
    const runner = new InlineClientRunner(ignoreScopeClient);
    await runClientAgainstScenario(runner, 'auth/scope-from-www-authenticate', {
      expectedFailureSlugs: ['scope-from-www-authenticate']
    });
  });

  test('client only requests subset of scopes_supported', async () => {
    const runner = new InlineClientRunner(partialScopesClient);
    await runClientAgainstScenario(runner, 'auth/scope-from-scopes-supported', {
      expectedFailureSlugs: ['scope-from-scopes-supported']
    });
  });

  test('client requests scope even if scopes_supported is empty', async () => {
    const runner = new InlineClientRunner(partialScopesClient);
    await runClientAgainstScenario(
      runner,
      'auth/scope-omitted-when-undefined',
      {
        expectedFailureSlugs: ['scope-omitted-when-undefined']
      }
    );
  });

  test('client only responds to 401, not 403', async () => {
    // Run at 2026-07-28 so the SEP-2350 union check is also emitted: a client
    // that never makes the second authorization request fails both the
    // escalation check and the union check.
    const runner = new InlineClientRunner(ignore403Client);
    await runClientAgainstScenario(runner, 'auth/scope-step-up', {
      specVersion: '2026-07-28',
      exactFailures: true,
      expectedFailureSlugs: [
        'scope-step-up-escalation',
        'sep-2350-scope-union-on-reauth'
      ]
    });
  });

  test('client echoes challenge scope without accumulating prior grant (SEP-2350) at 2026-07-28', async () => {
    // The set-wise union requirement (SEP-2350) was added in 2026-07-28; a
    // client that echoes only the challenged scope fails it.
    const runner = new InlineClientRunner(echoScopeClient);
    const checks = await runClientAgainstScenario(
      runner,
      'auth/scope-step-up',
      {
        specVersion: '2026-07-28',
        exactFailures: true,
        expectedFailureSlugs: ['sep-2350-scope-union-on-reauth']
      }
    );
    // The client did re-authorize (so the escalation check passes); what it
    // got wrong is the scope it asked for.
    const union = checks.find((c) => c.id === 'sep-2350-scope-union-on-reauth');
    expect(union?.status).toBe('WARNING');
    expect(union?.details).toMatchObject({
      previouslyGranted: 'mcp:basic',
      challengedScope: 'mcp:write',
      requestedScope: 'mcp:write'
    });
  });

  test('client echoes challenge scope without accumulating prior grant (SEP-2350) at 2025-11-25', async () => {
    // At dated spec versions that predate SEP-2350, the union check is not
    // emitted at all, so a client that drops the previously-granted scope on
    // re-auth passes cleanly.
    const runner = new InlineClientRunner(echoScopeClient);
    await runClientAgainstScenario(runner, 'auth/scope-step-up', {
      specVersion: '2025-11-25'
    });
  });

  test('client uses DCR instead of CIMD when server supports it', async () => {
    const runner = new InlineClientRunner(noCimdClient);
    await runClientAgainstScenario(runner, 'auth/basic-cimd', {
      expectedFailureSlugs: ['cimd-client-id-used']
    });
  });

  test('client retries auth infinitely without limit', async () => {
    const runner = new InlineClientRunner(noRetryLimitClient);
    await runClientAgainstScenario(runner, 'auth/scope-retry-limit', {
      expectedFailureSlugs: ['scope-retry-limit'],
      allowClientError: true
    });
  });

  test('client reuses credentials across authorization servers (SEP-2352)', async () => {
    const runner = new InlineClientRunner(reuseCredsClient);
    await runClientAgainstScenario(
      runner,
      'auth/authorization-server-migration',
      {
        specVersion: '2026-07-28',
        exactFailures: true,
        allowClientError: true,
        expectedFailureSlugs: [
          'sep-2352-reregister-on-as-change',
          'sep-2352-no-reuse-on-as-change',
          'sep-2352-no-cross-as-credential-reuse'
        ]
      }
    );
  });

  test('client omits application_type during DCR (SEP-837) at 2026-07-28', async () => {
    // SEP-837 is a 2026-07-28 requirement, so the check is only enforced when
    // the run targets that revision or later.
    const runner = new InlineClientRunner(noAppTypeClient);
    await runClientAgainstScenario(runner, 'auth/metadata-default', {
      specVersion: '2026-07-28',
      exactFailures: true,
      expectedFailureSlugs: ['sep-837-application-type-present']
    });
  });

  test('client omits application_type during DCR (SEP-837) at 2025-11-25', async () => {
    // At dated spec versions that predate SEP-837 the check is not emitted at
    // all, so a client omitting application_type passes cleanly.
    const runner = new InlineClientRunner(noAppTypeClient);
    await runClientAgainstScenario(runner, 'auth/metadata-default', {
      specVersion: '2025-11-25'
    });
  });

  test('client does not use PKCE', async () => {
    const runner = new InlineClientRunner(noPkceClient);
    await runClientAgainstScenario(runner, 'auth/metadata-default', {
      expectedFailureSlugs: [
        'pkce-code-challenge-sent',
        'pkce-s256-method-used',
        'pkce-code-verifier-sent',
        'pkce-verifier-matches-challenge'
      ]
    });
  });

  test('client does not reject missing iss when server requires it', async () => {
    const runner = new InlineClientRunner(noIssValidationClient);
    await runClientAgainstScenario(runner, 'auth/iss-supported-missing', {
      specVersion: '2026-07-28',
      exactFailures: true,
      expectedFailureSlugs: ['sep-2468-client-reject-missing-iss'],
      allowClientError: true
    });
  });

  test('client does not reject mismatched iss', async () => {
    const runner = new InlineClientRunner(noIssValidationClient);
    await runClientAgainstScenario(runner, 'auth/iss-wrong-issuer', {
      specVersion: '2026-07-28',
      exactFailures: true,
      expectedFailureSlugs: ['sep-2468-client-compare-iss-supported'],
      allowClientError: true
    });
  });

  test('client does not reject unexpected iss', async () => {
    const runner = new InlineClientRunner(noIssValidationClient);
    await runClientAgainstScenario(runner, 'auth/iss-unexpected', {
      specVersion: '2026-07-28',
      exactFailures: true,
      expectedFailureSlugs: ['sep-2468-client-compare-iss-unadvertised'],
      allowClientError: true
    });
  });

  test('client normalizes iss before comparison and accepts a trailing-slash variant', async () => {
    const runner = new InlineClientRunner(issNormalizeClient);
    await runClientAgainstScenario(runner, 'auth/iss-normalized', {
      specVersion: '2026-07-28',
      exactFailures: true,
      expectedFailureSlugs: ['sep-2468-client-no-normalization'],
      allowClientError: true
    });
  });

  test('client uses AS metadata whose issuer does not match the well-known URL', async () => {
    const runner = new InlineClientRunner(noIssValidationClient);
    await runClientAgainstScenario(runner, 'auth/metadata-issuer-mismatch', {
      specVersion: '2026-07-28',
      exactFailures: true,
      expectedFailureSlugs: ['sep-2468-client-validate-metadata-issuer'],
      allowClientError: true
    });
  });
});

describePassingRuns('Client Extension Scenarios', extensionScenariosList);

// allowClientError: true because broken clients receive an error response from
// the AS and will throw. The AS-side check is the authoritative conformance
// signal; client process exit behaviour is not asserted here.
describe('WIF JWT-bearer negative tests', () => {
  test('client presents JWT with wrong audience', async () => {
    const runner = new InlineClientRunner(runWifJwtBearerWrongAudience);
    await runClientAgainstScenario(runner, 'auth/wif-jwt-bearer', {
      expectedFailureSlugs: ['wif-assertion-audience'],
      allowClientError: true
    });
  });

  test('client omits assertion from JWT-bearer request', async () => {
    const runner = new InlineClientRunner(runWifJwtBearerMissingAssertion);
    await runClientAgainstScenario(runner, 'auth/wif-jwt-bearer', {
      expectedFailureSlugs: ['wif-assertion-missing'],
      allowClientError: true
    });
  });

  test('client presents expired JWT assertion', async () => {
    const runner = new InlineClientRunner(runWifJwtBearerExpiredAssertion);
    await runClientAgainstScenario(runner, 'auth/wif-jwt-bearer', {
      expectedFailureSlugs: ['wif-assertion-expired'],
      allowClientError: true
    });
  });

  test('client requests a scope the AS rejects for JWT-bearer grant', async () => {
    const runner = new InlineClientRunner(runWifJwtBearerScopeRejected);
    await runClientAgainstScenario(runner, 'auth/wif-jwt-bearer', {
      allowClientError: true
    });
  });

  test('client falls back to authorization_code after unauthorized_client', async () => {
    const runner = new InlineClientRunner(runWifJwtBearerGrantFallback);
    await runClientAgainstScenario(runner, 'auth/wif-jwt-bearer', {
      expectedFailureSlugs: ['wif-grant-fallback'],
      allowClientError: true
    });
  });

  test('client retries JWT-bearer after unauthorized_client', async () => {
    const runner = new InlineClientRunner(runWifJwtBearerRetry);
    await runClientAgainstScenario(runner, 'auth/wif-jwt-bearer', {
      expectedFailureSlugs: ['wif-no-retry'],
      allowClientError: true
    });
  });
});

// DPoP (SEP-1932): the compliant paths for both postures (auth/dpop and
// auth/dpop-nonce) are covered by the Client Extension Scenarios loop above; these
// are the negative cases, via deliberately-broken example clients. The baseline
// checks (scheme, replay, token-request-proof) are nonce-independent, so those
// negatives run against auth/dpop; the two nonce checks only fire when a
// challenge is issued, so their negatives run against auth/dpop-nonce.
describe('DPoP client negative tests (SEP-1932)', () => {
  test('auth/dpop: client presents the token with the Bearer scheme', async () => {
    const runner = new InlineClientRunner(dpopBearerClient);
    await runClientAgainstScenario(runner, 'auth/dpop', {
      expectedFailureSlugs: ['sep-1932-client-dpop-auth-scheme']
    });
  });

  test('auth/dpop: client reuses a DPoP proof across requests', async () => {
    const runner = new InlineClientRunner(dpopReplayClient);
    await runClientAgainstScenario(runner, 'auth/dpop', {
      expectedFailureSlugs: ['sep-1932-client-fresh-proof']
    });
  });

  test('auth/dpop: client never requests a sender-constrained token', async () => {
    // No token-endpoint proof → the AS issues an unbound Bearer token, so both
    // the token-request check and (as a consequence of the unbound token) the
    // resource binding check fail.
    const runner = new InlineClientRunner(dpopNoTokenProofClient);
    await runClientAgainstScenario(runner, 'auth/dpop', {
      expectedFailureSlugs: [
        'sep-1932-client-token-request-proof',
        'sep-1932-client-fresh-proof'
      ]
    });
  });

  test('auth/dpop-nonce: client ignores the authorization-server nonce challenge', async () => {
    const runner = new InlineClientRunner(dpopNoAsNonceClient);
    // The client presents a valid proof but never retries with the nonce, so it
    // never obtains a token — as-nonce fails and the downstream token-dependent
    // checks legitimately cascade. But token-request-proof MUST stay SUCCESS:
    // the client DID present a valid proof at the token endpoint (regression
    // guard for the "never completed a token request" misattribution).
    await runClientAgainstScenario(runner, 'auth/dpop-nonce', {
      expectedFailureSlugs: [
        'sep-1932-client-as-nonce',
        'sep-1932-client-dpop-auth-scheme',
        'sep-1932-client-fresh-proof',
        'sep-1932-client-rs-nonce'
      ],
      expectedSuccessSlugs: ['sep-1932-client-token-request-proof']
    });
  });

  test('auth/dpop-nonce: client ignores the MCP-server nonce challenge', async () => {
    const runner = new InlineClientRunner(dpopNoRsNonceClient);
    // Clean one-defect isolation: the client obtains a token and presents a
    // valid fresh proof (recorded before the nonce gate), so only rs-nonce
    // fails — everything else stays SUCCESS.
    await runClientAgainstScenario(runner, 'auth/dpop-nonce', {
      expectedFailureSlugs: ['sep-1932-client-rs-nonce'],
      expectedSuccessSlugs: [
        'sep-1932-client-token-request-proof',
        'sep-1932-client-dpop-auth-scheme',
        'sep-1932-client-fresh-proof',
        'sep-1932-client-as-nonce'
      ]
    });
  });
});

// DPoP nonce-less baseline (SEP-1932): a client that implements NO nonce
// handling still completes DPoP successfully when the server does not require a
// nonce (the common case — server nonces are OPTIONAL, RFC 9449 §8/§9). The
// nonce-capable compliant path is covered by the Client Extension Scenarios
// loop above (auth/dpop is in extensionScenariosList).
describe('DPoP client nonce-less baseline (SEP-1932)', () => {
  test('auth/dpop: nonce-incapable client passes the baseline', async () => {
    const runner = new InlineClientRunner(dpopNoNonceClient);
    // No expectedFailureSlugs → asserts every emitted check is SUCCESS (the
    // three baseline checks; no as-nonce/rs-nonce checks are emitted here).
    await runClientAgainstScenario(runner, 'auth/dpop');
  });

  test('auth/dpop-nonce: the §8/§9 double-POST is collapsed to one shared check each', async () => {
    // Pins that collapseDuplicateChecks is actually wired into getChecks for the
    // nonce posture: the challenge→retry re-POST records token-request/pkce
    // twice, so without the collapse these would appear 2×. Guards against the
    // gating being deleted or inverted.
    const runner = new InlineClientRunner(dpopClient);
    const checks = await runClientAgainstScenario(runner, 'auth/dpop-nonce');
    const count = (id: string): number =>
      checks.filter((c) => c.id === id).length;
    expect(count('token-request')).toBe(1);
    expect(count('pkce-code-verifier-sent')).toBe(1);
    expect(count('pkce-verifier-matches-challenge')).toBe(1);
  });
});

// Reason-bound negative checks (issue #467).
//
// A negative check that reads only the final verdict scores SUCCESS whenever
// the client fails to reach the requirement at all: "did not proceed" and
// "never got far enough to decide" are the same observation. These tests pin
// that the harness distinguishes them, so a client that cannot have performed
// the validation cannot bank a pass for it.
describe('Reason-bound negative checks (#467)', () => {
  test('auth/resource-mismatch: an inert client does not pass by doing nothing', async () => {
    // The inert client throws before any discovery request, so it never reads
    // the mismatched `resource` it is required to validate. Bound only to the
    // verdict (`!authorizationRequestMade`) this scored SUCCESS.
    const runner = new InlineClientRunner(inertClient);
    const checks = await runClientAgainstScenario(
      runner,
      'auth/resource-mismatch',
      {
        specVersion: '2026-07-28',
        exactFailures: true,
        allowClientError: true,
        expectedFailureSlugs: ['resource-mismatch-rejected']
      }
    );

    const check = checks.find((c) => c.id === 'resource-mismatch-rejected');
    expect(check).toBeDefined();
    // Reported as untestable (#248), not as a plain violation: the client did
    // not break the requirement, it never exercised it.
    expect(check?.details?.untestable).toBe(true);
    expect(check?.details?.propertyReached).toBe(false);
    expect(check?.details?.stopReason).toBe('prm-not-requested');
    expect(check?.errorMessage).toMatch(/^Not testable: /);
  });

  test('auth/authorization-server-migration: an inert client does not pass non-reuse checks by never contacting AS2', async () => {
    const runner = new InlineClientRunner(inertClient);
    const checks = await runClientAgainstScenario(
      runner,
      'auth/authorization-server-migration',
      {
        specVersion: '2026-07-28',
        exactFailures: true,
        allowClientError: true,
        expectedFailureSlugs: [
          'sep-2352-reregister-on-as-change',
          'sep-2352-no-reuse-on-as-change',
          'sep-2352-no-cross-as-credential-reuse'
        ]
      }
    );

    for (const id of [
      'sep-2352-no-reuse-on-as-change',
      'sep-2352-no-cross-as-credential-reuse'
    ]) {
      const check = checks.find((c) => c.id === id);
      expect(check?.status).toBe('FAILURE');
      expect(check?.details?.untestable).toBe(true);
      expect(check?.details?.propertyReached).toBe(false);
      expect(check?.details?.as2AuthOrTokenContacted).toBe(false);
      expect(check?.details?.stopReason).toBe('as2-no-credential-request');
      expect(check?.errorMessage).toMatch(/^Not testable: /);
    }
  });

  test('auth/authorization-server-migration: a client that only calls AS2 /register does not pass non-reuse checks', async () => {
    const registerOnlyClient = async (serverUrl: string): Promise<void> => {
      const r401 = await fetch(serverUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      });
      const wwwAuth = r401.headers.get('www-authenticate') ?? '';
      const prmMatch = wwwAuth.match(/resource_metadata="([^"]+)"/);
      if (!prmMatch) throw new Error('missing PRM');

      // Flip migrated=true using an AS1-style token, then discover AS2.
      await fetch(serverUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token-as1-dummy'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      });

      const prm = (await (await fetch(prmMatch[1])).json()) as {
        authorization_servers: string[];
      };
      const as2Url = prm.authorization_servers[0];
      const as2Meta = (await (
        await fetch(`${as2Url}/.well-known/oauth-authorization-server`)
      ).json()) as { registration_endpoint: string };

      await fetch(as2Meta.registration_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'register-only-client',
          redirect_uris: ['http://localhost:3000/callback'],
          application_type: 'native'
        })
      });
      throw new Error(
        'aborted after AS2 /register before /authorize or /token'
      );
    };

    const runner = new InlineClientRunner(registerOnlyClient);
    const checks = await runClientAgainstScenario(
      runner,
      'auth/authorization-server-migration',
      {
        specVersion: '2026-07-28',
        exactFailures: true,
        allowClientError: true,
        expectedSuccessSlugs: ['sep-2352-reregister-on-as-change'],
        expectedFailureSlugs: [
          'sep-2352-no-reuse-on-as-change',
          'sep-2352-no-cross-as-credential-reuse'
        ]
      }
    );

    for (const id of [
      'sep-2352-no-reuse-on-as-change',
      'sep-2352-no-cross-as-credential-reuse'
    ]) {
      const check = checks.find((c) => c.id === id);
      expect(check?.status).toBe('FAILURE');
      expect(check?.details?.untestable).toBe(true);
      expect(check?.details?.propertyReached).toBe(false);
      expect(check?.details?.as2AuthOrTokenContacted).toBe(false);
      expect(check?.details?.stopReason).toBe('as2-no-credential-request');
      expect(check?.errorMessage).toMatch(/^Not testable: /);
    }
  });

  test('auth/scope-retry-limit: a client that authorizes once without reaching a 403 does not pass', async () => {
    const authOnlyClient = async (serverUrl: string): Promise<void> => {
      const res = await fetch(serverUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      });
      const wwwAuth = res.headers.get('www-authenticate') ?? '';
      const prmMatch = wwwAuth.match(/resource_metadata="([^"]+)"/);
      if (!prmMatch) throw new Error('missing PRM');
      const prm = (await (await fetch(prmMatch[1])).json()) as {
        authorization_servers: string[];
      };
      const asUrl = prm.authorization_servers[0];
      const asMeta = (await (
        await fetch(`${asUrl}/.well-known/oauth-authorization-server`)
      ).json()) as { authorization_endpoint: string };
      const authUrl = new URL(asMeta.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', 'test-client');
      authUrl.searchParams.set(
        'redirect_uri',
        'http://localhost:3000/callback'
      );
      authUrl.searchParams.set(
        'code_challenge',
        'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
      );
      authUrl.searchParams.set('code_challenge_method', 'S256');
      await fetch(authUrl.toString(), { redirect: 'manual' });
      throw new Error('aborted before sending bearer token to MCP server');
    };

    const runner = new InlineClientRunner(authOnlyClient);
    const checks = await runClientAgainstScenario(
      runner,
      'auth/scope-retry-limit',
      {
        specVersion: '2026-07-28',
        exactFailures: true,
        allowClientError: true,
        expectedFailureSlugs: ['scope-retry-limit']
      }
    );

    const check = checks.find((c) => c.id === 'scope-retry-limit');
    expect(check?.status).toBe('FAILURE');
    expect(check?.details?.untestable).toBe(true);
    expect(check?.details?.propertyReached).toBe(false);
    expect(check?.details?.stopReason).toBe('no-403-insufficient-scope-issued');
    expect(check?.errorMessage).toMatch(/^Not testable: /);
  });

  test('auth/authorization-server-migration: invalid bearer token returns 401 and empty body.client_id does not mask Basic auth reuse', async () => {
    const basicReuseClient = async (serverUrl: string): Promise<void> => {
      const badRes = await fetch(serverUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer totally-invalid-token'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      });
      expect(badRes.status).toBe(401);

      const wwwAuth = badRes.headers.get('www-authenticate') ?? '';
      const prmMatch = wwwAuth.match(/resource_metadata="([^"]+)"/);
      if (!prmMatch) throw new Error('missing PRM');

      // Flip migrated=true with an accepted AS1-style token, then query AS2.
      await fetch(serverUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token-as1-dummy'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      });

      const prm = (await (await fetch(prmMatch[1])).json()) as {
        authorization_servers: string[];
      };
      const as2Meta = (await (
        await fetch(
          `${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`
        )
      ).json()) as { token_endpoint: string };

      const encodedId = 'as1%2Dclient%2Did-LEAKED-IF-SEEN-AT-AS2';
      const b64 = Buffer.from(
        `${encodedId}:as1-client-secret`,
        'utf8'
      ).toString('base64');
      await fetch(as2Meta.token_endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `basic  ${b64} `
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: 'dummy-code',
          client_id: '',
          redirect_uri: 'http://localhost:3000/callback'
        })
      });
      throw new Error('done');
    };

    const runner = new InlineClientRunner(basicReuseClient);
    const checks = await runClientAgainstScenario(
      runner,
      'auth/authorization-server-migration',
      {
        specVersion: '2026-07-28',
        allowClientError: true,
        expectedFailureSlugs: [
          'invalid-bearer-token',
          'sep-2352-reregister-on-as-change',
          'sep-2352-no-reuse-on-as-change',
          'sep-2352-no-cross-as-credential-reuse'
        ]
      }
    );

    const noReuse = checks.find(
      (c) => c.id === 'sep-2352-no-reuse-on-as-change'
    );
    expect(noReuse?.details?.seenAtToken).toBe(true);
    expect(noReuse?.details?.untestable).toBeUndefined();
  });

  test('auth/scope-step-up: invalid bearer token returns 401 instead of crashing middleware', async () => {
    const badTokenClient = async (serverUrl: string): Promise<void> => {
      const res = await fetch(serverUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer totally-invalid-token'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      });
      expect(res.status).toBe(401);
      throw new Error('done');
    };

    const runner = new InlineClientRunner(badTokenClient);
    await runClientAgainstScenario(runner, 'auth/scope-step-up', {
      specVersion: '2025-11-25',
      allowClientError: true,
      expectedFailureSlugs: ['invalid-bearer-token']
    });
  });
});
