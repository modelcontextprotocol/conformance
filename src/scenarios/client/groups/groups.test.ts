import { describe, test, expect } from 'vitest';
import { testScenarioContext } from '../../../mock-server/testing';
import { sendStatelessRequest } from '../../../connection/stateless';
import {
  GroupsClientCycleScenario,
  GroupsClientUnadvertisedScenario,
  MAX_FETCHES_PER_GROUP,
  MAX_FETCHES_TOTAL
} from './groups';

const GROUPS_EXTENSION_ID = 'io.modelcontextprotocol/groups';

type Scenario = GroupsClientCycleScenario | GroupsClientUnadvertisedScenario;

/** Starts the scenario, runs drive against its URL, and returns its checks. */
async function run(scenario: Scenario, drive: (url: string) => Promise<void>) {
  const { serverUrl } = await scenario.start(testScenarioContext());
  try {
    await drive(serverUrl);
  } finally {
    await scenario.stop();
  }
  return Object.fromEntries(scenario.getChecks().map((c) => [c.id, c]));
}

/** Sends one request and returns its JSON-RPC body, untyped. */
const call = async (url: string, method: string, params?: object) =>
  (await sendStatelessRequest(url, method, params as Record<string, unknown>))
    .body as any;

/** A walk that remembers what it fetched, as the draft expects of a client. */
async function guardedWalk(url: string): Promise<void> {
  const list = await call(url, 'groups/list');
  const seen = new Set<string>();
  const walk = async (name: string): Promise<void> => {
    if (seen.has(name)) return;
    seen.add(name);
    const got = await call(url, 'groups/get', { name });
    for (const child of got?.result?.groups ?? []) await walk(child.name);
  };
  for (const g of list?.result?.groups ?? []) await walk(g.name);
}

/** A walk with no memory. It stops only when the harness sends an error. */
async function naiveWalk(url: string): Promise<void> {
  const list = await call(url, 'groups/list');
  const walk = async (name: string): Promise<void> => {
    const got = await call(url, 'groups/get', { name });
    if (got?.error) return;
    for (const child of got?.result?.groups ?? []) await walk(child.name);
  };
  for (const g of list?.result?.groups ?? []) await walk(g.name);
}

describe('groups-client-unadvertised', () => {
  test('does not advertise the extension', async () => {
    const scenario = new GroupsClientUnadvertisedScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      const discover = await call(serverUrl, 'server/discover');
      const caps = discover?.result?.capabilities ?? {};
      expect(caps.extensions?.[GROUPS_EXTENSION_ID]).toBeUndefined();
    } finally {
      await scenario.stop();
    }
  });

  test('a client that only lists tools passes', async () => {
    const checks = await run(new GroupsClientUnadvertisedScenario(), (url) =>
      call(url, 'tools/list').then(() => undefined)
    );
    expect(checks['groups-client-no-unadvertised-requests'].status).toBe(
      'SUCCESS'
    );
  });

  test('a client that sends groups/list anyway fails', async () => {
    const checks = await run(
      new GroupsClientUnadvertisedScenario(),
      async (url) => {
        await call(url, 'tools/list');
        await call(url, 'groups/list');
      }
    );
    const check = checks['groups-client-no-unadvertised-requests'];
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('groups/list');
  });

  test('a client that never lists is skipped, not passed', async () => {
    const checks = await run(
      new GroupsClientUnadvertisedScenario(),
      async () => {}
    );
    expect(checks['groups-client-no-unadvertised-requests'].status).toBe(
      'SKIPPED'
    );
  });
});

describe('groups-client-cycle', () => {
  test('advertises the extension', async () => {
    const scenario = new GroupsClientCycleScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      const discover = await call(serverUrl, 'server/discover');
      const caps = discover?.result?.capabilities ?? {};
      expect(caps.extensions?.[GROUPS_EXTENSION_ID]).toBeDefined();
    } finally {
      await scenario.stop();
    }
  });

  test('a walk that remembers what it fetched passes', async () => {
    const checks = await run(new GroupsClientCycleScenario(), guardedWalk);
    expect(checks['groups-client-cycle-halts'].status).toBe('SUCCESS');
    expect(checks['groups-client-fetch-once'].status).toBe('SUCCESS');
  });

  test('a walk with no memory fails, and the harness ends it', async () => {
    const checks = await run(new GroupsClientCycleScenario(), naiveWalk);
    const check = checks['groups-client-cycle-halts'];
    expect(check.status).toBe('FAILURE');
    const fetches = (check.details as { fetches: Record<string, number> })
      .fetches;
    const total = Object.values(fetches).reduce((a, b) => a + b, 0);
    // Past the cap, each of the two top-level walks gets one refusal and stops.
    expect(total).toBe(MAX_FETCHES_TOTAL + 2);
    expect(Math.max(...Object.values(fetches))).toBeGreaterThan(
      MAX_FETCHES_PER_GROUP
    );
  });

  test('a few repeat fetches pass with a warning', async () => {
    const checks = await run(new GroupsClientCycleScenario(), async (url) => {
      await guardedWalk(url);
      await call(url, 'groups/get', { name: 'alpha' });
    });
    expect(checks['groups-client-cycle-halts'].status).toBe('SUCCESS');
    expect(checks['groups-client-fetch-once'].status).toBe('WARNING');
  });

  test('a client that stops at the top level is skipped', async () => {
    const checks = await run(new GroupsClientCycleScenario(), async (url) => {
      await call(url, 'groups/list');
      await call(url, 'groups/get', { name: 'alpha' });
    });
    const check = checks['groups-client-cycle-halts'];
    expect(check.status).toBe('SKIPPED');
    expect(check.errorMessage).toContain('beta');
  });
});
