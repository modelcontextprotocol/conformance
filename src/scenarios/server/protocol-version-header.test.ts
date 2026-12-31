import { testContext } from '../../connection/testing';
import { ServerProtocolVersionHeaderScenario } from './protocol-version-header';

describe('ServerProtocolVersionHeaderScenario', () => {
  const serverUrl = 'http://localhost:3000/mcp';
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function jsonResponse(
    body: unknown,
    status = 200,
    headers: Record<string, string> = {}
  ) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers }
    });
  }

  function mockServer(
    options: { controlStatus?: number; badStatus?: number } = {}
  ) {
    const { controlStatus = 200, badStatus = 400 } = options;
    fetchMock.mockImplementation((_url, init) => {
      if (init.method === 'DELETE') {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') {
        return Promise.resolve(
          jsonResponse(
            {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: body.params.protocolVersion,
                capabilities: {},
                serverInfo: { name: 'mock', version: '1.0.0' }
              }
            },
            200,
            { 'mcp-session-id': 'session-1' }
          )
        );
      }
      if (body.method === 'notifications/initialized') {
        return Promise.resolve(new Response(null, { status: 202 }));
      }
      const version = init.headers['MCP-Protocol-Version'];
      const isBad = version !== '2025-11-25';
      return Promise.resolve(
        jsonResponse(
          { jsonrpc: '2.0', id: body.id, result: { tools: [] } },
          isBad ? badStatus : controlStatus
        )
      );
    });
  }

  it('passes the control request and all invalid header cases', async () => {
    mockServer();

    const checks = await new ServerProtocolVersionHeaderScenario().run(
      testContext(serverUrl, '2025-11-25')
    );

    expect(checks.map((c) => c.id)).toEqual([
      'server-protocol-version-header-control',
      'server-protocol-version-header-malformed',
      'server-protocol-version-header-unsupported-past',
      'server-protocol-version-header-unsupported-future'
    ]);
    expect(checks.every((c) => c.status === 'SUCCESS')).toBe(true);

    const toolsCalls = fetchMock.mock.calls.filter(
      ([, init]) =>
        typeof init.body === 'string' &&
        JSON.parse(init.body).method === 'tools/list'
    );
    expect(toolsCalls).toHaveLength(4);
    expect(
      toolsCalls.map(([, init]) => init.headers['MCP-Protocol-Version'])
    ).toEqual([
      '2025-11-25',
      'invalid-protocol-version',
      '2000-01-01',
      '2099-01-01'
    ]);
    for (const [, init] of toolsCalls) {
      expect(init.headers['mcp-session-id']).toBe('session-1');
    }
  });

  it('fails invalid header cases when the server accepts bad headers', async () => {
    mockServer({ badStatus: 200 });

    const checks = await new ServerProtocolVersionHeaderScenario().run(
      testContext(serverUrl, '2025-11-25')
    );

    expect(checks[0]?.status).toBe('SUCCESS');
    for (const c of checks.slice(1)) {
      expect(c.status).toBe('FAILURE');
      expect(c.errorMessage).toContain('Expected HTTP 400');
    }
  });

  it('reports untestable checks when the control request is rejected', async () => {
    mockServer({ controlStatus: 400 });

    const checks = await new ServerProtocolVersionHeaderScenario().run(
      testContext(serverUrl, '2025-11-25')
    );

    expect(checks[0]?.status).toBe('FAILURE');
    for (const c of checks.slice(1)) {
      expect(c.status).toBe('FAILURE');
      expect(c.details).toMatchObject({ untestable: true });
      expect(c.errorMessage).toContain('Not testable:');
    }
  });
});
