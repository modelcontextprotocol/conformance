/**
 * A server that declares Events but whose events/list fails for some other
 * reason is graded, never skipped. Only "declares nothing and answers
 * -32601" means the extension is absent. Luca's cases on conformance PR 521:
 * a routing-header -32020, a step-up 403, and an invalid-request -32600.
 */
import { describe, test, expect } from 'vitest';
import { testContext } from '../../../connection/testing';
import { takeWireViolations } from '../../../validation/wire-schema';
import type { ConformanceCheck } from '../../../types';
import { EventsDiscoveryScenario } from './discovery';
import { EventsPollScenario } from './poll';
import { EventsPushScenario } from './push';
import { EventsWebhookScenario } from './webhook';
import { EventsWebhookDeliveryScenario } from './webhook-delivery';
import {
  descriptor,
  startEventsFixture,
  type EventsFixtureOptions
} from './negative-fixture';

const STATELESS = '2026-07-28' as const;

type Runnable = {
  run(ctx: ReturnType<typeof testContext>): Promise<ConformanceCheck[]>;
};

async function checksFor(scenario: Runnable, opts: EventsFixtureOptions) {
  const fixture = await startEventsFixture(opts);
  try {
    const checks = await scenario.run(testContext(fixture.url, STATELESS));
    takeWireViolations();
    return checks;
  } finally {
    await fixture.close();
  }
}

const DECLARED: EventsFixtureOptions = {
  capability: { listChanged: true },
  descriptors: [descriptor({ delivery: ['poll', 'push', 'webhook'] })]
};

const failures: Array<[string, EventsFixtureOptions]> = [
  [
    '-32020 HeaderMismatch',
    { listError: { code: -32020, message: 'HeaderMismatch' } }
  ],
  ['a step-up HTTP 403', { listHttpStatus: 403 }],
  [
    '-32600 InvalidRequest',
    { listError: { code: -32600, message: 'Invalid Request' } }
  ]
];

const scenarios: Array<[string, () => Runnable]> = [
  ['events-discovery', () => new EventsDiscoveryScenario()],
  ['events-poll', () => new EventsPollScenario()],
  ['events-push', () => new EventsPushScenario()],
  ['events-webhook', () => new EventsWebhookScenario()],
  ['events-webhook-delivery', () => new EventsWebhookDeliveryScenario()]
];

describe.concurrent('a declared server whose events/list fails', () => {
  for (const [what, broken] of failures) {
    for (const [name, make] of scenarios) {
      test(`${name}: ${what} is graded red, never skipped as absent`, async () => {
        const checks = await checksFor(make(), { ...DECLARED, ...broken });
        const skippedAsAbsent = checks.filter(
          (c) =>
            c.status === 'SKIPPED' &&
            (c.errorMessage ?? '').includes('the extension is optional')
        );
        expect(skippedAsAbsent.map((c) => c.id)).toEqual([]);
        expect(
          checks.some((c) => c.status === 'FAILURE'),
          checks.map((c) => `${c.id}=${c.status}`).join(', ')
        ).toBe(true);
      });
    }
  }
});

test('an undeclared server answering events/list with an error is not told it serves events', async () => {
  const checks = await checksFor(new EventsDiscoveryScenario(), {
    listError: { code: -32020, message: 'HeaderMismatch' }
  });
  const byId = new Map(checks.map((c) => [c.id, c]));
  const cap = byId.get('sep-3415-capability-events-object');
  expect(cap?.status).toBe('SKIPPED');
  expect(cap?.errorMessage).toContain('rather than a catalog');
  expect(byId.get('sep-3415-fallback-method-not-found')?.status).toBe(
    'FAILURE'
  );
});
