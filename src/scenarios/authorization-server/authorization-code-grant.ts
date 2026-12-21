/**
 * Authorization code grant test scenarios for MCP authorization servers
 */
import {
  ClientScenarioForAuthorizationServer,
  ConformanceCheck
} from '../../types';
import { request } from 'undici';
import { createHash, randomBytes } from 'crypto';
import { AuthorizationServerOptions } from '../../schemas';
import { SpecReferences } from './auth/spec-references';
import {
  REDIRECT_URI_ORIGIN,
  REDIRECT_URI_PATH,
  buildAuthorizationRequest,
  redirectUri,
  waitForAuthorizationResponse
} from './auth/helpers/authorizationRequest';
import {
  negativePkceChecksWithStatus,
  runNegativePkceChecks
} from './authorization-code-grant/negative-pkce';

type TokenAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

const REDACTED_KEYS = ['access_token', 'refresh_token', 'id_token'] as const;

/**
 * Mask live token material so it never lands in checks.json. Keep a short
 * prefix/suffix so the value can still be correlated against AS logs.
 * Tokens shorter than 16 chars are fully redacted.
 */
function redactTokens(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body };
  for (const key of REDACTED_KEYS) {
    const value = out[key];
    if (typeof value === 'string') {
      out[key] =
        value.length < 16
          ? `[redacted, len=${value.length}]`
          : `${value.slice(0, 4)}…${value.slice(-4)} (len=${value.length})`;
    }
  }
  return out;
}

export class AuthorizationCodeGrantScenario implements ClientScenarioForAuthorizationServer {
  name = 'authorization-code-grant';
  readonly source = { introducedIn: '2025-03-26' } as const;
  description = `Test authorization code grant.
**Authorization Server Implementation Requirements:**

**Endpoint**: \`authorization endpoint\`, \`token endpoint\`

**Requirements**:
- The URI in the authorization response MUST match the redirect_uri parameter in the authorization request
- The code parameter MUST be present in the authorization response query parameters
- The code parameter MUST have a value
- The state parameter in the authorization response MUST match the state parameter in the authorization request query parameters if the state parameter is present in the authorization request query parameters
- The iss parameter in the authorization response MUST match the issuer claim of authorization server metadata if the iss parameter is present in the authorization response query parameters
- The code, state and iss parameters MUST NOT appear more than once
- The error parameter MUST NOT be present in the authorization response query parameters
- HTTP response status code of token response MUST be 200 OK
- Content-Type header of token response MUST be application/json
- Cache-Control header of token response MUST be no-store
- Token response MUST return a JSON response including access_token and token_type
- The authorization server MUST reject an authorization request without \`code_challenge\` from a confidential client (OAuth 2.1 §4.1.1, §7.5.2)
- The authorization server MUST return \`error=invalid_request\` when the requested \`code_challenge_method\` is unsupported (OAuth 2.1 §4.1.2.1)
- The error response for an unsupported \`code_challenge_method\` SHOULD explain the problem via \`error_description\` or \`error_uri\` (OAuth 2.1 §4.1.2.1)`;

  async run(
    options: AuthorizationServerOptions,
    details: Record<string, unknown>
  ): Promise<ConformanceCheck[]> {
    // Prerequisites shared by every check group of this scenario.
    if (!options.clientId) {
      return [
        this.skippedCheck('authorization-code-grant requires --client-id'),
        ...negativePkceChecksWithStatus(
          'SKIPPED',
          'requires the client_id of a registered client (pass --client-id)'
        )
      ];
    }

    const resultMetadata = details[
      'authorization-server-metadata-endpoint'
    ] as {
      body?: Record<string, any>;
    };
    const metadata = resultMetadata?.body;
    if (!metadata) {
      return [
        this.failureCheck('Invalid authorization server metadata'),
        ...negativePkceChecksWithStatus(
          'FAILURE',
          'Invalid authorization server metadata'
        )
      ];
    }
    if (!metadata.authorization_endpoint) {
      return [
        this.failureCheck(
          'Unable to obtain authorization endpoint from metadata'
        ),
        ...negativePkceChecksWithStatus(
          'FAILURE',
          'Unable to obtain authorization endpoint from metadata'
        )
      ];
    }

    // The check groups are independent: a failing happy path must not hide
    // the result of the negative checks, and vice versa.
    return [
      await this.runAuthorizationCodeGrant(metadata, options),
      ...(await runNegativePkceChecks(metadata, options))
    ];
  }

  // ----- happy path: authorization request -> code -> token -----
  private async runAuthorizationCodeGrant(
    metadata: Record<string, any>,
    options: AuthorizationServerOptions
  ): Promise<ConformanceCheck> {
    try {
      // Decide how we'll authenticate to the token endpoint *before*
      // binding a port and asking the user to open a browser.
      const authMethod = this.selectTokenAuthMethod(metadata, options);
      if (authMethod === null) {
        return this.skippedCheck(
          'Server does not support client_secret_post, client_secret_basic, or none auth methods'
        );
      }

      const codeVerifier = randomBytes(32).toString('base64url');
      const authorizationRequest = buildAuthorizationRequest(
        metadata,
        options,
        {
          code_challenge: createHash('sha256')
            .update(codeVerifier)
            .digest('base64url'),
          code_challenge_method: 'S256'
        }
      );

      const authorizationResponseUrl = await waitForAuthorizationResponse(
        authorizationRequest,
        options
      );

      const errors: string[] = [];
      const code = this.validateAuthorizationResponse(
        authorizationResponseUrl,
        authorizationRequest.state,
        metadata,
        options,
        errors
      );

      const tokenResponse = await this.requestToken(
        metadata,
        options,
        code,
        codeVerifier,
        authMethod
      );
      this.validateTokenResponse(tokenResponse, errors);

      if (errors.length > 0) {
        return this.failureCheck(errors.join(', '));
      }

      return this.successCheck({
        authorizationRequest: authorizationRequest.url,
        authorizationResponseUrl,
        body: redactTokens(tokenResponse.body)
      });
    } catch (error) {
      return this.failureCheck(error);
    }
  }

  private validateAuthorizationResponse(
    responseUrl: string,
    expectedState: string,
    metadata: any,
    options: AuthorizationServerOptions,
    errors: string[]
  ): string {
    const url = new URL(responseUrl);

    // RFC 6749 §4.1.2.1: an error response and a code response are mutually
    // exclusive. Surface the AS-reported error before any other validation.
    if (url.searchParams.has('error')) {
      const error = url.searchParams.get('error');
      const desc = url.searchParams.get('error_description');
      throw new Error(`Authorization error: ${error} ${desc ?? ''}`.trim());
    }

    if (url.origin !== REDIRECT_URI_ORIGIN + ':' + options.port) {
      errors.push(`Invalid origin of redirect URL: ${url.origin}`);
    }
    if (url.pathname !== REDIRECT_URI_PATH) {
      errors.push(`Invalid path of redirect URL: ${url.pathname}`);
    }

    // CSRF binding: state mismatch is fatal — never proceed to token
    // exchange with an unbound authorization response.
    const state = url.searchParams.getAll('state');
    if (state.length !== 1 || state[0] !== expectedState) {
      throw new Error(
        `Invalid state parameter: ${state.join(',') || 'missing'}`
      );
    }

    const code = url.searchParams.getAll('code');
    if (code.length !== 1 || code[0] === '') {
      throw new Error(`Invalid code parameter: ${code.join(',') || 'missing'}`);
    }

    const iss = url.searchParams.getAll('iss');
    if (iss.length > 0) {
      if (iss.length !== 1 || iss[0] !== metadata.issuer) {
        errors.push(`Invalid iss parameter: ${iss}`);
      }
    }

    return code[0];
  }

  private selectTokenAuthMethod(
    metadata: any,
    options: AuthorizationServerOptions
  ): TokenAuthMethod | null {
    // RFC 8414 §2: omitted token_endpoint_auth_methods_supported means
    // the default is "client_secret_basic".
    const authMethods: string[] =
      metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];

    if (!options.clientSecret || authMethods.includes('none')) {
      return 'none';
    }
    if (authMethods.includes('client_secret_post')) {
      return 'client_secret_post';
    }
    if (authMethods.includes('client_secret_basic')) {
      return 'client_secret_basic';
    }
    // client_secret_jwt / private_key_jwt / tls_client_auth are not yet
    // implemented; skip rather than fail.
    return null;
  }

  private async requestToken(
    metadata: any,
    options: AuthorizationServerOptions,
    code: string,
    codeVerifier: string,
    authMethod: TokenAuthMethod
  ): Promise<{ body: any; headers: any }> {
    if (!metadata?.token_endpoint) {
      throw new Error('Unable to obtain token endpoint from metadata');
    }

    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(options),
      code_verifier: codeVerifier
    });
    if (options.resource) {
      params.set('resource', options.resource);
    }
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded'
    };

    if (authMethod === 'none') {
      // Public client (PKCE-only). RFC 6749 §3.2.1: client_id in the body.
      params.set('client_id', options.clientId!);
    } else if (authMethod === 'client_secret_post') {
      params.set('client_id', options.clientId!);
      params.set('client_secret', options.clientSecret!);
    } else {
      // RFC 6749 §2.3.1: form-urlencode each component before base64.
      const credentials = Buffer.from(
        `${encodeURIComponent(options.clientId!)}:${encodeURIComponent(options.clientSecret!)}`
      ).toString('base64');
      headers.authorization = `Basic ${credentials}`;
    }

    const response = await request(metadata.token_endpoint, {
      method: 'POST',
      headers,
      body: params.toString()
    });

    if (response.statusCode !== 200) {
      throw new Error(`Invalid status code: ${response.statusCode}`);
    }

    const body = await response.body.json();
    return { body, headers: response.headers };
  }

  private validateTokenResponse(
    response: {
      body: any;
      headers: any;
    },
    errors: string[]
  ): void {
    const { body, headers } = response;

    this.assertHeader(
      headers['content-type'],
      'application/json',
      'Content-Type',
      errors
    );
    this.assertHeader(
      headers['cache-control'],
      'no-store',
      'Cache-Control',
      errors
    );

    if (typeof body !== 'object' || body === null) {
      throw new Error('Token response body is not an object');
    }

    if (typeof body.access_token !== 'string') {
      errors.push('Missing access_token');
    }

    if (typeof body.token_type !== 'string') {
      errors.push('Missing token_type');
    }
  }

  private assertHeader(
    value: unknown,
    expected: string,
    name: string,
    errors: string[]
  ): void {
    if (typeof value !== 'string' || !value.toLowerCase().includes(expected)) {
      errors.push(`Invalid ${name}: ${value ?? '(missing)'}`);
    }
  }

  private successCheck(details: any): ConformanceCheck {
    return {
      id: 'authorization-code-grant',
      name: 'AuthorizationCodeGrant',
      description: 'Valid authorization code grant',
      status: 'SUCCESS',
      timestamp: new Date().toISOString(),
      specReferences: [SpecReferences.OAUTH_2_1_AUTHORIZATION_CODE_GRANT],
      details
    };
  }

  private failureCheck(error: unknown): ConformanceCheck {
    return {
      id: 'authorization-code-grant',
      name: 'AuthorizationCodeGrant',
      description: 'Valid authorization code grant',
      status: 'FAILURE',
      timestamp: new Date().toISOString(),
      errorMessage: error instanceof Error ? error.message : String(error),
      specReferences: [SpecReferences.OAUTH_2_1_AUTHORIZATION_CODE_GRANT]
    };
  }

  private skippedCheck(reason: string): ConformanceCheck {
    return {
      id: 'authorization-code-grant',
      name: 'AuthorizationCodeGrant',
      description: 'Valid authorization code grant',
      status: 'SKIPPED',
      timestamp: new Date().toISOString(),
      errorMessage: reason,
      specReferences: [SpecReferences.OAUTH_2_1_AUTHORIZATION_CODE_GRANT]
    };
  }
}
