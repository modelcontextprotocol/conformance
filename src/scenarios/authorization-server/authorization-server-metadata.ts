/**
 * Authorization server metadata endpoint test scenarios for MCP authorization servers
 */
import { AuthorizationServerOptions } from '../../schemas';
import {
  CheckStatus,
  ClientScenarioForAuthorizationServer,
  ConformanceCheck
} from '../../types';
import { request } from 'undici';
import { SpecReferences } from '../authorization-server/auth/spec-references';
import { SpecReferences as ClientSpecReferences } from '../client/auth/spec-references';

type Status = 'SUCCESS' | 'FAILURE';

export class AuthorizationServerMetadataEndpointScenario implements ClientScenarioForAuthorizationServer {
  name = 'authorization-server-metadata-endpoint';
  readonly source = { introducedIn: '2025-03-26' } as const;
  description = `Test authorization server metadata endpoint.

**Authorization Server Implementation Requirements:**

**Endpoint**: \`authorization server metadata\`

**Requirements**:
- HTTP response status code MUST be 200 OK
- Content-Type header MUST be application/json
- Return a JSON response including issuer, authorization_endpoint, token_endpoint and response_types_supported
- The issuer value MUST match the URI obtained by removing the well-known URI string from the authorization server metadata URI.
- (2025-11-25+) SHOULD include client_id_metadata_document_supported=true (Client ID Metadata Document support)
- (2025-06-18+) All authorization server endpoints MUST be served over HTTPS: the issuer and every endpoint URL listed in the metadata MUST use the https scheme`;

  async run(
    options: AuthorizationServerOptions,
    _details: Record<string, unknown>
  ): Promise<ConformanceCheck[]> {
    let status: Status = 'SUCCESS';
    let errorMessage: string | undefined;
    let details: any;
    let response: any | null = null;
    let body: Record<string, any> | undefined;
    try {
      const wellKnownUrls = this.createWellKnownUrl(options.url);

      for (const url of wellKnownUrls) {
        try {
          const checkResponse = await request(url, { method: 'GET' });
          if (checkResponse.statusCode === 200) {
            response = checkResponse;
            break;
          }
        } catch {
          // Ignore the error and proceed to the next loop.
        }
      }

      if (!response) {
        throw new Error(
          'All authorization server metadata endpoints returned invalid status code.'
        );
      }

      this.validateContentType(response.headers['content-type']);

      body = await this.parseJson(response);
      const errors: string[] = [];
      this.validateMetadataBody(body, options.url, errors);

      if (errors.length > 0) {
        status = 'FAILURE';
        errorMessage = errors.join(', ');
      }

      details = {
        contentType: response.headers['content-type'],
        body
      };
    } catch (error) {
      status = 'FAILURE';
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    const checks: ConformanceCheck[] = [
      {
        id: 'authorization-server-metadata',
        name: 'AuthorizationServerMetadata',
        description: 'Valid authorization server metadata response',
        status,
        timestamp: new Date().toISOString(),
        errorMessage,
        specReferences: [SpecReferences.MCP_AUTH_DISCOVERY],
        ...(details ? { details } : {})
      }
    ];

    if (body) {
      const cimdSupported = body.client_id_metadata_document_supported;
      const cimdStatus: CheckStatus =
        cimdSupported === true ? 'SUCCESS' : 'WARNING';
      const cimdErrorMessage =
        cimdSupported === true
          ? undefined
          : cimdSupported === undefined
            ? 'Authorization server metadata does not include "client_id_metadata_document_supported"'
            : `Expected "client_id_metadata_document_supported" to be true, got ${JSON.stringify(cimdSupported)}`;

      checks.push({
        id: 'authorization-server-metadata-cimd',
        name: 'AuthorizationServerMetadataCIMD',
        description:
          'Authorization server metadata includes client_id_metadata_document_supported=true (Client ID Metadata Document support)',
        status: cimdStatus,
        source: { introducedIn: '2025-11-25' } as const,
        timestamp: new Date().toISOString(),
        errorMessage: cimdErrorMessage,
        specReferences: [
          ClientSpecReferences.MCP_CLIENT_ID_METADATA_DOCUMENTS,
          ClientSpecReferences.IETF_CIMD
        ],
        details: {
          client_id_metadata_document_supported: cimdSupported
        }
      });

      checks.push(this.endpointsHttpsCheck(body));
    }

    return checks;
  }

  /**
   * Communication Security: "All authorization server endpoints MUST be
   * served over HTTPS" (present since 2025-06-18; unlike redirect URIs,
   * authorization server endpoints get no localhost exception). Covers the
   * issuer (RFC 8414 section 2 defines it as an https URL) and every endpoint URL
   * the metadata document lists, including optional ones such as jwks_uri
   * and userinfo_endpoint: if the document lists an endpoint, a client may
   * call it. A listed value that is not a parseable absolute URL fails.
   * Local test setups (e.g. Keycloak on http://localhost) baseline this
   * check id via a check-level expected-failure entry.
   */
  private endpointsHttpsCheck(body: Record<string, any>): ConformanceCheck {
    const requiredFields = [
      'issuer',
      'authorization_endpoint',
      'token_endpoint'
    ];
    const optionalFields = [
      'registration_endpoint',
      'jwks_uri',
      'revocation_endpoint',
      'introspection_endpoint',
      'pushed_authorization_request_endpoint',
      'userinfo_endpoint'
    ];

    const endpoints: Record<string, unknown> = {};
    const violations: string[] = [];
    let loopbackHttp = false;

    for (const field of [...requiredFields, ...optionalFields]) {
      const value = body[field];
      if (value === undefined) {
        if (requiredFields.includes(field)) {
          violations.push(`"${field}" is missing`);
        }
        continue;
      }
      endpoints[field] = value;

      let url: URL | undefined;
      if (typeof value === 'string') {
        try {
          url = new URL(value);
        } catch {
          url = undefined;
        }
      }
      if (!url) {
        violations.push(
          `"${field}" is not a valid absolute URL: ${JSON.stringify(value)}`
        );
        continue;
      }
      if (url.protocol !== 'https:') {
        if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
          loopbackHttp = true;
        }
        violations.push(
          `"${field}" does not use https: ${JSON.stringify(value)}`
        );
      }
    }

    const status: CheckStatus = violations.length === 0 ? 'SUCCESS' : 'FAILURE';
    const errorMessage =
      violations.length === 0
        ? undefined
        : `Authorization server metadata lists endpoint URL(s) that do not use https: ${violations.join('; ')}` +
          (loopbackHttp
            ? '. http on a loopback host still fails this check (the localhost exception applies to redirect URIs, not authorization server endpoints); if this is a local test setup, baseline the authorization-server-endpoints-https check'
            : '');

    return {
      id: 'authorization-server-endpoints-https',
      name: 'AuthorizationServerEndpointsHttps',
      description:
        'All authorization server endpoints listed in the metadata (including the issuer) use https',
      status,
      source: { introducedIn: '2025-06-18' } as const,
      timestamp: new Date().toISOString(),
      errorMessage,
      specReferences: [
        SpecReferences.MCP_AUTH_COMMUNICATION_SECURITY,
        SpecReferences.RFC_8414_AS_METADATA
      ],
      details: { endpoints, violations }
    };
  }

  private createWellKnownUrl(serverUrl: string): string[] {
    const base = new URL(serverUrl);
    const origin = base.origin;
    const path = base.pathname.replace(/\/$/, '');

    const urls = new Set<string>();
    urls.add(`${origin}/.well-known/oauth-authorization-server${path}`);
    urls.add(`${origin}/.well-known/openid-configuration${path}`);
    urls.add(`${origin}${path}/.well-known/openid-configuration`);

    return Array.from(urls);
  }

  private validateContentType(contentType?: string | string[]): void {
    const valid =
      typeof contentType === 'string' &&
      contentType.toLowerCase().includes('application/json');

    if (!valid) {
      throw new Error(`Invalid Content-Type: ${contentType ?? '(missing)'}`);
    }
  }

  private async parseJson(response: any): Promise<Record<string, any>> {
    const body = await response.body.json();
    if (typeof body !== 'object' || body === null) {
      throw new Error('Response body is not an object');
    }
    return body;
  }

  private validateMetadataBody(
    body: Record<string, any>,
    serverUrl: string,
    errors: string[]
  ): void {
    this.assertString(
      body.authorization_endpoint,
      'authorization_endpoint',
      errors
    );
    this.assertString(body.token_endpoint, 'token_endpoint', errors);

    if (
      !Array.isArray(body.response_types_supported) ||
      !body.response_types_supported.includes('code')
    ) {
      errors.push(
        'Response body does not include valid "response_types_supported" claim'
      );
    }

    if (
      !Array.isArray(body.code_challenge_methods_supported) ||
      !body.code_challenge_methods_supported.includes('S256')
    ) {
      errors.push(
        'Response body does not include valid "code_challenge_methods_supported" claim'
      );
    }

    if (body.issuer !== serverUrl) {
      errors.push(`Invalid issuer: ${body.issuer ?? '(missing)'}`);
    }
  }

  private assertString(value: unknown, name: string, errors: string[]): void {
    if (typeof value !== 'string' || value.length === 0) {
      errors.push(`Response body does not include valid "${name}" claim`);
    }
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}
