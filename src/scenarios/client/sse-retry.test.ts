import { describe, it, expect } from 'vitest';
import { testScenarioContext } from '../../mock-server/testing';
import { SSERetryScenario } from './sse-retry';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function callToolAndWaitForClose(serverUrl: string) {
  const response = await fetch(serverUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'test_reconnection', arguments: {} }
    })
  });
  await response.text();
}

describe('sse-retry scenario', () => {
  it('does not count a pre-close standalone GET stream as a reconnection and stops promptly', async () => {
    const scenario = new SSERetryScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    const controller = new AbortController();
    try {
      const standalone = await fetch(serverUrl, {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
        signal: controller.signal
      });
      const reader = standalone.body!.getReader();
      await reader.read();

      await callToolAndWaitForClose(serverUrl);

      const checks = scenario.getChecks();
      const reconnect = checks.find(
        (c) => c.id === 'client-sse-graceful-reconnect'
      );
      const timing = checks.find((c) => c.id === 'client-sse-retry-timing');

      expect(reconnect?.status).toBe('FAILURE');
      expect(timing).toBeUndefined();
    } finally {
      await Promise.race([
        scenario.stop(),
        sleep(1000).then(() => {
          throw new Error(
            'scenario.stop() hung with open keep-alive GET stream'
          );
        })
      ]);
      controller.abort();
    }
  });

  it('measures retry timing from the post-close GET reconnection rather than an earlier standalone GET', async () => {
    const scenario = new SSERetryScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    const controller = new AbortController();
    try {
      const standalone = await fetch(serverUrl, {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
        signal: controller.signal
      });
      await standalone.body!.getReader().read();

      await callToolAndWaitForClose(serverUrl);
      await sleep(500);

      const reconnectRes = await fetch(serverUrl, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'last-event-id': 'event-1'
        },
        signal: controller.signal
      });
      await reconnectRes.body!.getReader().read();

      const checks = scenario.getChecks();
      const reconnect = checks.find(
        (c) => c.id === 'client-sse-graceful-reconnect'
      );
      const timing = checks.find((c) => c.id === 'client-sse-retry-timing');
      const lastEventId = checks.find(
        (c) => c.id === 'client-sse-last-event-id'
      );

      expect(reconnect?.status).toBe('SUCCESS');
      expect(timing?.status).toBe('SUCCESS');
      expect(timing?.details?.actualDelayMs).toBeGreaterThanOrEqual(450);
      expect(lastEventId?.status).toBe('SUCCESS');
    } finally {
      controller.abort();
      await scenario.stop();
    }
  });
});
