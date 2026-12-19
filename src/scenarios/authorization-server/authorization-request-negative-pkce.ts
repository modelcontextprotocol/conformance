/**
 * Negative PKCE authorization request scenario for MCP authorization servers.
 */
import {
  CheckStatus,
  ClientScenarioForAuthorizationServer,
  ConformanceCheck,
  SpecReference
} from '../../types';
import { AuthorizationServerOptions } from '../../schemas';
import { createHash, randomBytes } from 'crypto';
import { startCallbackServer } from './auth/helpers/createCallbackServer';
import { SpecReferences } from './auth/spec-references';

const REDIRECT_URI_ORIGIN = 'http://127.0.0.1';
const REDIRECT_URI_PATH = '/callback';

const UNSUPPORTED_CODE_CHALLENGE_METHOD = 'x-conformance-unsupported';
const MISSING_CHALLENGE_ID =
  'authorization-request-pkce-missing-code-challenge-rejected';
const UNSUPPORTED_METHOD_ID =
  'authorization-request-pkce-unsupported-method-invalid-request';
const ERROR_DETAIL_ID =
  'authorization-request-pkce-unsupported-method-error-description';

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

/** An authorization request together with the state it carries. */
interface AuthorizationRequest {
  url: string;
  state: string;
}

/** The authorization response delivered to the redirect_uri. */
interface AuthorizationResponse {
  responseUrl: string;
  error: string | null;
  errorDescription: string | null;
  errorUri: string | null;
  codeIssued: boolean;
  responseErrors: string[];
}

export class AuthorizationRequestNegativePkceScenario implements ClientScenarioForAuthorizationServer {
  name = 'authorization-request-negative-pkce';
  readonly source = { introducedIn: '2025-03-26' } as const;
  description = `Test that the authorization server rejects authorization requests with missing or unsupported PKCE parameters.

**Authorization Server Implementation Requirements:**

**Endpoint**: \`authorization endpoint\`

**Requirements**:
- The authorization server MUST reject an authorization request without \`code_challenge\` from a confidential client (OAuth 2.1 §4.1.1, §7.5.2)
- The authorization server MUST return \`error=invalid_request\` when the requested \`code_challenge_method\` is unsupported (OAuth 2.1 §4.1.2.1)
- The error response for an unsupported \`code_challenge_method\` SHOULD explain the problem via \`error_description\` or \`error_uri\` (OAuth 2.1 §4.1.2.1)`;

  async run(
    options: AuthorizationServerOptions,
    details: Record<string, unknown>
  ): Promise<ConformanceCheck[]> {
    const allIds = [
      MISSING_CHALLENGE_ID,
      UNSUPPORTED_METHOD_ID,
      ERROR_DETAIL_ID
    ];

    if (!options.clientId) {
      return allIds.map((id) =>
        this.skipped(
          id,
          'requires the client_id of a registered client (pass --client-id)'
        )
      );
    }

    const resultMetadata = details[
      'authorization-server-metadata-endpoint'
    ] as { body?: Record<string, any> };
    if (!resultMetadata?.body) {
      return allIds.map((id) =>
        this.check(id, 'FAILURE', {
          errorMessage: 'Invalid authorization server metadata'
        })
      );
    }
    const metadata = resultMetadata.body;
    if (!metadata?.authorization_endpoint) {
      return allIds.map((id) =>
        this.check(id, 'FAILURE', {
          errorMessage: 'Unable to obtain authorization endpoint from metadata'
        })
      );
    }

    const checks: ConformanceCheck[] = [];
    await this.checkMissingCodeChallenge(metadata, options, checks);
    await this.checkUnsupportedMethod(metadata, options, checks);
    return checks;
  }

  // ----- check 1: missing code_challenge -----
  private async checkMissingCodeChallenge(
    metadata: Record<string, any>,
    options: AuthorizationServerOptions,
    checks: ConformanceCheck[]
  ): Promise<void> {
    const authorizationRequest = this.buildAuthorizationRequest(
      metadata,
      options,
      {}
    );
    let response: AuthorizationResponse;
    try {
      response = await this.performAuthorizationRequest(
        authorizationRequest,
        metadata,
        options,
        'without code_challenge'
      );
    } catch (error) {
      checks.push(
        this.check(MISSING_CHALLENGE_ID, 'FAILURE', {
          errorMessage: this.message(error),
          details: { authorizationRequest: authorizationRequest.url }
        })
      );
      return;
    }

    const evidence = this.describe(authorizationRequest, response);

    if (response.responseErrors.length > 0) {
      checks.push(
        this.check(MISSING_CHALLENGE_ID, 'FAILURE', {
          errorMessage: response.responseErrors.join(', '),
          details: evidence
        })
      );
      return;
    }
    if (response.codeIssued) {
      checks.push(
        this.check(MISSING_CHALLENGE_ID, 'FAILURE', {
          errorMessage:
            'Authorization server issued an authorization code for request without code_challenge',
          details: evidence
        })
      );
      return;
    }
    if (response.error !== null) {
      checks.push(
        this.check(MISSING_CHALLENGE_ID, 'SUCCESS', { details: evidence })
      );
      return;
    }
    checks.push(
      this.check(MISSING_CHALLENGE_ID, 'FAILURE', {
        errorMessage:
          'Authorization server redirected without an error parameter for a confidential-client request without code_challenge',
        details: evidence
      })
    );
  }

  // ----- checks 2 + 3: unsupported code_challenge_method -----
  private async checkUnsupportedMethod(
    metadata: Record<string, any>,
    options: AuthorizationServerOptions,
    checks: ConformanceCheck[]
  ): Promise<void> {
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const authorizationRequest = this.buildAuthorizationRequest(
      metadata,
      options,
      {
        code_challenge: codeChallenge,
        code_challenge_method: UNSUPPORTED_CODE_CHALLENGE_METHOD
      }
    );

    let response: AuthorizationResponse;
    try {
      response = await this.performAuthorizationRequest(
        authorizationRequest,
        metadata,
        options,
        `with code_challenge_method=${UNSUPPORTED_CODE_CHALLENGE_METHOD}`
      );
    } catch (error) {
      const failure = {
        errorMessage: this.message(error),
        details: { authorizationRequest: authorizationRequest.url }
      };
      checks.push(this.check(UNSUPPORTED_METHOD_ID, 'FAILURE', failure));
      // Set requirements at the SHOULD level to WARNING.
      checks.push(this.check(ERROR_DETAIL_ID, 'WARNING', failure));
      return;
    }

    const evidence = this.describe(authorizationRequest, response);

    // Check 2: a valid error response with error=invalid_request.
    if (response.responseErrors.length > 0) {
      checks.push(
        this.check(UNSUPPORTED_METHOD_ID, 'FAILURE', {
          errorMessage: response.responseErrors.join(', '),
          details: evidence
        })
      );
    } else if (response.codeIssued) {
      checks.push(
        this.check(UNSUPPORTED_METHOD_ID, 'FAILURE', {
          errorMessage:
            'Authorization server issued an authorization code for an unsupported code_challenge_method',
          details: evidence
        })
      );
    } else if (response.error === 'invalid_request') {
      checks.push(
        this.check(UNSUPPORTED_METHOD_ID, 'SUCCESS', { details: evidence })
      );
    } else {
      checks.push(
        this.check(UNSUPPORTED_METHOD_ID, 'FAILURE', {
          errorMessage:
            response.error !== null
              ? `Expected error=invalid_request for an unsupported code_challenge_method, got error=${response.error}`
              : 'Authorization server redirected without an error parameter for an unsupported code_challenge_method',
          details: evidence
        })
      );
    }

    // Check 3: the error response explains itself.
    const explained =
      (response.errorDescription !== null &&
        response.errorDescription !== '') ||
      (response.errorUri !== null && response.errorUri !== '');
    checks.push(
      this.check(ERROR_DETAIL_ID, explained ? 'SUCCESS' : 'WARNING', {
        errorMessage: explained
          ? undefined
          : 'Error response for an unsupported code_challenge_method carries neither error_description nor error_uri',
        details: evidence
      })
    );
  }

  private redirectUri(options: AuthorizationServerOptions): string {
    return `${REDIRECT_URI_ORIGIN}:${options.port}${REDIRECT_URI_PATH}`;
  }

  private buildAuthorizationRequest(
    metadata: Record<string, any>,
    options: AuthorizationServerOptions,
    pkceParams: { code_challenge?: string; code_challenge_method?: string }
  ): AuthorizationRequest {
    const state = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: options.clientId!,
      state,
      redirect_uri: this.redirectUri(options),
      ...pkceParams
    });
    if (options.resource) {
      params.set('resource', options.resource);
    }
    return {
      url: `${metadata.authorization_endpoint}?${params.toString()}`,
      state
    };
  }

  /**
   * Have the user open the authorization request in a browser, then wait for
   * the authorization server to redirect the user agent back to the
   * redirect_uri, and validate the request that arrives there.
   */
  private async performAuthorizationRequest(
    authorizationRequest: AuthorizationRequest,
    metadata: Record<string, any>,
    options: AuthorizationServerOptions,
    label: string
  ): Promise<AuthorizationResponse> {
    const callback = startCallbackServer(options.port);
    try {
      console.log(
        `Ensure ${this.redirectUri(options)} is registered as a redirect URI for client '${options.clientId}'.`
      );
      console.log(
        `Access the following URL in your browser and complete the authentication process. This authorization request is sent ${label} on purpose; the authorization server is expected to redirect back with an error.`
      );
      console.log(authorizationRequest.url);
      console.log('');
      console.log('Waiting up to 5 minutes for the authorization callback...');

      const responseUrl = await callback.waitForCallback(300_000);
      return this.parseAuthorizationResponse(
        responseUrl,
        authorizationRequest,
        metadata,
        options
      );
    } finally {
      callback.close();
    }
  }

  /**
   * Parse and validate the request the authorization server sent to the
   * redirect_uri (OAuth 2.1 §4.1.2, §4.1.2.1; RFC 9207 for iss).
   */
  private parseAuthorizationResponse(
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
  private describe(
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
  private check(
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

  private skipped(id: string, reason: string): ConformanceCheck {
    return this.check(id, 'SKIPPED', { errorMessage: reason });
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
