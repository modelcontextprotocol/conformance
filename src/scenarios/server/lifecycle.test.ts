import { testContext } from '../../connection/testing';
import { ServerInitializeScenario } from './lifecycle';
import { connectToServer } from '../../connection/sdk-client';

vi.mock('../../connection/sdk-client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../connection/sdk-client')>();
  return {
    ...actual,
    connectToServer: vi.fn()
  };
});

function jsonInitResponse(
  protocolVersion: string,
  headers: Record<string, string> = {}
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion,
        capabilities: {},
        serverInfo: { name: 'test-server', version: '1.0.0' }
      }
    }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...headers
      }
    }
  );
}

function sseInitResponse(
  protocolVersion: string,
  headers: Record<string, string> = {},
  onCancel?: () => void
): Response {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion,
      capabilities: {},
      serverInfo: { name: 'test-server', version: '1.0.0' }
    }
  });
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(`event: message\ndata: ${payload}\n\n`)
      );
      // Keep stream open to verify the reader cancels after the first message
    },
    cancel() {
      onCancel?.();
    }
  });
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      ...headers
    }
  });
}

describe('ServerInitializeScenario', () => {
  const serverUrl = 'http://localhost:3000/mcp';
  const closeMock = vi.fn().mockResolvedValue(undefined);
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(connectToServer).mockResolvedValue({
      client: {} as any,
      close: closeMock
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns INFO when the server does not provide an MCP-Session-Id header', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'));

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl)
    );

    expect(connectToServer).toHaveBeenCalledWith(
      serverUrl,
      {},
      testContext(serverUrl).specVersion
    );
    expect(closeMock).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      serverUrl,
      expect.objectContaining({
        method: 'POST'
      })
    );

    expect(checks).toHaveLength(4);
    expect(checks[0]?.id).toBe('server-initialize');
    expect(checks[0]?.status).toBe('SUCCESS');
    expect(checks[1]).toMatchObject({
      id: 'server-session-id-visible-ascii',
      status: 'INFO',
      details: {
        message:
          'Server did not provide an MCP-Session-Id header (session ID is optional)'
      }
    });
    expect(checks[2]).toMatchObject({
      id: 'server-version-echo',
      status: 'SUCCESS',
      details: {
        requestedVersion: '2025-11-25',
        returnedVersion: '2025-11-25'
      }
    });
    expect(checks[3]).toMatchObject({
      id: 'server-version-negotiate',
      status: 'SUCCESS',
      details: {
        requestedVersion: '1999-01-01',
        returnedVersion: '2025-11-25'
      }
    });
  });

  it('returns SUCCESS when the server provides a visible ASCII session ID', async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      if ((init as RequestInit | undefined)?.method === 'DELETE') {
        return new Response(null);
      }
      return jsonInitResponse('2025-11-25', {
        'mcp-session-id': 'session-123_ABC'
      });
    });

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl)
    );

    expect(checks[1]).toMatchObject({
      id: 'server-session-id-visible-ascii',
      status: 'SUCCESS',
      details: {
        sessionId: 'session-123_ABC'
      }
    });
  });

  it('returns FAILURE when the server provides a non-ASCII session ID', async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      if ((init as RequestInit | undefined)?.method === 'DELETE') {
        return new Response(null);
      }
      return jsonInitResponse('2025-11-25', {
        'mcp-session-id': 'session-123-é'
      });
    });

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl)
    );

    expect(checks[1]).toMatchObject({
      id: 'server-session-id-visible-ascii',
      status: 'FAILURE',
      errorMessage:
        'Session ID contains characters outside visible ASCII range (0x21-0x7E)',
      details: {
        sessionId: 'session-123-é'
      }
    });
  });

  it('sends an HTTP DELETE with the issued session ID to terminate raw sessions', async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      if ((init as RequestInit | undefined)?.method === 'DELETE') {
        return new Response(null);
      }
      return jsonInitResponse('2025-11-25', {
        'mcp-session-id': 'session-123_ABC'
      });
    });

    await new ServerInitializeScenario().run(testContext(serverUrl));

    const deleteCalls = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE'
    );
    expect(deleteCalls).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledWith(
      serverUrl,
      expect.objectContaining({
        method: 'DELETE',
        headers: expect.objectContaining({
          'mcp-session-id': 'session-123_ABC'
        })
      })
    );
  });

  it('does not send DELETE when the server did not assign a session ID', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'));

    await new ServerInitializeScenario().run(testContext(serverUrl));

    const deleteCalls = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE'
    );
    expect(deleteCalls).toHaveLength(0);
  });

  it('bounds all raw initialize probes with AbortSignal timeouts', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'));

    await new ServerInitializeScenario().run(testContext(serverUrl));

    const postCalls = fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST'
    );
    expect(postCalls).toHaveLength(3);
    for (const [, init] of postCalls) {
      expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('cancels the probe response body so an SSE answer does not leak the connection', async () => {
    // `Accept` on the probe includes `text/event-stream`, so a server is free
    // to answer with a stream that stays open. Only the header is read, so the
    // body has to be released explicitly.
    const cancelSessionProbe = vi.fn().mockResolvedValue(undefined);
    const body = new ReadableStream({
      start() {
        // Never enqueue, never close: an SSE stream awaiting its first event.
      },
      cancel: cancelSessionProbe
    });
    const cancelEchoStream = vi.fn();
    const cancelNegotiateStream = vi.fn();

    fetchMock
      .mockResolvedValueOnce(
        new Response(body, {
          headers: {
            'content-type': 'text/event-stream',
            'mcp-session-id': 'session-123_ABC'
          }
        })
      )
      .mockResolvedValueOnce(new Response(null)) // DELETE for session probe
      .mockResolvedValueOnce(
        sseInitResponse('2025-11-25', {}, cancelEchoStream)
      )
      .mockResolvedValueOnce(
        sseInitResponse('2025-11-25', {}, cancelNegotiateStream)
      );

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl)
    );

    expect(cancelSessionProbe).toHaveBeenCalled();
    expect(cancelEchoStream).toHaveBeenCalled();
    expect(cancelNegotiateStream).toHaveBeenCalled();
    expect(checks[1]).toMatchObject({
      id: 'server-session-id-visible-ascii',
      status: 'SUCCESS'
    });
    expect(checks[2]).toMatchObject({
      id: 'server-version-echo',
      status: 'SUCCESS'
    });
    expect(checks[3]).toMatchObject({
      id: 'server-version-negotiate',
      status: 'SUCCESS'
    });
  });

  it('fails server-version-echo when the server responds with a different version', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(jsonInitResponse('2025-03-26'))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'));

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl, '2025-11-25')
    );

    expect(checks.find((c) => c.id === 'server-version-echo')).toMatchObject({
      status: 'FAILURE',
      errorMessage: expect.stringContaining('2025-03-26')
    });
  });

  it('fails server-version-negotiate when the server echoes the unsupported version', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'))
      .mockResolvedValueOnce(jsonInitResponse('1999-01-01'));

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl, '2025-11-25')
    );

    expect(
      checks.find((c) => c.id === 'server-version-negotiate')
    ).toMatchObject({
      status: 'FAILURE',
      errorMessage: expect.stringContaining(
        'echoed unsupported protocolVersion'
      )
    });
  });

  it('fails server-version-negotiate when the server returns a JSON-RPC error', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            error: { code: -32602, message: 'Unsupported protocol version' }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl, '2025-11-25')
    );

    expect(
      checks.find((c) => c.id === 'server-version-negotiate')
    ).toMatchObject({
      status: 'FAILURE',
      errorMessage: expect.stringContaining('JSON-RPC error')
    });
  });

  it('warns on server-version-negotiate when the server returns an unrecognized future YYYY-MM-DD version', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'))
      .mockResolvedValueOnce(jsonInitResponse('2027-01-15'));

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl, '2025-11-25')
    );

    expect(
      checks.find((c) => c.id === 'server-version-negotiate')
    ).toMatchObject({
      status: 'WARNING',
      details: {
        requestedVersion: '1999-01-01',
        returnedVersion: '2027-01-15'
      }
    });
  });

  it('fails server-version-negotiate when the server returns a non-date version string', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(jsonInitResponse('2025-11-25'))
      .mockResolvedValueOnce(jsonInitResponse('not-a-version'));

    const checks = await new ServerInitializeScenario().run(
      testContext(serverUrl, '2025-11-25')
    );

    expect(
      checks.find((c) => c.id === 'server-version-negotiate')
    ).toMatchObject({
      status: 'FAILURE',
      errorMessage: expect.stringContaining('invalid protocolVersion')
    });
  });
});
