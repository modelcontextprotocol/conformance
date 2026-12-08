/**
 * Authorization server CIMD client_id test scenario for MCP authorization
 * servers (issue #620).
 *
 * The MCP spec requires an authorization server that serves Client ID
 * Metadata Documents to validate that the fetched document's `client_id`
 * matches the URL it was fetched from (2025-11-25 and 2026-07-28,
 * "Client ID Metadata Documents"; draft-ietf-oauth-client-id-metadata-
 * document-00 §4.1). This scenario serves two documents from a small local
 * server — one valid, one whose `client_id` names the valid document's URL
 * — and runs the authorization flow against each. The check passes when the
 * AS completes the flow for the valid document but does not redirect with a
 * code for the mismatched one.
 *
 * The scenario is interactive, like authorization-code-grant: the operator
 * completes the login in a browser for each of the two authorization
 * requests. The document server records whether the AS fetched each
 * document, so a rejection after fetching can be told apart from a document
 * that was never fetched.
 *
 * Documents must be served at an `https` URL (draft §3: the client_id must
 * be an https URL), and the draft asks ASes to avoid fetching private or
 * loopback addresses — so pass --cimd-document-base-url with a publicly
 * reachable https URL fronted by a tunnel to the local document server,
 * or a http://127.0.0.1:<port> / http://localhost:<port> URL to bind the
 * document server directly to that port.
 */
import {
  ClientScenarioForAuthorizationServer,
  ConformanceCheck
} from '../../types';
import { startCallbackServer } from '../authorization-server/auth/helpers/createCallbackServer';
import {
  CimdDocument,
  startCimdDocumentServer
} from '../authorization-server/auth/helpers/createCimdDocumentServer';
import { createHash, randomBytes } from 'crypto';
import { AuthorizationServerOptions } from '../../schemas';
import { SpecReferences as ClientSpecReferences } from '../client/auth/spec-references';
import { untestableCheck } from '../untestable';

const REDIRECT_URI_ORIGIN = 'http://127.0.0.1';
const REDIRECT_URI_PATH = '/callback';

/** Local port for the document server when the base URL is not loopback. */
const DEFAULT_DOCUMENT_PORT = 3001;

const CHECK_ID = 'cimd-client-id-mismatch';

type CallbackOutcome =
  | { kind: 'code'; code: string; url: string }
  | { kind: 'error'; error: string; description?: string; url: string };

export class AuthorizationServerCimdScenario implements ClientScenarioForAuthorizationServer {
  private state = '';
  private codeVerifier = '';
  private codeChallenge = '';
  name = 'authorization-server-cimd';
  readonly source = { introducedIn: '2025-11-25' } as const;
  description = `Test that an authorization server rejects a client metadata document whose client_id does not match the URL it was fetched from.

**Authorization Server Implementation Requirements:**

**Endpoint**: \`authorization endpoint\`

**Requirements**:
- An authorization server that advertises client_id_metadata_document_supported MUST validate that the fetched document's client_id matches the URL exactly (draft-ietf-oauth-client-id-metadata-document-00 §4.1)
- The check is skipped when the server does not advertise client_id_metadata_document_supported (CIMD support is a SHOULD for authorization servers)
- Pass --cimd-document-base-url with a publicly reachable https URL (fronted by a tunnel to the local document server) or a http://127.0.0.1:<port> URL to bind the document server directly`;

  async run(
    options: AuthorizationServerOptions,
    details: Record<string, unknown>
  ): Promise<ConformanceCheck[]> {
    try {
      const resultMetadata = details[
        'authorization-server-metadata-endpoint'
      ] as { body?: Record<string, unknown> };
      if (!resultMetadata?.body) {
        throw new Error(
          'Invalid authorization server metadata: run the authorization-server-metadata-endpoint scenario first'
        );
      }
      const metadata = resultMetadata.body;

      if (metadata.client_id_metadata_document_supported !== true) {
        return [
          this.skippedCheck(
            'Authorization server does not advertise client_id_metadata_document_supported=true; CIMD support is a SHOULD'
          )
        ];
      }

      if (!options.cimdDocumentBaseUrl) {
        return [
          this.skippedCheck(
            'Requires --cimd-document-base-url: a publicly reachable https URL for the client metadata documents (fronted by a tunnel to the local document server), or a http://127.0.0.1:<port> URL to bind the document server directly'
          )
        ];
      }

      const { baseUrl, documentPort, pathPrefix } = this.parseDocumentBaseUrl(
        options.cimdDocumentBaseUrl
      );
      const validDocumentUrl = `${baseUrl}/valid/client-metadata.json`;
      const mismatchedDocumentUrl = `${baseUrl}/mismatched/client-metadata.json`;
      const redirectUri = `${REDIRECT_URI_ORIGIN}:${options.port}${REDIRECT_URI_PATH}`;

      const validDocument = this.buildDocument(validDocumentUrl, redirectUri);
      // The mismatched document names the valid document's URL as its
      // client_id instead of its own URL.
      const mismatchedDocument = this.buildDocument(
        validDocumentUrl,
        redirectUri
      );

      const documentServer = startCimdDocumentServer(
        documentPort,
        pathPrefix,
        validDocument,
        mismatchedDocument
      );
      try {
        // Fail fast if the document server cannot bind (e.g. the loopback
        // port is already in use) instead of running probes no AS can fetch.
        await documentServer.ready;
        // Control round: the valid document must complete the flow, proving
        // the redirect URI is registered and the AS serves CIMD clients.
        const control = await this.runAuthorizationRound(
          metadata,
          options,
          validDocumentUrl,
          redirectUri,
          'valid'
        );
        if (control.kind === 'error') {
          return [
            untestableCheck(
              CHECK_ID,
              'CimdClientIdMismatch',
              'Authorization server rejects a client metadata document whose client_id does not match the URL it was fetched from',
              `control authorization with the valid document failed (${control.error}${control.description ? `: ${control.description}` : ''}); the mismatched-document probe could not be exercised`,
              [
                ClientSpecReferences.MCP_CLIENT_ID_METADATA_DOCUMENTS,
                ClientSpecReferences.IETF_CIMD
              ],
              'FAILURE'
            )
          ];
        }

        // Probe round: the mismatched document must NOT yield a code.
        const probe = await this.runAuthorizationRound(
          metadata,
          options,
          mismatchedDocumentUrl,
          redirectUri,
          'mismatched'
        );

        const checkDetails = {
          validDocumentUrl,
          mismatchedDocumentUrl,
          fetches: { ...documentServer.fetches },
          controlAuthorizationResponseUrl: control.url,
          probeAuthorizationResponseUrl: probe.url
        };

        if (probe.kind === 'code') {
          return [
            this.check('FAILURE', {
              errorMessage:
                `Authorization server issued a code for a client metadata document whose client_id (${validDocumentUrl}) does not match the URL it was fetched from (${mismatchedDocumentUrl})` +
                (documentServer.fetches.mismatched === 0
                  ? '; the document was never fetched'
                  : ''),
              details: checkDetails
            })
          ];
        }

        if (documentServer.fetches.mismatched === 0) {
          return [
            untestableCheck(
              CHECK_ID,
              'CimdClientIdMismatch',
              'Authorization server rejects a client metadata document whose client_id does not match the URL it was fetched from',
              `authorization server refused the mismatched document (${probe.error}) without fetching it, so the client_id validation was not exercised`,
              [
                ClientSpecReferences.MCP_CLIENT_ID_METADATA_DOCUMENTS,
                ClientSpecReferences.IETF_CIMD
              ],
              'FAILURE'
            )
          ];
        }

        return [
          this.check('SUCCESS', {
            details: {
              ...checkDetails,
              probeError: probe.error,
              ...(probe.description
                ? { probeErrorDescription: probe.description }
                : {})
            }
          })
        ];
      } finally {
        documentServer.close();
      }
    } catch (error) {
      return [this.failureCheck(error)];
    }
  }

  /**
   * One interactive authorization round: print the authorization URL, wait
   * for the operator to complete the login, and report whether the AS
   * redirected with a code or an error.
   *
   * Each round starts its own callback server: startCallbackServer's
   * promise resolves once and its server closes on the first callback, so
   * a server shared across rounds would hand the second round the first
   * round's callback URL (and its state).
   */
  private async runAuthorizationRound(
    metadata: Record<string, unknown>,
    options: AuthorizationServerOptions,
    clientIdUrl: string,
    redirectUri: string,
    label: 'valid' | 'mismatched'
  ): Promise<CallbackOutcome> {
    const callback = startCallbackServer(options.port);
    try {
      const state = randomBytes(32).toString('base64url');
      const codeVerifier = randomBytes(32).toString('base64url');
      const codeChallenge = createHash('sha256')
        .update(codeVerifier)
        .digest('base64url');
      // Kept on the instance (like AuthorizationCodeGrantScenario) so tests
      // can build a matching callback URL for the mocked callback server.
      this.state = state;
      this.codeVerifier = codeVerifier;
      this.codeChallenge = codeChallenge;

      if (typeof metadata.authorization_endpoint !== 'string') {
        throw new Error(
          'Unable to obtain authorization endpoint from metadata'
        );
      }

      const params = new URLSearchParams({
        response_type: 'code',
        client_id: clientIdUrl,
        state,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256'
      });
      if (options.resource) {
        params.set('resource', options.resource);
      }
      const authorizationRequest = `${metadata.authorization_endpoint}?${params.toString()}`;

      console.log(
        `Ensure ${redirectUri} is registered as a redirect URI for the client metadata document at ${clientIdUrl}.`
      );
      console.log(
        `Access the following URL in your browser and complete the authentication process (${label} document).`
      );
      console.log(authorizationRequest);
      console.log('');
      console.log('Waiting up to 5 minutes for the authorization callback...');

      const authorizationResponseUrl = await callback.waitForCallback(300_000);
      return this.parseAuthorizationResponse(
        authorizationResponseUrl,
        redirectUri,
        state
      );
    } finally {
      callback.close();
    }
  }

  private parseAuthorizationResponse(
    responseUrl: string,
    redirectUri: string,
    expectedState: string
  ): CallbackOutcome {
    const url = new URL(responseUrl);

    // RFC 6749 §4.1.2.1: an error response and a code response are mutually
    // exclusive. Surface the AS-reported error before any other validation.
    if (url.searchParams.has('error')) {
      return {
        kind: 'error',
        error: url.searchParams.get('error') ?? '(missing)',
        description: url.searchParams.get('error_description') ?? undefined,
        url: responseUrl
      };
    }

    if (url.origin !== new URL(redirectUri).origin) {
      throw new Error(`Invalid origin of redirect URL: ${url.origin}`);
    }
    if (url.pathname !== REDIRECT_URI_PATH) {
      throw new Error(`Invalid path of redirect URL: ${url.pathname}`);
    }

    // CSRF binding: state mismatch is fatal — never treat an unbound
    // authorization response as a code for either document.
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

    return { kind: 'code', code: code[0], url: responseUrl };
  }

  /**
   * Split the operator-supplied document base URL into the public base URL
   * the documents are served under and the local port the document server
   * binds. A loopback base URL binds directly to its port; any other URL is
   * expected to be fronted by a tunnel to the local document server on the
   * default port.
   */
  private parseDocumentBaseUrl(raw: string): {
    baseUrl: string;
    documentPort: number;
    pathPrefix: string;
  } {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid --cimd-document-base-url: ${raw}`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(
        `--cimd-document-base-url must be an http(s) URL, got ${raw}`
      );
    }
    const isLoopback =
      parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (parsed.protocol === 'http:' && !isLoopback) {
      throw new Error(
        `--cimd-document-base-url must be an https URL unless it is a loopback URL (draft-ietf-oauth-client-id-metadata-document-00 §3 requires the client_id to be an https URL), got ${raw}`
      );
    }
    if (isLoopback && !parsed.port) {
      throw new Error(
        `--cimd-document-base-url loopback URLs must include a port (e.g. http://127.0.0.1:8080), got ${raw}`
      );
    }
    const documentPort = isLoopback
      ? Number(parsed.port)
      : DEFAULT_DOCUMENT_PORT;
    return {
      baseUrl: `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/$/, '')}`,
      documentPort,
      pathPrefix: parsed.pathname.replace(/\/$/, '')
    };
  }

  private buildDocument(clientId: string, redirectUri: string): CimdDocument {
    return {
      client_id: clientId,
      client_name: 'MCP Conformance Test Client',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      scope: '',
      token_endpoint_auth_method: 'none'
    };
  }

  private check(
    status: 'SUCCESS' | 'FAILURE',
    opts: { errorMessage?: string; details?: Record<string, unknown> }
  ): ConformanceCheck {
    return {
      id: CHECK_ID,
      name: 'CimdClientIdMismatch',
      description:
        'Authorization server rejects a client metadata document whose client_id does not match the URL it was fetched from',
      status,
      timestamp: new Date().toISOString(),
      ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
      specReferences: [
        ClientSpecReferences.MCP_CLIENT_ID_METADATA_DOCUMENTS,
        ClientSpecReferences.IETF_CIMD
      ],
      ...(opts.details ? { details: opts.details } : {})
    };
  }

  private failureCheck(error: unknown): ConformanceCheck {
    return {
      id: CHECK_ID,
      name: 'CimdClientIdMismatch',
      description:
        'Authorization server rejects a client metadata document whose client_id does not match the URL it was fetched from',
      status: 'FAILURE',
      timestamp: new Date().toISOString(),
      errorMessage: error instanceof Error ? error.message : String(error),
      specReferences: [
        ClientSpecReferences.MCP_CLIENT_ID_METADATA_DOCUMENTS,
        ClientSpecReferences.IETF_CIMD
      ]
    };
  }

  private skippedCheck(reason: string): ConformanceCheck {
    return {
      id: CHECK_ID,
      name: 'CimdClientIdMismatch',
      description:
        'Authorization server rejects a client metadata document whose client_id does not match the URL it was fetched from',
      status: 'SKIPPED',
      timestamp: new Date().toISOString(),
      errorMessage: reason,
      specReferences: [
        ClientSpecReferences.MCP_CLIENT_ID_METADATA_DOCUMENTS,
        ClientSpecReferences.IETF_CIMD
      ]
    };
  }
}
