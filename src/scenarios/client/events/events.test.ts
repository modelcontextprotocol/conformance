/**
 * The everything-client passes every events-client-* scenario, and each
 * broken client in events-broken-clients.ts turns exactly its own checks red.
 * "Exactly" is asserted rather than "at least", because a broken client that
 * also flips a neighbouring check would leave the two indistinguishable.
 */
import { describe, test, expect } from 'vitest';
import { testScenarioContext } from '../../../mock-server/testing';
import type { ConformanceCheck, SpecVersion } from '../../../types';
import { getHandler } from '../../../../examples/clients/typescript/everything-client';
import * as broken from '../../../../examples/clients/typescript/events-broken-clients';
import type { Scenario } from '../../../types';
import { EventsClientPollScenario } from './poll';
import { EventsClientPushScenario } from './push';
import { EventsClientWebhookScenario } from './webhook';
import { EventsClientNoExtensionScenario } from './no-extension';
import { EventsClientMcpParamScenario } from './mcp-param';

type Client = (serverUrl: string) => Promise<void>;

/**
 * A fresh scenario per run, so the tests can share nothing and run
 * concurrently. The scenarios are timed (up to 10s each), and run one after
 * another the file takes minutes.
 */
const SCENARIOS: Record<string, () => Scenario> = {
  'events-client-poll': () => new EventsClientPollScenario(),
  'events-client-push': () => new EventsClientPushScenario(),
  'events-client-webhook': () => new EventsClientWebhookScenario(),
  'events-client-no-extension': () => new EventsClientNoExtensionScenario(),
  'events-client-mcp-param': () => new EventsClientMcpParamScenario()
};

async function run(
  client: Client,
  name: string,
  specVersion?: SpecVersion
): Promise<ConformanceCheck[]> {
  const scenario = SCENARIOS[name]();
  const ctx = testScenarioContext(specVersion);
  const urls = await scenario.start(ctx);
  // Inline clients read the runner's env, which concurrent tests share. Every
  // scenario here sets the same keys, and durationMs is the only per-scenario
  // value, so it travels through the context the client reads at start.
  process.env.MCP_CONFORMANCE_PROTOCOL_VERSION = ctx.specVersion;
  process.env.MCP_CONFORMANCE_CONTEXT = JSON.stringify(urls.context ?? {});
  try {
    await client(urls.serverUrl);
    return scenario.getChecks();
  } finally {
    await scenario.stop();
  }
}

function red(checks: ConformanceCheck[]): string[] {
  return checks
    .filter((c) => c.status === 'FAILURE' || c.status === 'WARNING')
    .map((c) => c.id)
    .sort();
}

// The two lifecycles: initialize, and the stateless server/discover wire.
const STATEFUL = '2025-11-25' as const;
const STATELESS = '2026-07-28' as const;

const TIMEOUT = 20000;

describe.concurrent('events client scenarios', () => {
  // Both lifecycles: a 2026-07-28 client connects with `server/discover`,
  // which the base class answers before the scenario's handler sees it.
  test.each(
    (
      [
        ['events-client-poll', 10],
        ['events-client-push', 5],
        ['events-client-webhook', 3],
        ['events-client-no-extension', 1],
        ['events-client-mcp-param', 3]
      ] as const
    ).flatMap(([name, count]) =>
      [STATEFUL, STATELESS].map((v) => [name, v, count] as const)
    )
  )(
    'everything-client passes every check in %s at %s',
    async (name, version, count) => {
      const checks = await run(getHandler(name)!, name, version as SpecVersion);
      expect(checks.length).toBe(count);
      expect(red(checks)).toEqual([]);
    },
    TIMEOUT
  );

  test.each([
    [
      'noDrainOnHasMore',
      'events-client-poll',
      ['sep-3415-client-poll-drain-on-has-more']
    ],
    [
      'ignoresNextPollMs',
      'events-client-poll',
      ['sep-3415-client-poll-respects-next-poll-ms']
    ],
    ['noPollFloor', 'events-client-poll', ['sep-3415-client-poll-floor']],
    [
      'dropsTruncatedCursor',
      'events-client-poll',
      ['sep-3415-client-truncated-persists-fresh-cursor']
    ],
    [
      'replaysNullCursor',
      'events-client-poll',
      ['sep-3415-client-null-cursor-not-replayed']
    ],
    [
      'failsOnAbsentCursor',
      'events-client-poll',
      ['sep-3415-client-cursor-absent-tolerated']
    ],
    [
      'ignoresListChanged',
      'events-client-poll',
      ['sep-3415-client-relist-on-list-changed']
    ],
    // With no listen stream the notification has no channel, so the re-list
    // row reports untestable alongside the opt-in row.
    [
      'neverListens',
      'events-client-poll',
      [
        'sep-3415-client-listen-opt-in',
        'sep-3415-client-relist-on-list-changed'
      ],
      STATELESS
    ],
    [
      'refreshesAfterExpiry',
      'events-client-webhook',
      ['sep-3415-client-refresh-before-expiry']
    ],
    [
      'replaysNullCursor',
      'events-client-webhook',
      ['sep-3415-client-null-cursor-not-replayed']
    ],
    [
      'replaysNullCursor',
      'events-client-push',
      ['sep-3415-client-null-cursor-not-replayed']
    ],
    // A client that never reconnects also never sends a reconnect cursor, so
    // the null-cursor row reports untestable alongside the reconnect row.
    [
      'neverReconnects',
      'events-client-push',
      [
        'sep-3415-client-null-cursor-not-replayed',
        'sep-3415-client-stream-reconnect-with-cursor'
      ]
    ],
    [
      'dropsStreamOnError',
      'events-client-push',
      ['sep-3415-client-stream-survives-error']
    ],
    [
      'reopensAfterTerminated',
      'events-client-push',
      ['sep-3415-client-no-reopen-after-terminated']
    ],
    [
      'ignoresExtensionGate',
      'events-client-no-extension',
      ['sep-3415-client-no-events-without-extension']
    ],
    // With no header at all, the non-ASCII type's sentinel is missing too.
    [
      'omitsMcpName',
      'events-client-poll',
      ['sep-3415-client-mcp-name-base64', 'sep-3415-client-mcp-name-set'],
      STATELESS
    ],
    [
      'omitsMcpName',
      'events-client-push',
      ['sep-3415-client-mcp-name-set'],
      STATELESS
    ],
    [
      'omitsMcpName',
      'events-client-webhook',
      ['sep-3415-client-mcp-name-set'],
      STATELESS
    ],
    // Without any Mcp-Param header, the retry after HeaderMismatch can't carry
    // the renamed one either, so the re-list row turns red with the set row.
    [
      'omitsMcpParam',
      'events-client-mcp-param',
      [
        'sep-3415-client-mcp-param-relist-on-mismatch',
        'sep-3415-client-mcp-param-set'
      ],
      STATELESS
    ],
    [
      'keepsInvalidHeaderType',
      'events-client-mcp-param',
      ['sep-3415-client-mcp-param-invalid-excluded'],
      STATELESS
    ],
    [
      'noRelistOnHeaderMismatch',
      'events-client-mcp-param',
      ['sep-3415-client-mcp-param-relist-on-mismatch'],
      STATELESS
    ],
    [
      'sendsRawMcpName',
      'events-client-poll',
      ['sep-3415-client-mcp-name-base64'],
      STATELESS
    ]
  ] as const)(
    '%s against %s turns exactly %j red',
    async (client, name, expected, version?: SpecVersion) => {
      const checks = await run(
        broken[client as keyof typeof broken],
        name,
        version
      );
      expect(red(checks)).toEqual([...expected].sort());
    },
    TIMEOUT
  );
});
