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
    }

    // Emitted even when the metadata check above failed early: it reads the
    // discovery documents itself, not the first metadata response.
    checks.push(await this.checkOpenIdConfigurationPkce(options.url));

    return checks;
  }

  /**
   * MCP "Authorization Code Protection" (2025-11-25, and the authorization
   * security considerations page in 2026-07-28): an authorization server
   * providing OpenID Connect Discovery 1.0 MUST include
   * code_challenge_methods_supported in that discovery document. The metadata
   * check above stops at the first well-known URL that answers, so when RFC
   * 8414 metadata is served the discovery document would otherwise never be
   * examined (issue #612).
   *
   * A URL serves a discovery document when it returns 200 with a JSON object
   * that has an issuer member. A served document FAILS if its issuer does not
   * match the server URL (OpenID Connect Discovery 1.0 section 4.3) or if
   * code_challenge_methods_supported is not an array. Only presence is
   * required here, not S256. OpenID Connect Discovery is optional when RFC
   * 8414 metadata is served, so when no URL serves a document the check is
   * SKIPPED, with what each URL returned in details.
   */
  private async checkOpenIdConfigurationPkce(
    serverUrl: string
  ): Promise<ConformanceCheck> {
    const discoveryUrls = this.createWellKnownUrl(serverUrl).filter((url) =>
      url.includes('/.well-known/openid-configuration')
    );

    const checkedUrls: { url: string; result: string }[] = [];
    const errors: string[] = [];
    const documents: {
      url: string;
      issuer: unknown;
      code_challenge_methods_supported: unknown;
    }[] = [];

    for (const url of discoveryUrls) {
      let discoveryResponse: any;
      try {
        discoveryResponse = await request(url, { method: 'GET' });
      } catch (error) {
        checkedUrls.push({
          url,
          result: `request failed: ${error instanceof Error ? error.message : String(error)}`
        });
        continue;
      }
      if (discoveryResponse.statusCode !== 200) {
        checkedUrls.push({
          url,
          result: `status ${discoveryResponse.statusCode}`
        });
        continue;
      }

      let discoveryBody: unknown;
      try {
        discoveryBody = await discoveryResponse.body.json();
      } catch {
        discoveryBody = undefined;
      }
      if (
        typeof discoveryBody !== 'object' ||
        discoveryBody === null ||
        Array.isArray(discoveryBody)
      ) {
        checkedUrls.push({
          url,
          result: 'status 200, body is not a JSON object'
        });
        continue;
      }
      const doc = discoveryBody as Record<string, unknown>;
      if (!('issuer' in doc)) {
        checkedUrls.push({
          url,
          result: 'status 200, JSON object has no "issuer"'
        });
        continue;
      }

      checkedUrls.push({ url, result: 'status 200, discovery document' });
      documents.push({
        url,
        issuer: doc.issuer,
        code_challenge_methods_supported: doc.code_challenge_methods_supported
      });
      if (doc.issuer !== serverUrl) {
        errors.push(
          `OpenID Connect Discovery document at ${url} has issuer ${JSON.stringify(doc.issuer)}, expected ${JSON.stringify(serverUrl)}`
        );
      }
      if (!Array.isArray(doc.code_challenge_methods_supported)) {
        errors.push(
          doc.code_challenge_methods_supported === undefined
            ? `OpenID Connect Discovery document at ${url} does not include "code_challenge_methods_supported"`
            : `OpenID Connect Discovery document at ${url} has "code_challenge_methods_supported" ${JSON.stringify(doc.code_challenge_methods_supported)}, expected an array`
        );
      }
    }

    const baseCheck = {
      id: 'openid-configuration-pkce',
      name: 'OpenIdConfigurationPkce',
      description:
        'OpenID Connect Discovery document, if served, includes code_challenge_methods_supported',
      source: { introducedIn: '2025-11-25' } as const,
      timestamp: new Date().toISOString(),
      specReferences: [
        SpecReferences.MCP_AUTH_CODE_PROTECTION,
        SpecReferences.MCP_AUTH_CODE_PROTECTION_2026_07_28
      ]
    };

    if (documents.length === 0) {
      return {
        ...baseCheck,
        status: 'SKIPPED',
        errorMessage:
          'No OpenID Connect Discovery document served; OpenID Connect Discovery is optional when RFC 8414 metadata is served',
        details: { checkedUrls }
      };
    }

    if (errors.length > 0) {
      return {
        ...baseCheck,
        status: 'FAILURE',
        errorMessage: errors.join(', '),
        details: { checkedUrls, documents }
      };
    }

    return {
      ...baseCheck,
      status: 'SUCCESS',
      details: { checkedUrls, documents }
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
