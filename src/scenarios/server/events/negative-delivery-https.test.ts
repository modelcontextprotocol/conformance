import { describe, test, expect, vi, afterAll } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  descriptor,
  startEventsFixture,
  type DeliveryBehaviour,
  type EventsFixtureOptions
} from './negative-fixture';
import { createCa } from './tls';

// The events extension is defined against the 2026-07-28 stateless wire.
const STATELESS = '2026-07-28' as const;

/**
 * `events-webhook-delivery` with `EVENTS_RECEIVER_CA_DIR` set, so the receiver
 * serves https with a leaf that directory's CA signs.
 *
 * The scenario reads the variable when its module is first evaluated, so each
 * case imports it afresh after stubbing, the same way negative-push stubs its
 * watch window. The cases run one after another for that reason.
 */

type Imported = {
  Scenario: typeof import('./webhook-delivery').EventsWebhookDeliveryScenario;
  testContext: typeof import('../../../connection/testing').testContext;
  takeWireViolations: typeof import('../../../validation/wire-schema').takeWireViolations;
};

async function importWith(caDir: string): Promise<Imported> {
  vi.stubEnv('EVENTS_DELIVERY_WAIT_MS', '1500');
  vi.stubEnv('EVENTS_DELIVERY_SETTLE_MS', '2000');
  vi.stubEnv('EVENTS_WEBHOOK_CALLBACK_BASE', '');
  vi.stubEnv('EVENTS_RECEIVER_CA_DIR', caDir);
  vi.resetModules();
  const [scenario, testing, wire] = await Promise.all([
    import('./webhook-delivery'),
    import('../../../connection/testing'),
    import('../../../validation/wire-schema')
  ]);
  return {
    Scenario: scenario.EventsWebhookDeliveryScenario,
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
    return new Map(checks.map((c) => [c.id, c]));
  } finally {
    await fixture.close();
  }
}

/** A CA directory with a CA already in it, as a caller would prepare one. */
async function caDir(): Promise<{ dir: string; ca: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'events-ca-test-'));
  const ca = await createCa();
  await writeFile(path.join(dir, 'ca.pem'), ca.cert);
  await writeFile(path.join(dir, 'ca-key.pem'), ca.key);
  return { dir, ca: ca.cert };
}

function delivering(delivery: DeliveryBehaviour): EventsFixtureOptions {
  return {
    capability: { listChanged: true },
    descriptors: [descriptor({ name: 'hook.event', delivery: ['webhook'] })],
    delivery: { followUpEvents: 2, ...delivery }
  };
}

const TIMEOUT = 60_000;

describe('the https receiver', () => {
  test(
    'a server that trusts the CA gets deliveries, and the run names the CA',
    async () => {
      const { dir, ca } = await caDir();
      const checks = await run(dir, delivering({ trustCa: ca }));
      const post = checks.get('sep-3415-delivery-post-json');
      expect(post?.status).toBe('SUCCESS');
      expect(String(post?.details?.receiver)).toMatch(
        /^https:\/\/127\.0\.0\.1:\d+$/
      );
      expect(post?.details?.caPath).toBe(path.join(dir, 'ca.pem'));
    },
    TIMEOUT
  );

  test(
    'a server that reads the well-known document over https passes without challenging',
    async () => {
      const { dir, ca } = await caDir();
      const checks = await run(
        dir,
        delivering({ trustCa: ca, verifyViaWellKnown: true, verify: false })
      );
      const check = checks.get(
        'sep-3415-verification-required-before-delivery'
      );
      expect(check?.status).toBe('SUCCESS');
      expect(check?.details?.via).toBe(
        '/.well-known/mcp-webhook-receiver.json'
      );
    },
    TIMEOUT
  );

  test(
    'a server that reads the document for its path and handshakes elsewhere gets the handshake rows graded',
    async () => {
      const { dir, ca } = await caDir();
      const checks = await run(
        dir,
        delivering({
          trustCa: ca,
          verifyViaWellKnown: true,
          handshakeWhenUncovered: true,
          verify: false
        })
      );
      expect(
        checks.get('sep-3415-verification-required-before-delivery')?.details
          ?.via
      ).toBe('/.well-known/mcp-webhook-receiver.json');
      for (const id of [
        'sep-3415-verification-challenge-echo',
        'sep-3415-verification-failure-error',
        'sep-3415-error-callback-endpoint-error'
      ]) {
        expect(checks.get(id)?.status, id).toBe('SUCCESS');
      }
    },
    TIMEOUT
  );

  test(
    'a server that dials loopback and then fails the handshake does not pass URL validation',
    async () => {
      const { dir } = await caDir();
      const checks = await run(
        dir,
        delivering({ synchronousVerification: true })
      );
      const check = checks.get('sep-3415-ssrf-validate-callback-url');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('only after connecting');
    },
    TIMEOUT
  );

  test(
    'a server that refuses loopback before dialling still passes URL validation',
    async () => {
      const { dir, ca } = await caDir();
      const checks = await run(dir, {
        ...delivering({ trustCa: ca, synchronousVerification: true }),
        subscribe: { rejectNonRoutableUrl: true }
      });
      expect(checks.get('sep-3415-ssrf-validate-callback-url')?.status).toBe(
        'SUCCESS'
      );
    },
    TIMEOUT
  );

  test(
    'an empty CA directory gets a CA written into it',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'events-ca-test-'));
      const checks = await run(dir, delivering({}));
      const post = checks.get('sep-3415-delivery-post-json');
      expect(post?.details?.caPath).toBe(path.join(dir, 'ca.pem'));
      expect(await readFile(path.join(dir, 'ca.pem'), 'utf8')).toContain(
        'BEGIN CERTIFICATE'
      );
    },
    TIMEOUT
  );

  test(
    'a CA directory with a certificate but no key reports why',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'events-ca-test-'));
      await writeFile(path.join(dir, 'ca.pem'), (await createCa()).cert);
      const checks = await run(dir, delivering({}));
      const post = checks.get('sep-3415-delivery-post-json');
      expect(post?.details?.untestable).toBe(true);
      expect(post?.errorMessage).toContain('EVENTS_RECEIVER_CA_DIR');
      expect(post?.errorMessage).toContain('has ca.pem but not ca-key.pem');
    },
    TIMEOUT
  );
});
