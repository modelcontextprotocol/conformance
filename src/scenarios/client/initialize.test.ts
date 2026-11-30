import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { testScenarioContext } from '../../mock-server/testing';
import { InitializeScenario } from './initialize';
import { LATEST_SPEC_VERSION } from '../../types';

async function postJson(
  url: string,
  body: object,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify(body)
  });
}

describe('initialize client scenario', () => {
  it('passes http-protocol-version-header for a conformant SDK client and is idempotent', async () => {
    const scenario = new InitializeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());

    try {
      const client = new Client(
        { name: 'test-client', version: '1.0.0' },
        { capabilities: {} }
      );
      const transport = new StreamableHTTPClientTransport(new URL(serverUrl));
      await client.connect(transport);
      await client.listTools();
      await transport.close();

      const first = scenario.getChecks();
      const headerCheck = first.find(
        (c) => c.id === 'http-protocol-version-header'
      );
      expect(headerCheck).toMatchObject({
        id: 'http-protocol-version-header',
        status: 'SUCCESS',
        details: {
          expectedVersion: LATEST_SPEC_VERSION
        }
      });

      const second = scenario.getChecks();
      expect(second).toHaveLength(first.length);
    } finally {
      await scenario.stop();
    }
  });

  it('fails http-protocol-version-header when a subsequent request omits the header', async () => {
    const scenario = new InitializeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());

    try {
      const initRes = await postJson(serverUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_SPEC_VERSION,
          capabilities: {},
          clientInfo: { name: 'broken-client', version: '1.0.0' }
        }
      });
      expect(initRes.status).toBe(200);

      const notifyRes = await postJson(serverUrl, {
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      });
      expect(notifyRes.status).toBe(202);

      const headerCheck = scenario
        .getChecks()
        .find((c) => c.id === 'http-protocol-version-header');
      expect(headerCheck).toMatchObject({
        status: 'FAILURE',
        errorMessage: expect.stringContaining(
          'missing MCP-Protocol-Version header'
        )
      });
    } finally {
      await scenario.stop();
    }
  });

  it('fails http-protocol-version-header when a subsequent request sends the wrong version', async () => {
    const scenario = new InitializeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());

    try {
      await postJson(serverUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_SPEC_VERSION,
          capabilities: {},
          clientInfo: { name: 'mismatch-client', version: '1.0.0' }
        }
      });

      await postJson(
        serverUrl,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {}
        },
        { 'mcp-protocol-version': '2025-03-26' }
      );

      const headerCheck = scenario
        .getChecks()
        .find((c) => c.id === 'http-protocol-version-header');
      expect(headerCheck).toMatchObject({
        status: 'FAILURE',
        errorMessage: expect.stringContaining(
          `expected '${LATEST_SPEC_VERSION}', got '2025-03-26'`
        )
      });
    } finally {
      await scenario.stop();
    }
  });

  it('fails as untestable when no subsequent HTTP request arrives after initialize', async () => {
    const scenario = new InitializeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());

    try {
      await postJson(serverUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_SPEC_VERSION,
          capabilities: {},
          clientInfo: { name: 'early-exit-client', version: '1.0.0' }
        }
      });

      const headerCheck = scenario
        .getChecks()
        .find((c) => c.id === 'http-protocol-version-header');
      expect(headerCheck).toMatchObject({
        status: 'FAILURE',
        details: { untestable: true }
      });
      expect(headerCheck?.errorMessage).toMatch(/^Not testable: /);
    } finally {
      await scenario.stop();
    }
  });
});
