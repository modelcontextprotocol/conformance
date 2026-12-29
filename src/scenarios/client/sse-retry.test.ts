import { describe, it, expect } from 'vitest';
import { testScenarioContext } from '../../mock-server/testing';
import { SSERetryScenario } from './sse-retry';

async function rpcResponse(serverUrl: string, method: string) {
  const response = await fetch(serverUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method })
  });
  return response.json();
}

describe('sse-retry scenario unknown methods', () => {
  it('returns -32601 for unknown methods and {} for ping', async () => {
    const scenario = new SSERetryScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      const discover = await rpcResponse(serverUrl, 'server/discover');
      expect(discover.result).toBeUndefined();
      expect(discover.error?.code).toBe(-32601);

      const ping = await rpcResponse(serverUrl, 'ping');
      expect(ping.error).toBeUndefined();
      expect(ping.result).toEqual({});
    } finally {
      await scenario.stop();
    }
  });
});
