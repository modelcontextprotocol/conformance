import { describe, it, expect } from 'vitest';
import {
  createAuthServer,
  type AuthServerOptions
} from '../client/auth/helpers/createAuthServer';
import { ServerLifecycle } from '../client/auth/helpers/serverLifecycle';
import { testScenarioContext } from '../../mock-server/testing';
import { AuthorizationServerOptionsSchema } from '../../schemas';
import { AuthorizationServerCimdScenario } from './cimd';

async function runAgainst(
  authOptions: Partial<AuthServerOptions>,
  cimdDocumentBaseUrl: string | false = 'http://127.0.0.1:0'
) {
  const lifecycle = new ServerLifecycle();
  const app = createAuthServer(testScenarioContext(), [], lifecycle.getUrl, {
    loggingEnabled: false,
    grantTypesSupported: ['authorization_code', 'refresh_token'],
    clientIdMetadataDocumentSupported: true,
    validateClientIdMetadataDocument: true,
    ...authOptions
  });
  await lifecycle.start(app);
  try {
    return await new AuthorizationServerCimdScenario().run(
      {
        url: lifecycle.getUrl(),
        port: 45679,
        cimdDocumentBaseUrl: cimdDocumentBaseUrl || undefined
      },
      {}
    );
  } finally {
    await lifecycle.stop();
  }
}

describe('AuthorizationServerCimdScenario', () => {
  it('passes when the AS fetches the document and rejects mismatched client_id', async () => {
    const checks = await runAgainst({});
    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('SUCCESS');
    expect(checks[0].source).toEqual({ introducedIn: '2025-11-25' });
    expect(checks[0].details).toMatchObject({
      fetchedValid: true,
      fetchedMismatch: true,
      issuedCode: false
    });
  });

  it('fails when the AS fetches the document but skips client_id matching', async () => {
    const checks = await runAgainst({
      cimdMisbehavior: 'skip-client-id-check'
    });
    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].details).toMatchObject({
      fetchedValid: true,
      fetchedMismatch: true,
      issuedCode: true
    });
  });

  it('fails when the AS issues a code without fetching either document', async () => {
    const checks = await runAgainst({
      validateClientIdMetadataDocument: false
    });
    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].details).toMatchObject({
      untestable: true
    });
  });

  it('skips when the AS does not advertise client_id_metadata_document_supported', async () => {
    const checks = await runAgainst({
      clientIdMetadataDocumentSupported: false
    });
    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('SKIPPED');
  });

  it('skips when --cimd-document-base-url is omitted', async () => {
    const checks = await runAgainst({}, false);
    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('SKIPPED');
  });

  it('fails as untestable when the mismatch document is never fetched and rejected', async () => {
    const lifecycle = new ServerLifecycle();
    const { default: express } = await import('express');
    const app = express();
    app.get('/.well-known/oauth-authorization-server', (_req, res) => {
      res.json({
        issuer: lifecycle.getUrl(),
        authorization_endpoint: `${lifecycle.getUrl()}/authorize`,
        token_endpoint: `${lifecycle.getUrl()}/token`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true
      });
    });
    app.get('/authorize', async (req, res) => {
      const clientId = String(req.query.client_id ?? '');
      if (clientId.endsWith('/valid-client.json')) {
        await fetch(clientId);
        const redirectUrl = new URL(String(req.query.redirect_uri));
        redirectUrl.searchParams.set('code', 'test-code');
        redirectUrl.searchParams.set('state', String(req.query.state));
        redirectUrl.searchParams.set('iss', lifecycle.getUrl());
        res.redirect(redirectUrl.toString());
        return;
      }
      res.status(400).json({ error: 'invalid_client' });
    });
    await lifecycle.start(app);
    try {
      const checks = await new AuthorizationServerCimdScenario().run(
        {
          url: lifecycle.getUrl(),
          port: 45679,
          cimdDocumentBaseUrl: 'http://127.0.0.1:0'
        },
        {}
      );
      expect(checks).toHaveLength(1);
      expect(checks[0].id).toBe('cimd-client-id-mismatch');
      expect(checks[0].status).toBe('FAILURE');
      expect(checks[0].details).toMatchObject({ untestable: true });
    } finally {
      await lifecycle.stop();
    }
  });
});

describe('AuthorizationServerOptionsSchema cimdDocumentBaseUrl', () => {
  it('accepts https URLs and loopback http URLs', () => {
    expect(
      AuthorizationServerOptionsSchema.safeParse({
        url: 'https://auth.example.com',
        cimdDocumentBaseUrl: 'https://tunnel.example.com/cimd'
      }).success
    ).toBe(true);
    expect(
      AuthorizationServerOptionsSchema.safeParse({
        url: 'https://auth.example.com',
        cimdDocumentBaseUrl: 'http://127.0.0.1:3001'
      }).success
    ).toBe(true);
    expect(
      AuthorizationServerOptionsSchema.safeParse({
        url: 'https://auth.example.com',
        cimdDocumentBaseUrl: 'http://[::1]:3001'
      }).success
    ).toBe(true);
  });

  it('rejects non-loopback http URLs, queries, fragments, and credentials', () => {
    for (const bad of [
      'http://tunnel.example.com',
      'https://tunnel.example.com?foo=bar',
      'https://tunnel.example.com#frag',
      'https://user:pass@tunnel.example.com'
    ]) {
      expect(
        AuthorizationServerOptionsSchema.safeParse({
          url: 'https://auth.example.com',
          cimdDocumentBaseUrl: bad
        }).success
      ).toBe(false);
    }
  });
});
