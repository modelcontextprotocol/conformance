import { describe, test, expect, vi, afterAll } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  descriptor,
  startEventsFixture,
  type EventsFixtureOptions
} from './negative-fixture';
import { createCa } from './tls';

// The events extension is defined against the 2026-07-28 stateless wire.
const STATELESS = '2026-07-28' as const;

/**
 * `events-webhook` against a server that verifies the callback inside
 * `events/subscribe`, the way the TypeScript SDK's events server does.
 *
 * Without a reachable callback every subscribe fails the handshake, so the
 * subscription rows can't be graded. With `EVENTS_RECEIVER_CA_DIR` set, the
 * scenario subscribes callbacks on its own https receiver, and the handshake
 * succeeds for a server that trusts the CA.
 *
 * The scenario reads the variable when its module is first evaluated, so each
 * case imports it afresh after stubbing.
 */

type Imported = {
  Scenario: typeof import('./webhook').EventsWebhookScenario;
  testContext: typeof import('../../../connection/testing').testContext;
  takeWireViolations: typeof import('../../../validation/wire-schema').takeWireViolations;
};

async function importWith(caDir: string): Promise<Imported> {
  vi.stubEnv('EVENTS_RESTART_WAIT_MS', '1500');
  vi.stubEnv('EVENTS_GC_WAIT_MS', '2000');
  vi.stubEnv('EVENTS_RECEIVER_CA_DIR', caDir);
  vi.resetModules();
  const [scenario, testing, wire] = await Promise.all([
    import('./webhook'),
    import('../../../connection/testing'),
    import('../../../validation/wire-schema')
  ]);
  return {
    Scenario: scenario.EventsWebhookScenario,
    testContext: testing.testContext,
    takeWireViolations: wire.takeWireViolations
  };
}

afterAll(() => {
  vi.unstubAllEnvs();
});

async function run(caDir: string, opts: EventsFixtureOptions) {
  const mod = await importWith(caDir);
  const fixture = await startEventsFixture(opts);
  try {
    const checks = await new mod.Scenario().run(
      mod.testContext(fixture.url, STATELESS)
    );
    mod.takeWireViolations();
    return {
      checks: new Map(checks.map((c) => [c.id, c])),
      leaked: fixture.liveSubscriptions()
    };
  } finally {
    await fixture.close();
  }
}

async function caDir(): Promise<{ dir: string; ca: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'events-ca-test-'));
  const ca = await createCa();
  await writeFile(path.join(dir, 'ca.pem'), ca.cert);
  await writeFile(path.join(dir, 'ca-key.pem'), ca.key);
  return { dir, ca: ca.cert };
}

/** A server that runs the handshake before it answers `events/subscribe`. */
function verifyingServer(trustCa?: string): EventsFixtureOptions {
  return {
    capability: { listChanged: true },
    descriptors: [
      descriptor({ name: 'hook.event', delivery: ['webhook'] }),
      descriptor({ name: 'poll.only', delivery: ['poll'] })
    ],
    delivery: { synchronousVerification: true, sendEvent: false, trustCa }
  };
}

/** Rows that need a subscribe to succeed, so a failed handshake hides them. */
const NEEDS_SUBSCRIBE = [
  'sep-3415-subscribe-key-composition',
  'sep-3415-subscribe-key-immutable',
  'sep-3415-subscribe-idempotent-upsert',
  'sep-3415-subscribe-id-derived',
  'sep-3415-subscribe-response-cursor',
  'sep-3415-subscribe-response-truncated',
  'sep-3415-subscribe-refresh-before-present',
  'sep-3415-ttl-refresh-before-lte-suggestion',
  'sep-3415-unsubscribe-by-key',
  'sep-3415-unsubscribe-empty-result'
] as const;

const TIMEOUT = 60_000;

describe('events-webhook over the https receiver', () => {
  test(
    'a server that verifies on subscribe and trusts the CA gets its subscription rows graded',
    async () => {
      const { dir, ca } = await caDir();
      const { checks, leaked } = await run(dir, verifyingServer(ca));
      for (const id of NEEDS_SUBSCRIBE) {
        expect(checks.get(id)?.status, id).toBe('SUCCESS');
      }
      expect(leaked).toEqual([]);
    },
    TIMEOUT
  );

  test(
    'a server that verifies on subscribe but does not trust the CA leaves those rows ungraded',
    async () => {
      const { dir } = await caDir();
      const { checks } = await run(dir, verifyingServer());
      for (const id of NEEDS_SUBSCRIBE) {
        expect(checks.get(id)?.status, id).not.toBe('SUCCESS');
      }
    },
    TIMEOUT
  );

  test(
    'a server that refuses loopback gets its subscription rows graded through the origin control',
    async () => {
      const { dir, ca } = await caDir();
      const { checks, leaked } = await run(dir, {
        ...verifyingServer(ca),
        subscribe: {
          rejectNonRoutableUrl: true,
          allowCallbackOriginControl: true
        }
      });
      for (const id of NEEDS_SUBSCRIBE) {
        expect(checks.get(id)?.status, id).toBe('SUCCESS');
      }
      expect(leaked).toEqual([]);
    },
    TIMEOUT
  );

  test(
    'a CA directory with a certificate but no key reports why',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'events-ca-test-'));
      await writeFile(path.join(dir, 'ca.pem'), (await createCa()).cert);
      const { checks } = await run(dir, verifyingServer());
      const check = checks.get('sep-3415-subscribe-key-composition');
      expect(check?.details?.untestable).toBe(true);
      expect(check?.errorMessage).toContain('EVENTS_RECEIVER_CA_DIR');
      expect(check?.errorMessage).toContain('has ca.pem but not ca-key.pem');
    },
    TIMEOUT
  );
});
