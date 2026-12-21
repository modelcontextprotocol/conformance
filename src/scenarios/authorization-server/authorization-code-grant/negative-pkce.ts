/**
 * Negative PKCE checks of the authorization-code-grant scenario: the
 * authorization server rejects authorization requests with missing or
 * unsupported PKCE parameters.
 */
import { createHash, randomBytes } from 'crypto';
import { AuthorizationServerOptions } from '../../../schemas';
import { CheckStatus, ConformanceCheck, SpecReference } from '../../../types';
import { SpecReferences } from '../auth/spec-references';
import {
  AuthorizationRequest,
  REDIRECT_URI_ORIGIN,
  REDIRECT_URI_PATH,
  buildAuthorizationRequest,
  waitForAuthorizationResponse
} from '../auth/helpers/authorizationRequest';

const UNSUPPORTED_CODE_CHALLENGE_METHOD = 'x-conformance-unsupported';
const MISSING_CHALLENGE_ID =
  'authorization-request-pkce-missing-code-challenge-rejected';
const UNSUPPORTED_METHOD_ID =
  'authorization-request-pkce-unsupported-method-invalid-request';
const ERROR_DETAIL_ID =
  'authorization-request-pkce-unsupported-method-error-description';

export const NEGATIVE_PKCE_CHECK_IDS = [
  MISSING_CHALLENGE_ID,
  UNSUPPORTED_METHOD_ID,
  ERROR_DETAIL_ID
] as const;

const CHECK_DEFS: Record<
  string,
  {
    name: string;
    description: string;
    specReferences: SpecReference[];
  }
> = {
  [MISSING_CHALLENGE_ID]: {
    name: 'PkceMissingCodeChallengeRejected',
    description:
      'Authorization server rejects an authorization request without code_challenge from a confidential client',
    specReferences: [
      SpecReferences.OAUTH_2_1_AUTHORIZATION_REQUEST,
      SpecReferences.OAUTH_2_1_AUTHORIZATION_CODE_INJECTION
    ]
  },
  [UNSUPPORTED_METHOD_ID]: {
    name: 'PkceUnsupportedMethodInvalidRequest',
    description:
      'Authorization server returns error=invalid_request for an unsupported code_challenge_method',
    specReferences: [SpecReferences.OAUTH_2_1_AUTHORIZATION_ERROR_RESPONSE]
  },
  [ERROR_DETAIL_ID]: {
    name: 'PkceUnsupportedMethodErrorDescription',
    description:
      'Error response for an unsupported code_challenge_method explains the problem via error_description or error_uri',
    specReferences: [SpecReferences.OAUTH_2_1_AUTHORIZATION_ERROR_RESPONSE]
  }
};

/** The authorization response delivered to the redirect_uri. */
interface AuthorizationResponse {
  responseUrl: string;
  error: string | null;
  errorDescription: string | null;
  errorUri: string | null;
  codeIssued: boolean;
  responseErrors: string[];
}

/**
 * Report every negative PKCE check with the same status, for when a
 * prerequisite of the whole scenario is missing and none of them can run.
 */
export function negativePkceChecksWithStatus(
  status: CheckStatus,
  errorMessage: string
): ConformanceCheck[] {
  return NEGATIVE_PKCE_CHECK_IDS.map((id) =>
    check(id, status, { errorMessage })
  );
}

/**
 * Run the negative PKCE checks.
 */
export async function runNegativePkceChecks(
  metadata: Record<string, any>,
  options: AuthorizationServerOptions
): Promise<ConformanceCheck[]> {
  const checks: ConformanceCheck[] = [];
  await checkMissingCodeChallenge(metadata, options, checks);
  await checkUnsupportedMethod(metadata, options, checks);
  return checks;
}

// ----- check 1: missing code_challenge -----
async function checkMissingCodeChallenge(
  metadata: Record<string, any>,
  options: AuthorizationServerOptions,
  checks: ConformanceCheck[]
): Promise<void> {
  // Build an authorization request without nonce parameter and openid scope parameter.
  const authorizationRequest = buildAuthorizationRequest(metadata, options, {});
  let response: AuthorizationResponse;
  try {
    response = await performAuthorizationRequest(
      authorizationRequest,
      metadata,
      options,
      'without code_challenge'
    );
  } catch (error) {
    checks.push(
      check(MISSING_CHALLENGE_ID, 'FAILURE', {
        errorMessage: message(error),
        details: { authorizationRequest: authorizationRequest.url }
      })
    );
    return;
  }

  const evidence = describe(authorizationRequest, response);

  if (response.responseErrors.length > 0) {
    checks.push(
      check(MISSING_CHALLENGE_ID, 'FAILURE', {
        errorMessage: response.responseErrors.join(', '),
        details: evidence
      })
    );
    return;
  }
  if (response.codeIssued) {
    checks.push(
      check(MISSING_CHALLENGE_ID, 'FAILURE', {
        errorMessage:
          'Authorization server issued an authorization code for request without code_challenge',
        details: evidence
      })
    );
    return;
  }
  if (response.error !== null) {
    checks.push(check(MISSING_CHALLENGE_ID, 'SUCCESS', { details: evidence }));
    return;
  }
  checks.push(
    check(MISSING_CHALLENGE_ID, 'FAILURE', {
      errorMessage:
        'Authorization server redirected without an error parameter for a confidential-client request without code_challenge',
      details: evidence
    })
  );
}

// ----- checks 2 + 3: unsupported code_challenge_method -----
async function checkUnsupportedMethod(
  metadata: Record<string, any>,
  options: AuthorizationServerOptions,
  checks: ConformanceCheck[]
): Promise<void> {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  const authorizationRequest = buildAuthorizationRequest(metadata, options, {
    code_challenge: codeChallenge,
    code_challenge_method: UNSUPPORTED_CODE_CHALLENGE_METHOD
  });

  let response: AuthorizationResponse;
  try {
    response = await performAuthorizationRequest(
      authorizationRequest,
      metadata,
      options,
      `with code_challenge_method=${UNSUPPORTED_CODE_CHALLENGE_METHOD}`
    );
  } catch (error) {
    const failure = {
      errorMessage: message(error),
      details: { authorizationRequest: authorizationRequest.url }
    };
    checks.push(check(UNSUPPORTED_METHOD_ID, 'FAILURE', failure));
    // Set requirements at the SHOULD level to WARNING.
    checks.push(check(ERROR_DETAIL_ID, 'WARNING', failure));
    return;
  }

  const evidence = describe(authorizationRequest, response);

  // Check 2: a valid error response with error=invalid_request.
  if (response.responseErrors.length > 0) {
    checks.push(
      check(UNSUPPORTED_METHOD_ID, 'FAILURE', {
        errorMessage: response.responseErrors.join(', '),
        details: evidence
      })
    );
  } else if (response.codeIssued) {
    checks.push(
      check(UNSUPPORTED_METHOD_ID, 'FAILURE', {
        errorMessage:
          'Authorization server issued an authorization code for an unsupported code_challenge_method',
        details: evidence
      })
    );
  } else if (response.error === 'invalid_request') {
    checks.push(check(UNSUPPORTED_METHOD_ID, 'SUCCESS', { details: evidence }));
  } else {
    checks.push(
      check(UNSUPPORTED_METHOD_ID, 'FAILURE', {
        errorMessage:
          response.error !== null
            ? `Expected error=invalid_request for an unsupported code_challenge_method, got error=${response.error}`
            : 'Authorization server redirected without an error parameter for an unsupported code_challenge_method',
        details: evidence
      })
    );
  }

  // Check 3: contain error_description or error_uri.
  const explained =
    (response.errorDescription !== null && response.errorDescription !== '') ||
    (response.errorUri !== null && response.errorUri !== '');
  checks.push(
    check(ERROR_DETAIL_ID, explained ? 'SUCCESS' : 'WARNING', {
      errorMessage: explained
        ? undefined
        : 'Error response for an unsupported code_challenge_method carries neither error_description nor error_uri',
      details: evidence
    })
  );
}

/**
 * Send a deliberately malformed authorization request through the user's
 * browser and validate the request that arrives at the redirect_uri.
 */
async function performAuthorizationRequest(
  authorizationRequest: AuthorizationRequest,
  metadata: Record<string, any>,
  options: AuthorizationServerOptions,
  label: string
): Promise<AuthorizationResponse> {
  const responseUrl = await waitForAuthorizationResponse(
    authorizationRequest,
    options,
    `This authorization request is sent ${label} on purpose; the authorization server is expected to redirect back with an error.`
  );
  return parseAuthorizationResponse(
    responseUrl,
    authorizationRequest,
    metadata,
    options
  );
}

/**
 * Parse and validate the request the authorization server sent to the
 * redirect_uri (OAuth 2.1 §4.1.2, §4.1.2.1; RFC 9207 for iss).
 */
function parseAuthorizationResponse(
  responseUrl: string,
  authorizationRequest: AuthorizationRequest,
  metadata: Record<string, any>,
  options: AuthorizationServerOptions
): AuthorizationResponse {
  const url = new URL(responseUrl);
  const responseErrors: string[] = [];

  if (url.origin !== `${REDIRECT_URI_ORIGIN}:${options.port}`) {
    responseErrors.push(`Invalid origin of redirect URL: ${url.origin}`);
  }
  if (url.pathname !== REDIRECT_URI_PATH) {
    responseErrors.push(`Invalid path of redirect URL: ${url.pathname}`);
  }

  for (const name of ['error', 'code', 'state', 'iss']) {
    if (url.searchParams.getAll(name).length > 1) {
      responseErrors.push(`The ${name} parameter appears more than once`);
    }
  }

  // The state sent in the authorization request MUST come back unchanged,
  // in error responses as well as success responses.
  const state = url.searchParams.getAll('state');
  if (state.length !== 1 || state[0] !== authorizationRequest.state) {
    responseErrors.push(
      `Invalid state parameter: ${state.join(',') || 'missing'}`
    );
  }

  const iss = url.searchParams.getAll('iss');
  if (iss.length > 0 && iss[0] !== metadata.issuer) {
    responseErrors.push(`Invalid iss parameter: ${iss.join(',')}`);
  }

  return {
    responseUrl,
    error: url.searchParams.get('error'),
    errorDescription: url.searchParams.get('error_description'),
    errorUri: url.searchParams.get('error_uri'),
    codeIssued: url.searchParams.has('code'),
    responseErrors
  };
}

/** Evidence for check details; never includes the code value itself. */
function describe(
  authorizationRequest: AuthorizationRequest,
  response: AuthorizationResponse
): Record<string, unknown> {
  return {
    authorizationRequest: authorizationRequest.url,
    error: response.error,
    error_description: response.errorDescription,
    error_uri: response.errorUri,
    codeIssued: response.codeIssued,
    ...(response.responseErrors.length > 0
      ? { responseErrors: response.responseErrors }
      : {})
  };
}

// ----- check construction -----
function check(
  id: string,
  status: CheckStatus,
  opts: { errorMessage?: string; details?: Record<string, unknown> } = {}
): ConformanceCheck {
  const def = CHECK_DEFS[id];
  return {
    id,
    name: def.name,
    description: def.description,
    status,
    timestamp: new Date().toISOString(),
    specReferences: def.specReferences,
    ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
    ...(opts.details ? { details: opts.details } : {})
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
