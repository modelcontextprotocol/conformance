import http from 'http';
import { describe, it, expect } from 'vitest';
import { testScenarioContext } from '../../../mock-server/testing';
import { OfflineAccessScopeScenario } from './offline-access';

async function startCimdServer(
  status: number,
  body?: Record<string, unknown>
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body ? JSON.stringify(body) : 'not found');
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') {
    throw new Error('Failed to bind CIMD server');
  }
  return {
    url: `http://127.0.0.1:${address.port}/client-metadata.json`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
  };
}

async function authorizeWithCimd(serverUrl: string, cimdUrl: string) {
  const prmUrl = new URL(
    '/.well-known/oauth-protected-resource/mcp',
    serverUrl
  );
  const prm = (await (await fetch(prmUrl)).json()) as {
    authorization_servers: string[];
  };
  const asMetaUrl = new URL(
    '/.well-known/oauth-authorization-server',
    prm.authorization_servers[0]
  );
  const asMeta = (await (await fetch(asMetaUrl)).json()) as {
    authorization_endpoint: string;
  };
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', cimdUrl);
  authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/cb');
  authUrl.searchParams.set('code_challenge', 'abc');
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('scope', 'mcp:basic offline_access');
  await fetch(authUrl, { redirect: 'manual' });
}

describe('OfflineAccessScopeScenario CIMD grant_types check', () => {
  it('inspects CIMD grant_types before getChecks() runs', async () => {
    const cimd = await startCimdServer(200, {
      grant_types: ['authorization_code', 'refresh_token']
    });
    const scenario = new OfflineAccessScopeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      await authorizeWithCimd(serverUrl, cimd.url);
      const check = scenario
        .getChecks()
        .find((c) => c.id === 'sep-2207-client-metadata-grant-types');

      expect(check?.status).toBe('SUCCESS');
      expect(check?.details?.registrationMethod).toBe('CIMD');
      expect(check?.details?.grantTypes).toBe(
        'authorization_code refresh_token'
      );
    } finally {
      await scenario.stop();
      await cimd.close();
    }
  });

  it('warns when CIMD document omits refresh_token', async () => {
    const cimd = await startCimdServer(200, {
      grant_types: ['authorization_code']
    });
    const scenario = new OfflineAccessScopeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      await authorizeWithCimd(serverUrl, cimd.url);
      const check = scenario
        .getChecks()
        .find((c) => c.id === 'sep-2207-client-metadata-grant-types');

      expect(check?.status).toBe('WARNING');
      expect(check?.details?.registrationMethod).toBe('CIMD');
    } finally {
      await scenario.stop();
      await cimd.close();
    }
  });

  it('records fetchFailed INFO when CIMD metadata returns non-OK status', async () => {
    const cimd = await startCimdServer(404);
    const scenario = new OfflineAccessScopeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      await authorizeWithCimd(serverUrl, cimd.url);
      const check = scenario
        .getChecks()
        .find((c) => c.id === 'sep-2207-client-metadata-grant-types');

      expect(check?.status).toBe('INFO');
      expect(check?.details?.registrationMethod).toBe('CIMD');
      expect(check?.details?.fetchFailed).toBe(true);
      expect(check?.details?.httpStatus).toBe(404);
    } finally {
      await scenario.stop();
      await cimd.close();
    }
  });
});
