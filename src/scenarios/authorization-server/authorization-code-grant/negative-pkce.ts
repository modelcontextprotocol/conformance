/**
 * Negative PKCE checks of the authorization-code-grant scenario: the
 * authorization server rejects authorization requests with missing or
 * unsupported PKCE parameters.
 */
import { randomBytes } from 'crypto';
import { AuthorizationServerOptions } from '../../../schemas';
import { CheckStatus, ConformanceCheck, SpecReference } from '../../../types';
import { SpecReferences } from '../auth/spec-references';
import { untestableCheck } from '../../untestable';
import {
  AuthorizationRequest,
  buildAuthorizationRequest,
  validateAuthorizationResponse,
  waitForAuthorizationResponse
} from '../auth/helpers/authorizationRequest';

const UNSUPPORTED_CODE_CHALLENGE_METHOD = 'x-conformance-unsupported';
const CHECK_DEFS = {
  'authorization-request-pkce-missing-code-challenge-rejected': {
    name: 'PkceMissingCodeChallengeRejected',
    description:
      'Authorization server rejects an authorization request without code_challenge',
    specReferences: [
      SpecReferences.OAUTH_2_1_AUTHORIZATION_REQUEST,
      SpecReferences.OAUTH_2_1_AUTHORIZATION_CODE_INJECTION
    ]
  },
  'authorization-request-pkce-unsupported-method-invalid-request': {
    name: 'PkceUnsupportedMethodInvalidRequest',
    description:
      'Authorization server returns error=invalid_request for an unsupported code_challenge_method',
    specReferences: [SpecReferences.OAUTH_2_1_AUTHORIZATION_ERROR_RESPONSE]
  },
  'authorization-request-pkce-unsupported-method-error-description': {
    name: 'PkceUnsupportedMethodErrorDescription',
    description:
      'Error response for an unsupported code_challenge_method explains the problem via error_description or error_uri',
    specReferences: [SpecReferences.OAUTH_2_1_AUTHORIZATION_ERROR_RESPONSE]
  }
} satisfies Record<
  string,
  {
    name: string;
    description: string;
    specReferences: SpecReference[];
  }
>;

type NegativePkceCheckId = keyof typeof CHECK_DEFS;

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
  return (Object.keys(CHECK_DEFS) as NegativePkceCheckId[]).map((id) =>
    check(id, status, { errorMessage })
  );
}

/** Report negative checks whose prerequisite authorization callback is missing. */
export function negativePkceChecksUntestable(
  reason: string
): ConformanceCheck[] {
  return (Object.keys(CHECK_DEFS) as NegativePkceCheckId[]).map((id) => {
    const def = CHECK_DEFS[id];
    return untestableCheck(
      id,
      def.name,
      def.description,
      reason,
      def.specReferences,
      id === 'authorization-request-pkce-unsupported-method-error-description'
        ? 'WARNING'
        : 'FAILURE'
    );
  });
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
      check(
        'authorization-request-pkce-missing-code-challenge-rejected',
        'FAILURE',
        {
          errorMessage: message(error),
          details: { authorizationRequest: authorizationRequest.url }
        }
      )
    );
    return;
  }

  const evidence = describe(authorizationRequest, response);

  if (response.responseErrors.length > 0) {
    checks.push(
      check(
        'authorization-request-pkce-missing-code-challenge-rejected',
        'FAILURE',
        {
          errorMessage: response.responseErrors.join(', '),
          details: evidence
        }
      )
    );
    return;
  }
  if (response.codeIssued) {
    checks.push(
      check(
        'authorization-request-pkce-missing-code-challenge-rejected',
        'FAILURE',
        {
          errorMessage:
            'Authorization server issued an authorization code for request without code_challenge',
          details: evidence
        }
      )
    );
    return;
  }
  if (response.error !== null) {
    checks.push(
      check(
        'authorization-request-pkce-missing-code-challenge-rejected',
        'SUCCESS',
        { details: evidence }
      )
    );
    return;
  }
  checks.push(
    check(
      'authorization-request-pkce-missing-code-challenge-rejected',
      'FAILURE',
      {
        errorMessage:
          'Authorization server redirected without an error parameter for a request without code_challenge',
        details: evidence
      }
    )
  );
}

// ----- checks 2 + 3: unsupported code_challenge_method -----
async function checkUnsupportedMethod(
  metadata: Record<string, any>,
  options: AuthorizationServerOptions,
  checks: ConformanceCheck[]
): Promise<void> {
  // Well-formed code_challenge, so the unsupported method is the only defect.
  // No code_verifier is kept: this request must never reach the token endpoint.
  const authorizationRequest = buildAuthorizationRequest(metadata, options, {
    code_challenge: randomBytes(32).toString('base64url'),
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
    checks.push(
      check(
        'authorization-request-pkce-unsupported-method-invalid-request',
        'FAILURE',
        failure
      )
    );
    // Set requirements at the SHOULD level to WARNING.
    checks.push(
      check(
        'authorization-request-pkce-unsupported-method-error-description',
        'WARNING',
        failure
      )
    );
    return;
  }

  const evidence = describe(authorizationRequest, response);

  // Check 2: a valid error response with error=invalid_request.
  if (response.responseErrors.length > 0) {
    checks.push(
      check(
        'authorization-request-pkce-unsupported-method-invalid-request',
        'FAILURE',
        {
          errorMessage: response.responseErrors.join(', '),
          details: evidence
        }
      )
    );
  } else if (response.codeIssued) {
    checks.push(
      check(
        'authorization-request-pkce-unsupported-method-invalid-request',
        'FAILURE',
        {
          errorMessage:
            'Authorization server issued an authorization code for an unsupported code_challenge_method',
          details: evidence
        }
      )
    );
  } else if (response.error === 'invalid_request') {
    checks.push(
      check(
        'authorization-request-pkce-unsupported-method-invalid-request',
        'SUCCESS',
        { details: evidence }
      )
    );
  } else {
    checks.push(
      check(
        'authorization-request-pkce-unsupported-method-invalid-request',
        'FAILURE',
        {
          errorMessage:
            response.error !== null
              ? `Expected error=invalid_request for an unsupported code_challenge_method, got error=${response.error}`
              : 'Authorization server redirected without an error parameter for an unsupported code_challenge_method',
          details: evidence
        }
      )
    );
  }

  // Check 3: contain error_description or error_uri.
  const explained =
    (response.errorDescription !== null && response.errorDescription !== '') ||
    (response.errorUri !== null && response.errorUri !== '');
  checks.push(
    check(
      'authorization-request-pkce-unsupported-method-error-description',
      explained ? 'SUCCESS' : 'WARNING',
      {
        errorMessage: explained
          ? undefined
          : response.error === null
            ? 'Authorization server returned no error response for an unsupported code_challenge_method, so there is no error_description or error_uri to check'
            : 'Error response for an unsupported code_challenge_method carries neither error_description nor error_uri',
        details: evidence
      }
    )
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
  const { redirectErrors, stateError, issuerError } =
    validateAuthorizationResponse(
      url,
      authorizationRequest.state,
      metadata,
      options
    );
  const responseErrors = [...redirectErrors];

  for (const name of ['error', 'code', 'state', 'iss']) {
    if (url.searchParams.getAll(name).length > 1) {
      responseErrors.push(`The ${name} parameter appears more than once`);
    }
  }

  // The state sent in the authorization request MUST come back unchanged,
  // in error responses as well as success responses.
  if (stateError) {
    responseErrors.push(stateError);
  }

  if (issuerError) {
    responseErrors.push(issuerError);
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
  id: NegativePkceCheckId,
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
