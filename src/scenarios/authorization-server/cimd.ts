/**
 * Client ID Metadata Documents (CIMD) authorization-server scenario.
 *
 * Verifies that an authorization server advertising
 * `client_id_metadata_document_supported: true` fetches the client metadata
 * document at the `client_id` URL and enforces exact `client_id` string
 * matching (RFC 3986 §6.2.1; draft-ietf-oauth-client-id-metadata-document-00 §4.1).
 *
 * CIMD support is a SHOULD for authorization servers, so an AS that does not
 * advertise `client_id_metadata_document_supported: true` SKIPs cleanly. When
 * enabled, the scenario serves a valid document (control) and a second document
 * whose `client_id` points at the valid document URL (probe).
 *
 * Designed as one shared scenario so related CIMD document-validation checks
 * (such as redirect_uri mismatch) can be added here without duplicating the
 * document server or control flow.
 */

import express from 'express';
import { createHash, randomBytes } from 'crypto';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { request } from 'undici';
import { AuthorizationServerOptions } from '../../schemas';
import {
  CheckStatus,
  ClientScenarioForAuthorizationServer,
  ConformanceCheck
} from '../../types';
import { SpecReferences as ClientSpecReferences } from '../client/auth/spec-references';
import { untestableCheck } from '../untestable';
import { startCallbackServer } from './auth/helpers/createCallbackServer';

const REDIRECT_URI_ORIGIN = 'http://127.0.0.1';
const REDIRECT_URI_PATH = '/callback';
const DEFAULT_PUBLIC_TUNNEL_PORT = 3001;
const CIMD_SOURCE = { introducedIn: '2025-11-25' } as const;
const CHECK_ID = 'cimd-client-id-mismatch';
const CHECK_NAME = 'CimdClientIdMismatch';
const CHECK_DESCRIPTION =
  'Authorization server rejects a CIMD document whose client_id does not match the fetch URL exactly';
const SPEC_REFERENCES = [
  ClientSpecReferences.MCP_CLIENT_ID_METADATA_DOCUMENTS,
  ClientSpecReferences.IETF_CIMD
];

const VALID_DOC_FILE = 'valid-client.json';
const MISMATCH_DOC_FILE = 'mismatch-client-id.json';

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
  );
}

export interface CimdDocumentServer {
  validUrl: string;
  mismatchUrl: string;
  getFetchCount: (url: string) => number;
  close: () => Promise<void>;
}

/**
 * Start a local HTTP server serving the control and probe CIMD documents.
 *
 * For a loopback `baseUrl` (e.g. `http://127.0.0.1:0`), the server binds on
 * that host and port directly, resolving port `0` into the returned document
 * URLs. For a public `https:` `baseUrl`, the server binds on `127.0.0.1:3001`
 * so a tunnel can forward requests to it.
 */
export async function startCimdDocumentServer(
  baseUrl: string,
  redirectUri: string
): Promise<CimdDocumentServer> {
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/$/, '');
  const isLoopback = isLoopbackHost(parsed.hostname);
  const bindHost =
    parsed.hostname === '[::1]'
      ? '::1'
      : parsed.hostname === 'localhost' && isLoopback
        ? 'localhost'
        : '127.0.0.1';
  const bindPort = isLoopback
    ? parsed.port
      ? Number(parsed.port)
      : 0
    : DEFAULT_PUBLIC_TUNNEL_PORT;

  const validPath = `${basePath}/${VALID_DOC_FILE}`;
  const mismatchPath = `${basePath}/${MISMATCH_DOC_FILE}`;
  const fetchCounts = new Map<string, number>();

  let validUrl = '';
  let mismatchUrl = '';

  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get(validPath, (req, res) => {
    if (req.method === 'GET') {
      fetchCounts.set(validUrl, (fetchCounts.get(validUrl) ?? 0) + 1);
    }
    res.type('application/json').json({
      client_id: validUrl,
      client_name: 'MCP Conformance CIMD Control Client',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    });
  });

  app.get(mismatchPath, (req, res) => {
    if (req.method === 'GET') {
      fetchCounts.set(mismatchUrl, (fetchCounts.get(mismatchUrl) ?? 0) + 1);
    }
    res.type('application/json').json({
      client_id: validUrl,
      client_name: 'MCP Conformance CIMD Mismatched Client',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    });
  });

  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(bindPort, bindHost, () => resolve(srv));
    srv.on('error', reject);
  });

  const effectiveBase = new URL(parsed.toString());
  effectiveBase.pathname = basePath;
  if (isLoopback && bindPort === 0) {
    const addr = server.address() as AddressInfo;
    effectiveBase.port = String(addr.port);
  }
  const normalizedBase = `${effectiveBase.origin}${basePath}`;
  validUrl = `${normalizedBase}/${VALID_DOC_FILE}`;
  mismatchUrl = `${normalizedBase}/${MISMATCH_DOC_FILE}`;

  return {
    validUrl,
    mismatchUrl,
    getFetchCount: (url: string) => fetchCounts.get(url) ?? 0,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

type AuthorizationOutcome =
  | { kind: 'redirect'; url: string }
  | { kind: 'rejected'; statusCode: number };

export class AuthorizationServerCimdScenario implements ClientScenarioForAuthorizationServer {
  name = 'authorization-server-cimd';
  readonly source = CIMD_SOURCE;
  description = `Test Client ID Metadata Documents (CIMD) validation in the authorization server.

**Authorization Server Implementation Requirements:**

**Endpoint**: \`authorization server metadata\`, \`authorization endpoint\`

**Requirements** (checked only when the AS advertises \`client_id_metadata_document_supported: true\`):
- The authorization server MUST validate that the fetched client metadata document's \`client_id\` matches the fetch URL exactly (RFC 3986 §6.2.1 simple string comparison)

CIMD support is a SHOULD for authorization servers, so an AS that does not
advertise \`client_id_metadata_document_supported: true\` SKIPs. Pass
\`--cimd-document-base-url\` with a public \`https://\` URL fronting local port
${DEFAULT_PUBLIC_TUNNEL_PORT}, or a loopback \`http://127.0.0.1:<port>\` URL when
the AS under test can fetch loopback addresses.`;

  async run(
    options: AuthorizationServerOptions,
    details: Record<string, unknown>
  ): Promise<ConformanceCheck[]> {
    let metadata: Record<string, unknown>;
    try {
      metadata = await this.getMetadata(options.url, details);
    } catch (error) {
      return [
        this.check('FAILURE', {
          errorMessage: `Could not fetch authorization server metadata: ${this.message(error)}`
        })
      ];
    }

    if (metadata.client_id_metadata_document_supported !== true) {
      return [
        this.check('SKIPPED', {
          errorMessage:
            'Authorization server does not advertise client_id_metadata_document_supported=true',
          details: {
            client_id_metadata_document_supported:
              metadata.client_id_metadata_document_supported ?? null
          }
        })
      ];
    }

    if (
      typeof metadata.authorization_endpoint !== 'string' ||
      metadata.authorization_endpoint.length === 0
    ) {
      return [this.untestable('Metadata is missing authorization_endpoint')];
    }

    if (!options.cimdDocumentBaseUrl) {
      return [
        this.check('SKIPPED', {
          errorMessage: `Requires --cimd-document-base-url (a public https URL fronting port ${DEFAULT_PUBLIC_TUNNEL_PORT}, or a loopback http URL such as http://127.0.0.1:0)`
        })
      ];
    }

    const redirectUri = `${REDIRECT_URI_ORIGIN}:${options.port}${REDIRECT_URI_PATH}`;
    const docServer = await startCimdDocumentServer(
      options.cimdDocumentBaseUrl,
      redirectUri
    );

    try {
      // Step 1: control request with a valid CIMD document.
      const controlState = randomBytes(32).toString('base64url');
      const controlUrl = this.buildAuthorizeUrl(
        metadata.authorization_endpoint,
        docServer.validUrl,
        redirectUri,
        controlState,
        options.resource
      );
      const controlOutcome = await this.resolveAuthorizationResponse(
        controlUrl,
        redirectUri,
        docServer.validUrl,
        docServer,
        options,
        'control (valid client_id)',
        false
      );
      const fetchedValid = docServer.getFetchCount(docServer.validUrl) > 0;
      if (!fetchedValid) {
        return [
          this.untestable(
            `Authorization server did not fetch the control client metadata document at ${docServer.validUrl}`
          )
        ];
      }
      const controlError = this.validateControlOutcome(
        controlOutcome,
        metadata,
        redirectUri,
        controlState
      );
      if (controlError) {
        return [
          this.untestable(
            `Control authorization request with valid CIMD document did not succeed: ${controlError}`
          )
        ];
      }

      // Step 2: probe request whose document client_id names validUrl instead of mismatchUrl.
      const probeState = randomBytes(32).toString('base64url');
      const probeUrl = this.buildAuthorizeUrl(
        metadata.authorization_endpoint,
        docServer.mismatchUrl,
        redirectUri,
        probeState,
        options.resource
      );
      const probeOutcome = await this.resolveAuthorizationResponse(
        probeUrl,
        redirectUri,
        docServer.mismatchUrl,
        docServer,
        options,
        'probe (mismatched client_id)',
        true
      );
      const fetchedMismatch =
        docServer.getFetchCount(docServer.mismatchUrl) > 0;
      const issuedCode =
        probeOutcome.kind === 'redirect' &&
        new URL(probeOutcome.url).searchParams
          .getAll('code')
          .some((c) => c.length > 0);

      if (issuedCode) {
        return [
          this.check('FAILURE', {
            errorMessage: fetchedMismatch
              ? 'Authorization server issued an authorization code for a CIMD document whose client_id did not match its fetch URL'
              : 'Authorization server issued an authorization code for the mismatched CIMD client_id URL without fetching the document',
            details: {
              validUrl: docServer.validUrl,
              mismatchUrl: docServer.mismatchUrl,
              fetchedValid,
              fetchedMismatch,
              issuedCode: true
            }
          })
        ];
      }

      if (!fetchedMismatch) {
        return [
          this.untestable(
            `Authorization server did not fetch the mismatched client metadata document at ${docServer.mismatchUrl}`
          )
        ];
      }

      return [
        this.check('SUCCESS', {
          details: {
            validUrl: docServer.validUrl,
            mismatchUrl: docServer.mismatchUrl,
            fetchedValid,
            fetchedMismatch,
            issuedCode: false,
            probeOutcome:
              probeOutcome.kind === 'redirect'
                ? 'redirect-without-code'
                : `http-${probeOutcome.statusCode}`
          }
        })
      ];
    } finally {
      await docServer.close();
    }
  }

  private async getMetadata(
    serverUrl: string,
    details: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const cached = details['authorization-server-metadata-endpoint'] as
      | { body?: Record<string, unknown> }
      | undefined;
    if (cached?.body && typeof cached.body === 'object') {
      return cached.body;
    }
    return this.fetchMetadata(serverUrl);
  }

  private async fetchMetadata(
    serverUrl: string
  ): Promise<Record<string, unknown>> {
    for (const url of this.createWellKnownUrls(serverUrl)) {
      try {
        const res = await request(url, { method: 'GET' });
        if (res.statusCode === 200) {
          const body = await res.body.json();
          if (typeof body === 'object' && body !== null) {
            return body as Record<string, unknown>;
          }
        } else {
          await res.body.text().catch(() => undefined);
        }
      } catch {
        // Try the next candidate URL.
      }
    }
    throw new Error('No authorization server metadata endpoint returned 200');
  }

  private createWellKnownUrls(serverUrl: string): string[] {
    const base = new URL(serverUrl);
    const origin = base.origin;
    const path = base.pathname.replace(/\/$/, '');
    return Array.from(
      new Set([
        `${origin}/.well-known/oauth-authorization-server${path}`,
        `${origin}/.well-known/openid-configuration${path}`,
        `${origin}${path}/.well-known/openid-configuration`
      ])
    );
  }

  private buildAuthorizeUrl(
    authorizationEndpoint: string,
    clientId: string,
    redirectUri: string,
    state: string,
    resource?: string
  ): string {
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      state,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256'
    });
    if (resource) {
      params.set('resource', resource);
    }
    return `${authorizationEndpoint}?${params.toString()}`;
  }

  private async resolveAuthorizationResponse(
    authorizeUrl: string,
    redirectUri: string,
    documentUrl: string,
    docServer: CimdDocumentServer,
    options: AuthorizationServerOptions,
    label: string,
    isProbe: boolean
  ): Promise<AuthorizationOutcome> {
    const expected = new URL(redirectUri);
    const res = await request(authorizeUrl, { method: 'GET' });
    const rawLocation = res.headers['location'];
    const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
    await res.body.text().catch(() => undefined);

    if (
      res.statusCode >= 300 &&
      res.statusCode < 400 &&
      typeof location === 'string'
    ) {
      const resolved = new URL(location, authorizeUrl);
      if (
        resolved.origin === expected.origin &&
        resolved.pathname === expected.pathname
      ) {
        return { kind: 'redirect', url: resolved.toString() };
      }
    }

    if (res.statusCode >= 400) {
      return { kind: 'rejected', statusCode: res.statusCode };
    }

    // Many authorization servers render an error page (HTTP 200) after
    // fetching and rejecting an invalid metadata document rather than
    // redirecting to an unverified redirect_uri.
    if (isProbe && docServer.getFetchCount(documentUrl) > 0) {
      return { kind: 'rejected', statusCode: res.statusCode };
    }

    // Interactive fallback for login-gated authorization servers.
    const callback = startCallbackServer(options.port);
    try {
      console.log(`CIMD ${label}: open this URL in your browser:`);
      console.log(authorizeUrl);
      console.log('Waiting up to 5 minutes for the authorization callback...');
      const url = await callback.waitForCallback(300_000);
      return { kind: 'redirect', url };
    } finally {
      callback.close();
    }
  }

  private validateControlOutcome(
    outcome: AuthorizationOutcome,
    metadata: Record<string, unknown>,
    redirectUri: string,
    expectedState: string
  ): string | undefined {
    if (outcome.kind !== 'redirect') {
      return `authorization endpoint returned HTTP ${outcome.statusCode}`;
    }
    const url = new URL(outcome.url);
    if (url.searchParams.has('error')) {
      const error = url.searchParams.get('error');
      const desc = url.searchParams.get('error_description');
      return `authorization error: ${error} ${desc ?? ''}`.trim();
    }
    const expected = new URL(redirectUri);
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
      return `unexpected redirect target: ${url.origin}${url.pathname}`;
    }
    const state = url.searchParams.getAll('state');
    if (state.length !== 1 || state[0] !== expectedState) {
      return `invalid state parameter: ${state.join(',') || 'missing'}`;
    }
    const code = url.searchParams.getAll('code');
    if (code.length !== 1 || code[0] === '') {
      return `invalid code parameter: ${code.join(',') || 'missing'}`;
    }
    const iss = url.searchParams.getAll('iss');
    if (iss.length > 0 && (iss.length !== 1 || iss[0] !== metadata.issuer)) {
      return `invalid iss parameter: ${iss.join(',')}`;
    }
    return undefined;
  }

  private check(
    status: CheckStatus,
    opts: {
      errorMessage?: string;
      details?: Record<string, unknown>;
    } = {}
  ): ConformanceCheck {
    return {
      id: CHECK_ID,
      name: CHECK_NAME,
      description: CHECK_DESCRIPTION,
      status,
      source: CIMD_SOURCE,
      timestamp: new Date().toISOString(),
      specReferences: SPEC_REFERENCES,
      ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
      ...(opts.details ? { details: opts.details } : {})
    };
  }

  private untestable(reason: string): ConformanceCheck {
    return {
      ...untestableCheck(
        CHECK_ID,
        CHECK_NAME,
        CHECK_DESCRIPTION,
        reason,
        SPEC_REFERENCES,
        'FAILURE'
      ),
      source: CIMD_SOURCE
    };
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
