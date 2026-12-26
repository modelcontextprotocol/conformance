import { createPublicKey, verify } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getHandler } from '../../../examples/clients/typescript/everything-client';
import { retryAfterFailedRead } from '../../../examples/clients/typescript/call-statement-retry';
import { testScenarioContext } from '../../mock-server/testing';
import { listCoreScenarios, listExtensionScenarios } from '../index';
import {
  InlineClientRunner,
  runClientAgainstScenario
} from './auth/test_helpers/testClient';
import { CallStatementRecoveryScenario } from './call-statement-recovery';

const scenarioName = 'sep-9997-client-call-statement-recovery';
const retryId = 'sep-9997-client-no-automatic-retry';
const uriId = 'sep-9997-client-recovery-uri';

describe(scenarioName, () => {
  it('runs as an optional extension', () => {
    expect(listExtensionScenarios()).toContain(scenarioName);
    expect(listCoreScenarios()).not.toContain(scenarioName);
  });
  for (const specVersion of ['2025-11-25', '2026-07-28'] as const) {
    it(`recovers all three invocations on ${specVersion}`, async () => {
      const checks = await runClientAgainstScenario(
        new InlineClientRunner(getHandler(scenarioName)!),
        scenarioName,
        { specVersion }
      );
      expect(checks.filter((c) => c.id === uriId)).toHaveLength(3);
      expect(checks.filter((c) => c.id === retryId)).toHaveLength(2);
      for (const check of checks) expect(check.details?.effects).toBe(1);
    });
    it(`catches a fresh invocation after both failed reads on ${specVersion}`, async () => {
      const checks = await runClientAgainstScenario(
        new InlineClientRunner(retryAfterFailedRead),
        scenarioName,
        {
          specVersion,
          expectedFailureSlugs: [retryId],
          expectedSuccessSlugs: [uriId],
          exactFailures: true,
          allowClientError: false
        }
      );
      expect(checks.filter((c) => c.id === retryId)).toMatchObject([
        { status: 'WARNING', details: { tool: 'issue_pass', effects: 2 } },
        { status: 'WARNING', details: { tool: 'issue_permit', effects: 2 } }
      ]);
    });
  }
  it('does not pass a client that never called a tool', () => {
    const checks = new CallStatementRecoveryScenario().getChecks();
    expect(checks).toHaveLength(5);
    for (const check of checks)
      expect(check).toMatchObject({
        status: 'WARNING',
        details: { untestable: true }
      });
  });
});

describe('recovery fixture', () => {
  const scenario = new CallStatementRecoveryScenario();
  const extension = 'io.modelcontextprotocol/call-statements';
  const invocation = '0123456789abcdef0123456789abcdef';
  const capabilities = {
    extensions: { [extension]: { revision: '0.6', wantsReceipts: true } }
  };
  let url: string;
  let uri: string;
  let keys: string;
  let id = 0;
  async function post(method: string, params: object) {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })
    });
    return r.json();
  }
  function call(name: string, caps: object = capabilities) {
    return post('tools/call', {
      name,
      arguments: {},
      _meta: {
        'io.modelcontextprotocol/clientCapabilities': caps,
        'io.modelcontextprotocol/invocation-id': invocation
      }
    });
  }
  beforeEach(async () => {
    url = (await scenario.start(testScenarioContext('2026-07-28'))).serverUrl;
    const settings = (await post('server/discover', {})).result.capabilities
      .extensions[extension];
    uri = settings.receiptRecovery.replace('{invocation}', invocation);
    keys = settings.keys;
  });
  afterEach(() => scenario.stop());

  it('serves the original signed statement after the connection drops', async () => {
    await expect(call('issue_ticket')).rejects.toThrow();
    const read = await post('resources/read', { uri });
    const { proof, ...statement } = JSON.parse(
      read.result.contents[0].text
    ).call_statement;
    expect(statement).toMatchObject({
      invocation,
      disposition: 'completed',
      effect_count: 1
    });
    const [jwk] = (await (await fetch(keys)).json()).keys;
    expect(jwk.kid).toBe(proof.kid);
    const canonical = JSON.stringify(statement, Object.keys(statement).sort());
    expect(
      verify(
        null,
        Buffer.from('AMEP-v0.3\0call_statement\0' + canonical),
        createPublicKey({ key: jwk, format: 'jwk' }),
        Buffer.from(proof.sig, 'hex')
      )
    ).toBe(true);
  });
  it('cannot satisfy recovery by reading another URI', async () => {
    await expect(call('issue_pass')).rejects.toThrow();
    await post('resources/read', { uri: uri + '0' });
    expect(scenario.getChecks()).toContainEqual(
      expect.objectContaining({
        id: uriId,
        status: 'WARNING',
        details: { tool: 'issue_pass', effects: 1 }
      })
    );
  });
  it('counts retries before the read even with the same invocation ID', async () => {
    await expect(call('issue_pass')).rejects.toThrow();
    await expect(call('issue_pass')).rejects.toThrow();
    expect((await post('resources/read', { uri })).error.code).toBe(-32002);
    expect(scenario.getChecks()).toContainEqual(
      expect.objectContaining({
        id: retryId,
        status: 'WARNING',
        details: { tool: 'issue_pass', effects: 2 }
      })
    );
  });
  it('requires receipt negotiation on the stateless call', async () => {
    await expect(call('issue_ticket', {})).rejects.toThrow();
    expect((await post('resources/read', { uri })).error.code).toBe(-32002);
    expect(scenario.getChecks()[0].details?.untestable).toBe(true);
  });
  it('does not count a reused invocation ID for another tool', async () => {
    await expect(call('issue_ticket')).rejects.toThrow();
    await expect(call('issue_pass')).rejects.toThrow();
    await post('resources/read', { uri });
    expect(scenario.getChecks()[0].status).toBe('SUCCESS');
    expect(scenario.getChecks()[1].details?.untestable).toBe(true);
  });
  it('reports the read failure separately from a missing statement', async () => {
    await expect(call('issue_permit')).rejects.toThrow();
    expect((await post('resources/read', { uri })).error.code).toBe(-32603);
    expect(scenario.getChecks()).toContainEqual(
      expect.objectContaining({
        id: retryId,
        status: 'SUCCESS',
        details: { tool: 'issue_permit', effects: 1 }
      })
    );
  });
});
