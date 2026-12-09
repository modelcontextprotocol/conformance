import { describe, it, expect } from 'vitest';
import { testScenarioContext } from '../../mock-server/testing';
import { InitializeScenario } from './initialize';

async function rpc(serverUrl: string, method: string, params?: object) {
  const response = await fetch(serverUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  return (await response.json()).result;
}

const initialize = async (serverUrl: string, protocolVersion: string) =>
  (
    await rpc(serverUrl, 'initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' }
    })
  ).protocolVersion as string;

const initializationCheck = (scenario: InitializeScenario) =>
  scenario.getChecks().find((c) => c.id === 'mcp-client-initialization');

describe('initialize scenario version negotiation', () => {
  it.each(['2025-06-18', '2025-11-25'])(
    'echoes negotiable version %s and passes the client',
    async (protocolVersion) => {
      const scenario = new InitializeScenario();
      const { serverUrl } = await scenario.start(testScenarioContext());
      try {
        expect(await initialize(serverUrl, protocolVersion)).toBe(
          protocolVersion
        );
        expect(initializationCheck(scenario)?.status).toBe('SUCCESS');
      } finally {
        await scenario.stop();
      }
    }
  );

  // initialize is a stateful handshake, so the answer is never a stateless
  // version. Offering one is still allowed: the client continues at the
  // version the server answered with.
  it('answers an offered 2026-07-28 with 2025-11-25 and passes a client that proceeds at it', async () => {
    const scenario = new InitializeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      expect(await initialize(serverUrl, '2026-07-28')).toBe('2025-11-25');
      expect(await rpc(serverUrl, 'tools/list')).toEqual({ tools: [] });
      const check = initializationCheck(scenario);
      expect(check?.status).toBe('SUCCESS');
      expect(check?.details?.protocolVersionSent).toBe('2026-07-28');
    } finally {
      await scenario.stop();
    }
  });

  it('answers an unknown version with 2025-11-25 and fails the client', async () => {
    const scenario = new InitializeScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      expect(await initialize(serverUrl, 'bogus')).toBe('2025-11-25');
      const check = initializationCheck(scenario);
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain(
        'Version mismatch: expected 2025-11-25, got bogus'
      );
    } finally {
      await scenario.stop();
    }
  });
});
