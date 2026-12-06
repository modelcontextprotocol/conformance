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
- (2025-11-25+) An OpenID Connect Discovery document, if served, MUST include code_challenge_methods_supported`;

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

      checks.push(await this.checkOpenIdConfigurationPkce(options.url));
    }

    return checks;
  }

  /**
   * MCP "Authorization Code Protection": an authorization server providing
   * OpenID Connect Discovery 1.0 MUST include code_challenge_methods_supported
   * in that discovery document. The metadata check above stops at the first
   * well-known URL that answers, so when RFC 8414 metadata is served the
   * discovery document would otherwise never be examined (issue #612).
   *
   * A URL counts as serving a discovery document when it returns 200 with a
   * JSON object whose issuer matches the server URL. OpenID Connect
   * Discovery is optional when RFC 8414 metadata is served, so when no
   * discovery document is served the check is SKIPPED rather than failed.
   */
  private async checkOpenIdConfigurationPkce(
    serverUrl: string
  ): Promise<ConformanceCheck> {
    const discoveryUrls = this.createWellKnownUrl(serverUrl).filter((url) =>
      url.includes('/.well-known/openid-configuration')
    );

    const documents: {
      url: string;
      code_challenge_methods_supported: unknown;
    }[] = [];

    for (const url of discoveryUrls) {
      try {
        const discoveryResponse = await request(url, { method: 'GET' });
        if (discoveryResponse.statusCode !== 200) {
          continue;
        }
        const discoveryBody = await this.parseJson(discoveryResponse);
        if (discoveryBody.issuer !== serverUrl) {
          continue;
        }
        documents.push({
          url,
          code_challenge_methods_supported:
            discoveryBody.code_challenge_methods_supported
        });
      } catch {
        // Not a served discovery document; proceed to the next URL.
      }
    }

    const baseCheck = {
      id: 'openid-configuration-pkce',
      name: 'OpenIdConfigurationPkce',
      description:
        'OpenID Connect Discovery document includes code_challenge_methods_supported',
      source: { introducedIn: '2025-11-25' } as const,
      timestamp: new Date().toISOString(),
      specReferences: [SpecReferences.MCP_AUTH_DISCOVERY]
    };

    if (documents.length === 0) {
      return {
        ...baseCheck,
        status: 'SKIPPED',
        errorMessage:
          'No OpenID Connect Discovery document served; OpenID Connect Discovery is optional when RFC 8414 metadata is served',
        details: { checkedUrls: discoveryUrls }
      };
    }

    const missing = documents.filter(
      (doc) => doc.code_challenge_methods_supported === undefined
    );

    if (missing.length > 0) {
      return {
        ...baseCheck,
        status: 'FAILURE',
        errorMessage: missing
          .map(
            (doc) =>
              `OpenID Connect Discovery document at ${doc.url} does not include "code_challenge_methods_supported"`
          )
          .join(', '),
        details: { documents }
      };
    }

    return {
      ...baseCheck,
      status: 'SUCCESS',
      details: { documents }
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
