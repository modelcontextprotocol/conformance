/**
 * Mock authorization server for server-side token validation scenarios.
 *
 * It signs real JWT access tokens (RFC 9068 shape) and publishes what a
 * resource server needs to check them: authorization server metadata
 * (RFC 8414 and OpenID Connect Discovery), a JWKS, and an RFC 7662
 * introspection endpoint. A server under test can therefore validate tokens
 * either locally against the JWKS or by calling introspection.
 *
 * Tokens are minted in-process by the scenario. The authorization and token
 * endpoints named in the metadata are placeholders that are never served: the
 * metadata lists them only because RFC 8414 makes the fields required.
 */

import http from 'http';
import type { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import * as jose from 'jose';
import type { CryptoKey, JWK } from 'jose';

const ALG = 'RS256';
const KID = 'conformance-mock-as-key-1';

/**
 * The signing key is fixed on purpose. Resource servers cache an issuer's JWKS,
 * usually by `kid`, so a key generated per run would leave a long-running
 * server holding the previous run's key and turning away every token from the
 * next one. It is a test key for a loopback issuer and protects nothing.
 */
const SIGNING_JWK: JWK = {
  kty: 'RSA',
  n:
    'iTSkhCQ87nevXa3NVnwOFnnNgHuqO0SLtLJ45REHMSMe5RlUAqSpoosMTBhEqtiV' +
    'Ldqcu8kDFE3ppEWeuEz6rEFeMaJLqOMbkWjtjbhdqyhokUA4FUGf-bDPjLp5Nmuz' +
    'BXLr7XUU61CHUPkD9QUPpG9aW9d88xdUJdpep2Ez4YiLOY5-aYsoyhKxrEIMgij6' +
    'VP-kfyvMo3Bg8SCDLm9okDD2WCQC_4DQV7hm1j7QT3XypeBnXyV_fZ6xQpzzaaEP' +
    'uhWZneXPTMuJG3fl4TTsFHSnKMmMMJT8RSJDPzsv7dg8d6EesdUyGkWhAKUjPNSX' +
    'dxfkwZS8gObRBPwkPRITAQ',
  e: 'AQAB',
  d:
    'B9fGMW5BnCND50XDgX6B_uWHomD3Ry_k8T9cLyJe_A9hEUkWSvgjAPlEKr-eoboz' +
    'hVFsMQUFj7ogKVFoOCpg0BrEtc88Vk8klNZX0Wh89LcgqpBeYFMt8AO8CnQgkIR9' +
    'oUmrXCmLmIOj94RDdlSbqztpAavWvu3KA-eojlZtZPZv6xZASoxni7BTD_foEAu6' +
    'jEDSC8C5BJQUsF5L4oIOUiOwM-E1KCm0tBnhtnyUJ3oRFNKVOkEqx-0K8ILY8kjY' +
    'Job3Q2TGrvfZ_qSkK-s8YZg1MP6KH6W9di4m4_CkX6vPB9kc6fJFI5cz_SD2YOTj' +
    'OnpCdOaTTHdvomBWPfvN0Q',
  p:
    'vRbVBh5mxl6f2Cqiyc0emX7rWJ4K7hg2QinLLv0PuHlBFwTanblEwaUyRdoZDtpW' +
    'yupaAai6Fd7aAzrkRyWnSBc7t1iUBugGxo3GSIn3KopYF7bDnDJLbQf6PZGq17rJ' +
    'e74ix-t0R2YlubMPcRk7adq9I0SIpC-vhhF7GY7UUfE',
  q:
    'ucHLkOHyVaj9bCTsB6NcKWQou-230osISO_dvqPH9HJRojyZ2Jm2WYwTI-_J4p0j' +
    'hlWabMeGDGYo2TKlklPEYSusaF1LUds_jdQIRNqrt997ooKb2-GUEYBmXqvFpqHX' +
    '-v3lj1TzCg3FZTppR_i5kL3V9SKnRupVK44VF6jgwhE',
  dp:
    'rhd-bBLDhzIJsymWFXxQBvzOzBk-cPZDxmjaVFnUBoFFB1-FtB-miS-CeMOTvJQT' +
    'wuE_mzVwlsBGMyEemc62FG6noWfhafZofph7jb_QnA8hijvQH1hDD5B_uf4KsHKe' +
    'HNrzBOPoe_A1HaMZvYSAqjYlW3o24AuzbBleICrbmtE',
  dq:
    'p3SU1p9Znu8gxgTi4l_aDVZFgmTieeLsLRRPijSLZUpJXT_UUPcA8-jauGLKVIfk' +
    'Jo21EKstpK_T0zldGXR6bD66xbqU084alPi4G5olgzTsd6vWZXoNyVk-78lZ_MWZ' +
    'tqJ796JVFpMjiAYIMuF-J4V7A-mhcsR80y7axOFw_IE',
  qi:
    'bLsilc8dwYIc_qlcNmwxjQ0W75xcwVF3LankTVkyyM_zYhKGFXoeJqfIaY3Py4Xe' +
    'PS_xJs9MloLLRvlnOxWFT0_J0efXmUpcM99tua7SnIdgnnfuqsiLhqQ4SP4ezhp3' +
    'TWLgK6euEmNazEUGVQjTOZIJkA3_Z1kTusYCpGVeKHc'
};

/** Far enough in the past to clear any clock-skew allowance a server applies. */
const EXPIRED_SECONDS_AGO = 3600;
const TOKEN_LIFETIME_SECONDS = 3600;

export interface MockTokenAuthServerOptions {
  /**
   * Issuer URL placed in metadata and in the `iss` claim, used verbatim.
   * Defaults to `http://127.0.0.1:<bound port>`.
   */
  issuerUrl?: string;
  /** TCP port to listen on. `0` (the default) picks a free port. */
  port?: number;
  /**
   * Addresses to bind. The first must bind; the rest are best effort, so a
   * `localhost` issuer can be reachable over both IPv4 and IPv6 without
   * failing on hosts that have only one of them.
   */
  hosts?: string[];
}

export interface MintAccessTokenOptions {
  /** `aud` claim. Leave undefined to mint a token with no `aud` claim. */
  audience?: string;
  /** `scope` claim. Leave undefined to mint a token with no `scope` claim. */
  scope?: string;
  /** Mint a token whose `exp` is an hour in the past. */
  expired?: boolean;
  /**
   * Sign with a key the JWKS does not publish, keeping the same `kid`, `alg`
   * and claims. A server that verifies signatures must reject it.
   */
  untrustedKey?: boolean;
}

export interface MockAuthServerCounters {
  metadataRequests: number;
  jwksRequests: number;
  introspectionRequests: number;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function introspectionToken(
  rawBody: string,
  contentType: string | undefined
): string | undefined {
  if (contentType?.toLowerCase().includes('application/json')) {
    try {
      const parsed = JSON.parse(rawBody) as { token?: unknown };
      return typeof parsed.token === 'string' ? parsed.token : undefined;
    } catch {
      return undefined;
    }
  }
  return new URLSearchParams(rawBody).get('token') ?? undefined;
}

function listen(
  server: http.Server,
  port: number,
  host: string
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export class MockTokenAuthServer {
  private readonly options: MockTokenAuthServerOptions;
  private servers: http.Server[] = [];
  private signingKey: CryptoKey | null = null;
  private untrustedSigningKey: CryptoKey | null = null;
  private verificationKey: CryptoKey | null = null;
  private publicJwk: JWK | null = null;
  private boundPort: number | null = null;
  private issuer: string | null = null;

  private counters: MockAuthServerCounters = {
    metadataRequests: 0,
    jwksRequests: 0,
    introspectionRequests: 0
  };

  constructor(options: MockTokenAuthServerOptions = {}) {
    this.options = options;
  }

  /** Issuer URL (available after `start()`). */
  get issuerUrl(): string {
    if (!this.issuer) {
      throw new Error('MockTokenAuthServer has not been started');
    }
    return this.issuer;
  }

  /** Bound TCP port (available after `start()`). */
  get port(): number {
    if (this.boundPort === null) {
      throw new Error('MockTokenAuthServer has not been started');
    }
    return this.boundPort;
  }

  /** How often the server under test has fetched each endpoint. */
  getCounters(): MockAuthServerCounters {
    return { ...this.counters };
  }

  async start(): Promise<void> {
    if (this.servers.length > 0) return;

    const { kty, n, e } = SIGNING_JWK;
    this.publicJwk = { kty, n, e, kid: KID, use: 'sig', alg: ALG };
    this.signingKey = (await jose.importJWK(SIGNING_JWK, ALG)) as CryptoKey;
    this.verificationKey = (await jose.importJWK(
      this.publicJwk,
      ALG
    )) as CryptoKey;
    this.untrustedSigningKey = (await jose.generateKeyPair(ALG)).privateKey;

    const [firstHost, ...otherHosts] = this.options.hosts ?? ['127.0.0.1'];
    const first = this.createServer();
    const port = await listen(first, this.options.port ?? 0, firstHost);
    this.servers.push(first);
    for (const host of otherHosts) {
      const extra = this.createServer();
      try {
        await listen(extra, port, host);
        this.servers.push(extra);
      } catch {
        // Best effort: the address family may be unavailable on this host.
      }
    }

    this.boundPort = port;
    this.issuer = this.options.issuerUrl ?? `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    const servers = this.servers;
    this.servers = [];
    await Promise.all(
      servers.map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      })
    );
  }

  async mintToken(options: MintAccessTokenOptions = {}): Promise<string> {
    if (!this.signingKey || !this.untrustedSigningKey || !this.issuer) {
      throw new Error('MockTokenAuthServer must be started before minting');
    }

    const now = Math.floor(Date.now() / 1000);
    const exp = options.expired
      ? now - EXPIRED_SECONDS_AGO
      : now + TOKEN_LIFETIME_SECONDS;
    const iat = options.expired ? exp - TOKEN_LIFETIME_SECONDS : now;

    const claims: Record<string, unknown> = {
      client_id: 'conformance-test-client'
    };
    if (options.scope !== undefined) claims.scope = options.scope;

    let jwt = new jose.SignJWT(claims)
      .setProtectedHeader({ alg: ALG, kid: KID, typ: 'at+jwt' })
      .setIssuer(this.issuer)
      .setSubject('conformance-test-subject')
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .setJti(randomUUID());
    if (options.audience !== undefined) {
      jwt = jwt.setAudience(options.audience);
    }

    return jwt.sign(
      options.untrustedKey ? this.untrustedSigningKey : this.signingKey
    );
  }

  private createServer(): http.Server {
    return http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((error) => {
        if (res.headersSent) return;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'server_error',
            error_description:
              error instanceof Error ? error.message : String(error)
          })
        );
      });
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const sendJson = (body: unknown, status = 200): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (
      method === 'GET' &&
      (pathname === '/.well-known/oauth-authorization-server' ||
        pathname === '/.well-known/openid-configuration')
    ) {
      this.counters.metadataRequests += 1;
      const issuer = this.issuerUrl;
      const base = issuer.replace(/\/+$/, '');
      sendJson({
        issuer,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        jwks_uri: `${base}/jwks`,
        introspection_endpoint: `${base}/introspect`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: [ALG]
      });
      return;
    }

    if (
      method === 'GET' &&
      (pathname === '/jwks' || pathname === '/.well-known/jwks.json')
    ) {
      this.counters.jwksRequests += 1;
      sendJson({ keys: this.publicJwk ? [this.publicJwk] : [] });
      return;
    }

    if (method === 'POST' && pathname === '/introspect') {
      this.counters.introspectionRequests += 1;
      const token = introspectionToken(
        await readBody(req),
        req.headers['content-type']
      );
      if (!token || !this.verificationKey) {
        sendJson({ active: false });
        return;
      }

      try {
        // Signature, issuer and expiry decide `active`. The audience is
        // reported, not filtered: checking it is the resource server's job
        // (RFC 7662 section 4), which is what the scenario is testing.
        const { payload } = await jose.jwtVerify(token, this.verificationKey, {
          issuer: this.issuerUrl,
          algorithms: [ALG]
        });
        sendJson({
          active: true,
          token_type: 'Bearer',
          iss: payload.iss,
          sub: payload.sub,
          exp: payload.exp,
          iat: payload.iat,
          jti: payload.jti,
          client_id: payload.client_id,
          ...(payload.scope !== undefined ? { scope: payload.scope } : {}),
          ...(payload.aud !== undefined ? { aud: payload.aud } : {})
        });
      } catch {
        sendJson({ active: false });
      }
      return;
    }

    sendJson({ error: 'not_found' }, 404);
  }
}
