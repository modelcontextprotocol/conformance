import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AuthorizationServerCimdScenario } from './authorization-server-cimd.js';
import { request } from 'undici';
import { createServer } from 'net';
import { startCallbackServer } from '../authorization-server/auth/helpers/createCallbackServer';

vi.mock('../authorization-server/auth/helpers/createCallbackServer', () => ({
  startCallbackServer: vi.fn()
}));

const mockedStartCallbackServer = vi.mocked(startCallbackServer);

const SERVER_URL = 'https://example.com';
const AUTHORIZATION_ENDPOINT = `${SERVER_URL}/auth`;

const METADATA_CIMD = {
  issuer: SERVER_URL,
  authorization_endpoint: AUTHORIZATION_ENDPOINT,
  token_endpoint: `${SERVER_URL}/token`,
  client_id_metadata_document_supported: true
};

const METADATA_NO_CIMD = {
  issuer: SERVER_URL,
  authorization_endpoint: AUTHORIZATION_ENDPOINT,
  token_endpoint: `${SERVER_URL}/token`
};

const DETAILS_CIMD = {
  'authorization-server-metadata-endpoint': {
    body: METADATA_CIMD
  }
};

const DETAILS_NO_CIMD = {
  'authorization-server-metadata-endpoint': {
    body: METADATA_NO_CIMD
  }
};

/** Find a free loopback port for the scenario's document server. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function options(port: number, cimdDocumentBaseUrl?: string) {
  return {
    url: SERVER_URL,
    port,
    ...(cimdDocumentBaseUrl ? { cimdDocumentBaseUrl } : {})
  };
}

/**
 * Mock the interactive callback server. Each round's implementation may
 * simulate the AS fetching a document first (the real document server is
 * running), then resolves with the canned callback URL.
 */
function mockCallbackRounds(
  scenario: AuthorizationServerCimdScenario,
  rounds: Array<{
    fetchUrl?: string;
    onFetch?: (body: unknown) => void;
    callback: (state: string) => string;
  }>
) {
  const waitForCallback = vi.fn();
  for (const round of rounds) {
    waitForCallback.mockImplementationOnce(async () => {
      if (round.fetchUrl) {
        const res = await request(round.fetchUrl, { method: 'GET' });
        const body = (await res.body.json()) as unknown;
        round.onFetch?.(body);
      }
      return round.callback((scenario as any).state);
    });
  }
  mockedStartCallbackServer.mockReturnValue({
    waitForCallback,
    close: vi.fn()
  } as any);
}

function codeCallback(port: number) {
  return (state: string) =>
    `http://127.0.0.1:${port}/callback?code=abc&state=${state}`;
}

function errorCallback(port: number, error = 'invalid_client') {
  return (state: string) =>
    `http://127.0.0.1:${port}/callback?error=${error}&state=${state}`;
}

describe('AuthorizationServerCimdScenario', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns SKIPPED when the AS does not advertise CIMD support', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const checks = await scenario.run(options(3100), DETAILS_NO_CIMD);

    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('SKIPPED');
    expect(checks[0].errorMessage).toContain(
      'does not advertise client_id_metadata_document_supported'
    );
  });

  it('returns SKIPPED when no --cimd-document-base-url is passed', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const checks = await scenario.run(options(3100), DETAILS_CIMD);

    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe('SKIPPED');
    expect(checks[0].errorMessage).toContain('--cimd-document-base-url');
  });

  it('returns FAILURE when metadata details are missing', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const port = await freePort();
    const checks = await scenario.run(
      options(port, `http://127.0.0.1:${port}`),
      {}
    );

    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].errorMessage).toContain(
      'authorization-server-metadata-endpoint'
    );
  });

  it('returns FAILURE for a non-https public base URL', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const checks = await scenario.run(
      options(3100, 'http://documents.example.com'),
      DETAILS_CIMD
    );

    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].errorMessage).toContain('https');
  });

  it('returns FAILURE for a loopback base URL without a port', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const checks = await scenario.run(
      options(3100, 'http://127.0.0.1'),
      DETAILS_CIMD
    );

    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].errorMessage).toContain('must include a port');
  });

  it('serves a valid document and a mismatched document whose client_id names the valid URL', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const docPort = await freePort();
    const callbackPort = await freePort();
    const baseUrl = `http://127.0.0.1:${docPort}`;
    const validUrl = `${baseUrl}/valid/client-metadata.json`;
    const mismatchedUrl = `${baseUrl}/mismatched/client-metadata.json`;

    let validDoc: Record<string, unknown> | undefined;
    let mismatchedDoc: Record<string, unknown> | undefined;
    mockCallbackRounds(scenario, [
      {
        fetchUrl: validUrl,
        onFetch: (body) => {
          validDoc = body as Record<string, unknown>;
        },
        callback: codeCallback(callbackPort)
      },
      {
        fetchUrl: mismatchedUrl,
        onFetch: (body) => {
          mismatchedDoc = body as Record<string, unknown>;
        },
        callback: errorCallback(callbackPort)
      }
    ]);

    const checks = await scenario.run(
      options(callbackPort, baseUrl),
      DETAILS_CIMD
    );

    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('SUCCESS');
    expect((checks[0].details as any).fetches).toEqual({
      valid: 1,
      mismatched: 1
    });

    // The valid document names its own URL; the mismatched document names
    // the valid document's URL instead of its own.
    expect(validDoc?.client_id).toBe(validUrl);
    expect(mismatchedDoc?.client_id).toBe(validUrl);
  });

  it('returns FAILURE when the AS issues a code for the mismatched document', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const docPort = await freePort();
    const callbackPort = await freePort();
    const baseUrl = `http://127.0.0.1:${docPort}`;
    const validUrl = `${baseUrl}/valid/client-metadata.json`;
    const mismatchedUrl = `${baseUrl}/mismatched/client-metadata.json`;

    mockCallbackRounds(scenario, [
      { fetchUrl: validUrl, callback: codeCallback(callbackPort) },
      { fetchUrl: mismatchedUrl, callback: codeCallback(callbackPort) }
    ]);

    const checks = await scenario.run(
      options(callbackPort, baseUrl),
      DETAILS_CIMD
    );

    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe('cimd-client-id-mismatch');
    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].errorMessage).toContain(mismatchedUrl);
    expect(checks[0].errorMessage).toContain(validUrl);
  });

  it('returns FAILURE (untestable) when the AS refuses without fetching the document', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const docPort = await freePort();
    const callbackPort = await freePort();
    const baseUrl = `http://127.0.0.1:${docPort}`;
    const validUrl = `${baseUrl}/valid/client-metadata.json`;

    mockCallbackRounds(scenario, [
      { fetchUrl: validUrl, callback: codeCallback(callbackPort) },
      // Probe round: no fetch — the AS refused without ever reading the doc.
      { callback: errorCallback(callbackPort) }
    ]);

    const checks = await scenario.run(
      options(callbackPort, baseUrl),
      DETAILS_CIMD
    );

    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].errorMessage).toContain('Not testable');
    expect((checks[0].details as any).untestable).toBe(true);
  });

  it('returns FAILURE (untestable) when the control authorization fails', async () => {
    const scenario = new AuthorizationServerCimdScenario();
    const docPort = await freePort();
    const callbackPort = await freePort();
    const baseUrl = `http://127.0.0.1:${docPort}`;

    mockCallbackRounds(scenario, [
      { callback: errorCallback(callbackPort, 'access_denied') }
    ]);

    const checks = await scenario.run(
      options(callbackPort, baseUrl),
      DETAILS_CIMD
    );

    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe('FAILURE');
    expect(checks[0].errorMessage).toContain('Not testable');
    expect(checks[0].errorMessage).toContain('control authorization');
    expect((checks[0].details as any).untestable).toBe(true);
  });
});
