import * as jose from 'jose';
import { MockTokenAuthServer } from './mock-auth-server';

describe('MockTokenAuthServer', () => {
  let server: MockTokenAuthServer;

  beforeEach(async () => {
    server = new MockTokenAuthServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  const getJson = async (path: string) =>
    (await fetch(`${server.issuerUrl}${path}`)).json() as Promise<
      Record<string, unknown>
    >;

  const publishedKeys = async () =>
    jose.createLocalJWKSet(
      (await getJson('/jwks')) as unknown as jose.JSONWebKeySet
    );

  const introspect = async (token: string) => {
    const response = await fetch(`${server.issuerUrl}/introspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString()
    });
    return (await response.json()) as Record<string, unknown>;
  };

  it.each([
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration'
  ])('serves metadata at %s that points at its own endpoints', async (path) => {
    const metadata = await getJson(path);
    expect(metadata).toMatchObject({
      issuer: server.issuerUrl,
      jwks_uri: `${server.issuerUrl}/jwks`,
      introspection_endpoint: `${server.issuerUrl}/introspect`,
      authorization_endpoint: expect.any(String),
      token_endpoint: expect.any(String),
      response_types_supported: ['code']
    });
  });

  it('mints an access token that verifies against the published JWKS', async () => {
    const token = await server.mintToken({
      audience: 'http://localhost:3000/mcp',
      scope: 'tools:read'
    });
    const { payload, protectedHeader } = await jose.jwtVerify(
      token,
      await publishedKeys(),
      { issuer: server.issuerUrl, audience: 'http://localhost:3000/mcp' }
    );
    expect(protectedHeader).toMatchObject({ alg: 'RS256', typ: 'at+jwt' });
    expect(payload.scope).toBe('tools:read');
    expect(payload.exp).toBeGreaterThan(Date.now() / 1000);
  });

  it('leaves out aud and scope unless asked for them', async () => {
    const payload = jose.decodeJwt(await server.mintToken());
    expect(payload).not.toHaveProperty('aud');
    expect(payload).not.toHaveProperty('scope');
  });

  it('expires a token well beyond any clock-skew allowance', async () => {
    const payload = jose.decodeJwt(await server.mintToken({ expired: true }));
    expect(payload.exp).toBeLessThan(Date.now() / 1000 - 30 * 60);
  });

  it('signs an untrusted token with a key the JWKS does not publish', async () => {
    const trusted = await server.mintToken({ audience: 'a' });
    const untrusted = await server.mintToken({
      audience: 'a',
      untrustedKey: true
    });
    // Same key id and claims, so only the signature tells them apart.
    expect(jose.decodeProtectedHeader(untrusted)).toEqual(
      jose.decodeProtectedHeader(trusted)
    );
    await expect(
      jose.jwtVerify(untrusted, await publishedKeys())
    ).rejects.toThrow(/signature verification failed/);
  });

  it('publishes the same key on every run', async () => {
    const other = new MockTokenAuthServer();
    await other.start();
    try {
      const token = await other.mintToken({ audience: 'a' });
      await expect(
        jose.jwtVerify(token, await publishedKeys())
      ).resolves.toBeDefined();
    } finally {
      await other.stop();
    }
  });

  it('introspects a valid token and reports its audience', async () => {
    const token = await server.mintToken({ audience: 'a', scope: 'x' });
    expect(await introspect(token)).toMatchObject({
      active: true,
      iss: server.issuerUrl,
      aud: 'a',
      scope: 'x'
    });
  });

  it('introspects a token with no audience without inventing one', async () => {
    const result = await introspect(await server.mintToken());
    expect(result.active).toBe(true);
    expect(result).not.toHaveProperty('aud');
  });

  it('reports expired and untrusted tokens as inactive', async () => {
    expect(await introspect(await server.mintToken({ expired: true }))).toEqual(
      {
        active: false
      }
    );
    expect(
      await introspect(await server.mintToken({ untrustedKey: true }))
    ).toEqual({ active: false });
    expect(await introspect('not-a-token')).toEqual({ active: false });
  });

  it('counts what the resource server fetched', async () => {
    await getJson('/.well-known/oauth-authorization-server');
    await getJson('/jwks');
    await introspect('x');
    expect(server.getCounters()).toEqual({
      metadataRequests: 1,
      jwksRequests: 1,
      introspectionRequests: 1
    });
  });

  it('uses a configured issuer verbatim and binds its port', async () => {
    const port = server.port;
    await server.stop();
    server = new MockTokenAuthServer({
      issuerUrl: `http://localhost:${port}`,
      port,
      hosts: ['127.0.0.1', '::1']
    });
    await server.start();
    expect(server.issuerUrl).toBe(`http://localhost:${port}`);
    const metadata = (await (
      await fetch(
        `http://127.0.0.1:${port}/.well-known/oauth-authorization-server`
      )
    ).json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`http://localhost:${port}`);
    expect(jose.decodeJwt(await server.mintToken()).iss).toBe(
      `http://localhost:${port}`
    );
  });
});
