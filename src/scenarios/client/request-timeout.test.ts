import { describe, test, expect } from 'vitest';
import {
  runClientAgainstScenario,
  InlineClientRunner
} from './auth/test_helpers/testClient';
import { getHandler } from '../../../examples/clients/typescript/everything-client';
import {
  statelessRequest,
  useStatelessLifecycle
} from '../../../examples/clients/typescript/helpers/mcpSession';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { runClient as noCancelClient } from '../../../examples/clients/typescript/request-timeout-no-cancel';

const SCENARIO = 'client-request-timeout';
const CHECKS = [
  'client-cancels-timed-out-request',
  'client-request-timeout-per-request'
];

/** Calls the hung tool once per entry, cancelling each after that many ms. */
function clientCancellingAfter(...timeouts: number[]) {
  return async (serverUrl: string) => {
    const call = { name: 'test_hung_tool', arguments: {} };
    if (useStatelessLifecycle()) {
      for (const ms of timeouts) {
        await statelessRequest(serverUrl, 'tools/call', call, (url, init) =>
          fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
        ).catch(() => {});
      }
    } else {
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(serverUrl))
      );
      for (const timeout of timeouts) {
        await client.callTool(call, undefined, { timeout }).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 200));
      await client.close();
    }
    await new Promise((r) => setTimeout(r, 200));
  };
}

describe.each(['2025-11-25', '2026-07-28'] as const)(
  'client-request-timeout at %s',
  (specVersion) => {
    test('everything-client cancels at the per-request timeout', async () => {
      const clientFn = getHandler(SCENARIO);
      expect(clientFn).toBeDefined();
      const checks = await runClientAgainstScenario(
        new InlineClientRunner(clientFn!),
        SCENARIO,
        { specVersion }
      );
      const cancel = checks.find((c) => c.id === CHECKS[0]);
      expect(cancel?.details?.cancelledBy).toBe(
        specVersion === '2025-11-25'
          ? 'notifications/cancelled'
          : 'response stream closed'
      );
    }, 15_000);

    test('a client that never cancels gets WARNING on both checks', async () => {
      const checks = await runClientAgainstScenario(
        new InlineClientRunner(noCancelClient),
        SCENARIO,
        { specVersion, expectedFailureSlugs: CHECKS, exactFailures: true }
      );
      for (const id of CHECKS) {
        expect(checks.find((c) => c.id === id)?.status).toBe('WARNING');
      }
    }, 15_000);

    test('a retry right after the cancel does not hide it', async () => {
      await runClientAgainstScenario(
        new InlineClientRunner(clientCancellingAfter(1000, 100)),
        SCENARIO,
        { specVersion, expectedSuccessSlugs: CHECKS }
      );
    }, 15_000);

    test('cancelling at another timeout fails only the per-request check', async () => {
      await runClientAgainstScenario(
        new InlineClientRunner(clientCancellingAfter(2400)),
        SCENARIO,
        {
          specVersion,
          expectedFailureSlugs: [CHECKS[1]],
          exactFailures: true,
          expectedSuccessSlugs: [CHECKS[0]]
        }
      );
    }, 15_000);

    test('dropping the call before the timeout is not a pass', async () => {
      await runClientAgainstScenario(
        new InlineClientRunner(clientCancellingAfter(100)),
        SCENARIO,
        { specVersion, expectedFailureSlugs: CHECKS, exactFailures: true }
      );
    }, 15_000);

    test('a client that never calls the tool is untestable', async () => {
      const checks = await runClientAgainstScenario(
        new InlineClientRunner(async () => {}),
        SCENARIO,
        { specVersion, expectedFailureSlugs: CHECKS, exactFailures: true }
      );
      for (const id of CHECKS) {
        const check = checks.find((c) => c.id === id);
        expect(check?.status).toBe('WARNING');
        expect(check?.details?.untestable).toBe(true);
      }
    }, 15_000);
  }
);
