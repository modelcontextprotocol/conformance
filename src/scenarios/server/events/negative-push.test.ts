import { describe, test, expect, vi, beforeAll, afterAll } from 'vitest';
// The events extension is defined against the 2026-07-28 stateless wire.
const STATELESS = '2026-07-28' as const;
import {
  descriptor,
  startEventsFixture,
  type CatalogBehaviour,
  type EventsFixtureOptions,
  type StreamBehaviour
} from './negative-fixture';

/**
 * Negative controls for `events-push`.
 *
 * A passing run against kitchen-sink proves the scenario does not
 * false-positive. It does not prove any check catches anything, which is what
 * these are for: each case pairs the conformant fixture with one broken in
 * exactly one way and asserts the check flips.
 *
 * Four rows report untestable against both real implementations, because no
 * client can ask a server to fail upstream, lose its replay window, terminate a
 * subscription or close a stream. The fixture can do all four on demand, so
 * they are graded here rather than only declared — which is the only evidence
 * that those checks work at all.
 *
 * `EVENTS_PUSH_WATCH_MS` is stubbed down from 35s, since the scenario reads it
 * when the module is first evaluated, and `vi.resetModules()` before the dynamic
 * import is what makes the stub land regardless of whether another test file
 * imported the scenario first. Two catches follow from that. A reset registry
 * hands back a second copy of the connection module, and `err instanceof
 * JsonRpcError` is false across two copies of the same class, so the run context
 * has to come from the same fresh graph as the scenario rather than a static
 * import up here. And the window is fixed at import, so one graph means one
 * window.
 *
 * The fast cases share one 900ms graph, imported once, and run concurrently:
 * each builds its own fixture on its own port and touches nothing shared. The
 * single case that has to outlast the 30s cadence the document permits takes its
 * own graph, sequentially, at the foot of the file — a `resetModules()` while
 * the concurrent cases were still running would pull their graph out from under
 * them.
 */

/** The window every case uses, except the one that needs to outlast 30s. */
const FAST_WATCH_MS = 900;

type Imported = {
  Scenario: typeof import('./push').EventsPushScenario;
  testContext: typeof import('../../../connection/testing').testContext;
  takeWireViolations: typeof import('../../../validation/wire-schema').takeWireViolations;
};

/** The scenario, with one watch window, in its own module registry. */
async function importWith(watchMs: number): Promise<Imported> {
  vi.stubEnv('EVENTS_PUSH_WATCH_MS', String(watchMs));
  vi.resetModules();
  const [scenario, testing, wire] = await Promise.all([
    import('./push'),
    import('../../../connection/testing'),
    import('../../../validation/wire-schema')
  ]);
  return {
    Scenario: scenario.EventsPushScenario,
    testContext: testing.testContext,
    takeWireViolations: wire.takeWireViolations
  };
}

let fast: Imported;

beforeAll(async () => {
  fast = await importWith(FAST_WATCH_MS);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

async function pushChecks(opts: EventsFixtureOptions, using: Imported = fast) {
  const fixture = await startEventsFixture(opts);
  try {
    const checks = await new using.Scenario().run(
      using.testContext(fixture.url, STATELESS)
    );
    // Drained so an intentionally malformed frame does not trip the global
    // vitest hook; these tests assert on the check, not the wire validator.
    using.takeWireViolations();
    return new Map(checks.map((c) => [c.id, c]));
  } finally {
    await fixture.close();
  }
}

/** A push-capable catalog, which is the only thing this scenario selects on. */
function pushFixture(stream: StreamBehaviour = {}): EventsFixtureOptions {
  return {
    capability: { listChanged: true },
    descriptors: [descriptor({ name: 'push.event', delivery: ['push'] })],
    stream
  };
}

describe.concurrent('events/stream opening', () => {
  test('the conformant fixture passes every gradeable row', async () => {
    const checks = await pushChecks(pushFixture());
    for (const id of [
      'sep-3415-stream-implemented',
      'sep-3415-stream-active-confirmation',
      'sep-3415-stream-subscription-id-meta',
      'sep-3415-stream-event-notification',
      'sep-3415-stream-carries-only-event-notifications',
      'sep-3415-stream-heartbeat-required',
      'sep-3415-stream-heartbeat-granted',
      'sep-3415-stream-heartbeat-carries-cursor',
      'sep-3415-stream-heartbeat-interval',
      'sep-3415-stream-heartbeat-not-sse-comment',
      'sep-3415-stream-cancel-stops-delivery',
      'sep-3415-stream-exempt-from-concurrency-cap',
      'sep-3415-stream-error-before-open'
    ]) {
      expect(checks.get(id)?.status, id).toBe('SUCCESS');
    }
  });

  test('a server with no push-capable type skips the push rows and still grades the unsupported-mode row', async () => {
    const checks = await pushChecks({
      capability: { listChanged: true },
      descriptors: [descriptor()]
    });
    const check = checks.get('sep-3415-stream-implemented');
    expect(check?.status).toBe('SKIPPED');
    expect(check?.errorMessage).toContain('No event type advertises');
    // Push is optional per event type, so no row is red for not offering it,
    // the catalog rows included.
    for (const c of checks.values()) {
      expect(['SUCCESS', 'SKIPPED'], `${c.id}: ${c.errorMessage}`).toContain(
        c.status
      );
    }
    for (const id of [
      'sep-3415-truncated-false-when-no-replay',
      'sep-3415-removal-error-not-found',
      'sep-3415-removal-error-schema-changed',
      'sep-3415-removal-additive-no-terminate',
      'sep-3415-removal-terminates-subscriptions'
    ]) {
      expect(checks.get(id)?.status, id).toBe('SKIPPED');
    }
    expect(checks.get('sep-3415-stream-mode-unsupported')?.status).toBe(
      'SUCCESS'
    );
    expect(new Set(checks.keys()).size).toBe(checks.size);
  });

  const ROW = 'sep-3415-stream-mode-unsupported';
  const withPollOnly = (
    stream: StreamBehaviour = {}
  ): EventsFixtureOptions => ({
    ...pushFixture(stream),
    descriptors: [
      descriptor({ name: 'push.event', delivery: ['push'] }),
      descriptor({ name: 'poll.only', delivery: ['poll'] })
    ]
  });

  test('a type that declines push is refused with -32026', async () => {
    const checks = await pushChecks(withPollOnly());
    expect(checks.get(ROW)?.status, checks.get(ROW)?.errorMessage).toBe(
      'SUCCESS'
    );
  });

  // The defect in #1417: the stream handler gated on whether the source could
  // stream, not on what its descriptor declared.
  test('streaming a type that declines push fails the row', async () => {
    const checks = await pushChecks(withPollOnly({ acceptNonPushType: true }));
    expect(checks.get(ROW)?.status).toBe('FAILURE');
    expect(checks.get(ROW)?.errorMessage).toContain('opened a stream');
  });

  test('a poll-only server still grades the unsupported-mode row', async () => {
    const checks = await pushChecks({
      capability: { listChanged: true },
      descriptors: [descriptor({ name: 'poll.only', delivery: ['poll'] })]
    });
    expect(checks.get(ROW)?.status).toBe('SUCCESS');
  });

  test('with every type offering push, the row is untestable', async () => {
    const checks = await pushChecks(pushFixture());
    expect(checks.get(ROW)?.details?.untestable).toBe(true);
  });

  test('a server that declares nothing and serves nothing skips the suite', async () => {
    const checks = await pushChecks({
      listError: { code: -32601, message: 'Method not found' }
    });
    for (const check of checks.values()) {
      expect(check.status).toBe('SKIPPED');
    }
  });

  test('answering events/stream with a JSON result rather than a stream fails', async () => {
    const checks = await pushChecks(pushFixture({ answerJson: true }));
    const check = checks.get('sep-3415-stream-implemented');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('expected an SSE stream');
    // And nothing on the stream is reported green just because it was silent.
    expect(checks.get('sep-3415-stream-heartbeat-required')?.status).toBe(
      'FAILURE'
    );
    expect(
      checks.get('sep-3415-stream-heartbeat-required')?.details?.untestable
    ).toBe(true);
  });

  test('refusing a valid subscription outright fails and names the code', async () => {
    const checks = await pushChecks(
      pushFixture({ error: { code: -32025, message: 'ResourceExhausted' } })
    );
    const check = checks.get('sep-3415-stream-implemented');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('-32025');
  });

  test('opening a stream for an unknown event type fails error-before-open', async () => {
    const checks = await pushChecks(pushFixture({ acceptAnyName: true }));
    const check = checks.get('sep-3415-stream-error-before-open');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('did not answer a JSON-RPC error');
  });

  test('answering an unknown type with -32026 rather than NotFound warns', async () => {
    const checks = await pushChecks({
      ...pushFixture(),
      unknownNameCode: -32026
    });
    const check = checks.get('sep-3415-stream-error-before-open');
    expect(check?.status).toBe('WARNING');
    expect(check?.errorMessage).toContain('-32023 NotFound');
  });
});

describe.concurrent('the active confirmation', () => {
  test('no confirmation at all fails', async () => {
    const checks = await pushChecks(pushFixture({ omitActive: true }));
    const check = checks.get('sep-3415-stream-active-confirmation');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('notifications/events/active');
  });

  test('a numeric cursor on the confirmation fails', async () => {
    const checks = await pushChecks(
      pushFixture({ activeParams: { cursor: 42 } })
    );
    const check = checks.get('sep-3415-stream-active-confirmation');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('`cursor` is');
  });

  test('a string truncated flag fails', async () => {
    const checks = await pushChecks(
      pushFixture({ activeParams: { truncated: 'no' } })
    );
    const check = checks.get('sep-3415-stream-active-confirmation');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('`truncated` is');
  });
});

describe.concurrent('the correlation id', () => {
  // The divergence this row exists for: mcpkit puts the id in params.requestId,
  // mirroring the sketch's own push examples, where the document requires the
  // SEP-2575 `_meta` spelling. A client holding two streams cannot route by
  // what the document tells it to read.
  test('params.requestId instead of _meta fails and names the key', async () => {
    const checks = await pushChecks(pushFixture({ correlation: 'requestId' }));
    const check = checks.get('sep-3415-stream-subscription-id-meta');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain(
      'io.modelcontextprotocol/subscriptionId'
    );
  });

  test('no correlation id at all fails', async () => {
    const checks = await pushChecks(pushFixture({ correlation: 'none' }));
    expect(checks.get('sep-3415-stream-subscription-id-meta')?.status).toBe(
      'FAILURE'
    );
  });
});

describe.concurrent('what rides the stream', () => {
  test('a non-events notification fails and names the method', async () => {
    const checks = await pushChecks(
      pushFixture({ foreignNotification: 'notifications/message' })
    );
    const check = checks.get(
      'sep-3415-stream-carries-only-event-notifications'
    );
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('notifications/message');
  });

  test('a malformed occurrence fails the event row', async () => {
    const checks = await pushChecks(
      pushFixture({ eventParams: { timestamp: 'last tuesday' } })
    );
    const check = checks.get('sep-3415-stream-event-notification');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('EventOccurrence');
  });

  test('a stream that delivers nothing reports the event row untestable', async () => {
    const checks = await pushChecks(pushFixture({ eventAfterMs: 0 }));
    const check = checks.get('sep-3415-stream-event-notification');
    expect(check?.status).toBe('FAILURE');
    expect(check?.details?.untestable).toBe(true);
  });
});

describe.concurrent('the heartbeat', () => {
  test('a numeric cursor on the heartbeat fails', async () => {
    const checks = await pushChecks(
      pushFixture({ heartbeatParams: { cursor: 42 } })
    );
    const check = checks.get('sep-3415-stream-heartbeat-carries-cursor');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('neither a string nor null');
  });

  test('silence inside a short window is untestable, not a failure', async () => {
    const checks = await pushChecks(pushFixture({ heartbeatMs: 0 }));
    const check = checks.get('sep-3415-stream-heartbeat-required');
    expect(check?.status).toBe('FAILURE');
    expect(check?.details?.untestable).toBe(true);
    expect(check?.errorMessage).toContain('EVENTS_PUSH_WATCH_MS');
  });

  test('an active without heartbeatMs fails the grant row and nothing else', async () => {
    const checks = await pushChecks(pushFixture({ grantHeartbeatMs: null }));
    const check = checks.get('sep-3415-stream-heartbeat-granted');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('heartbeatMs');
    // With no grant the interval row falls back to the 30s default.
    expect(checks.get('sep-3415-stream-heartbeat-interval')?.status).toBe(
      'SUCCESS'
    );
  });

  test('silence past a short grant fails without waiting 30s', async () => {
    const checks = await pushChecks(
      pushFixture({ heartbeatMs: 0, grantHeartbeatMs: 200 })
    );
    const check = checks.get('sep-3415-stream-heartbeat-required');
    expect(check?.status).toBe('FAILURE');
    expect(check?.details?.untestable).toBeUndefined();
    expect(check?.errorMessage).toContain('granted `heartbeatMs` of 200');
  });

  test('no heartbeat on a stream never quiet for a full grant is untestable', async () => {
    // Events every 50ms against a 200ms grant: the server never owed a heartbeat.
    const checks = await pushChecks(
      pushFixture({ heartbeatMs: 0, grantHeartbeatMs: 200, eventEveryMs: 50 })
    );
    const check = checks.get('sep-3415-stream-heartbeat-required');
    expect(check?.status).toBe('FAILURE');
    expect(check?.details?.untestable).toBe(true);
    expect(check?.errorMessage).toContain('never quiet');
  });

  test('no heartbeat when events arrive slower than the grant still fails', async () => {
    const checks = await pushChecks(
      pushFixture({ heartbeatMs: 0, grantHeartbeatMs: 200, eventEveryMs: 400 })
    );
    const check = checks.get('sep-3415-stream-heartbeat-required');
    expect(check?.status).toBe('FAILURE');
    expect(check?.details?.untestable).toBeUndefined();
    expect(check?.errorMessage).toContain('granted `heartbeatMs` of 200');
  });

  test('a truncation active without the grant fails the grant row', async () => {
    const checks = await pushChecks(
      pushFixture({ grantFirstActiveOnly: true, gapAfterMs: 300 })
    );
    const check = checks.get('sep-3415-stream-heartbeat-granted');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('1 of 2');
  });

  test('a grant the server does not keep warns the interval row', async () => {
    const checks = await pushChecks(
      pushFixture({ grantHeartbeatMs: 50, heartbeatMs: 600 })
    );
    expect(checks.get('sep-3415-stream-heartbeat-granted')?.status).toBe(
      'SUCCESS'
    );
    const check = checks.get('sep-3415-stream-heartbeat-interval');
    expect(check?.status).toBe('WARNING');
    expect(check?.errorMessage).toContain('granted `heartbeatMs` of 50');
  });

  test('an SSE comment keepalive beside a data heartbeat warns', async () => {
    const checks = await pushChecks(pushFixture({ sseComments: true }));
    const check = checks.get('sep-3415-stream-heartbeat-not-sse-comment');
    expect(check?.status).toBe('WARNING');
    expect(check?.errorMessage).toContain('keepalive');
  });

  test('an SSE comment instead of a data heartbeat fails', async () => {
    const checks = await pushChecks(
      pushFixture({ heartbeatMs: 0, sseComments: true })
    );
    expect(
      checks.get('sep-3415-stream-heartbeat-not-sse-comment')?.status
    ).toBe('FAILURE');
  });
});

describe.concurrent('the -32025 error-table row', () => {
  test('a cap that names its limit passes, and one that does not warns', async () => {
    const named = await pushChecks(
      pushFixture({ maxConcurrent: 1, capLimitName: 'subscriptions' })
    );
    const ok = named.get('sep-3415-error-resource-exhausted');
    expect(ok?.status).toBe('SUCCESS');
    expect(ok?.details?.limit).toBe('subscriptions');

    const vague = await pushChecks(pushFixture({ maxConcurrent: 1 }));
    const check = vague.get('sep-3415-error-resource-exhausted');
    expect(check?.status).toBe('WARNING');
    expect(check?.errorMessage).toContain('which quota it hit');
  });

  test('a server that refuses nothing reports the row untestable', async () => {
    const checks = await pushChecks(pushFixture());
    const check = checks.get('sep-3415-error-resource-exhausted');
    expect(check?.details?.untestable).toBe(true);
    expect(check?.errorMessage).toContain('never provoked');
  });
});

describe.concurrent(
  'the -32025 row, probed on the type a server says is capped',
  () => {
    // Two push types: the scenario's target, which the concurrency probe opens
    // three streams on, and a capped one it must leave alone.
    const withQuota = (
      quota: EventsFixtureOptions['quota']
    ): EventsFixtureOptions => ({
      capability: { listChanged: true },
      descriptors: [
        descriptor({ name: 'push.event', delivery: ['push'] }),
        descriptor({ name: 'capped.event', delivery: ['push'] })
      ],
      quota
    });

    test('an enforced cap that names its limit passes, beside a passing concurrency row', async () => {
      const checks = await pushChecks(
        withQuota({ name: 'capped.event', max: 2 })
      );
      const check = checks.get('sep-3415-error-resource-exhausted');
      expect(check?.status).toBe('SUCCESS');
      expect(check?.details?.limit).toBe('subscriptions');
      expect(
        checks.get('sep-3415-stream-exempt-from-concurrency-cap')?.status
      ).toBe('SUCCESS');
    });

    test('a refusal without data.limit warns', async () => {
      const checks = await pushChecks(
        withQuota({ name: 'capped.event', max: 1, limitName: null })
      );
      const check = checks.get('sep-3415-error-resource-exhausted');
      expect(check?.status).toBe('WARNING');
      expect(check?.errorMessage).toContain('which quota it hit');
    });

    test('a reported cap that is never enforced is untestable, and says so', async () => {
      const checks = await pushChecks(
        withQuota({ name: 'capped.event', max: 2, enforce: false })
      );
      const check = checks.get('sep-3415-error-resource-exhausted');
      expect(check?.status).toBe('FAILURE');
      expect(check?.details?.untestable).toBe(true);
      expect(check?.errorMessage).toContain('3 streams opened');
    });

    test('without the control the row stays untestable and names it', async () => {
      const checks = await pushChecks(
        withQuota({ name: 'capped.event', max: 2, control: false })
      );
      const check = checks.get('sep-3415-error-resource-exhausted');
      expect(check?.details?.untestable).toBe(true);
      expect(check?.errorMessage).toContain('events_conformance_quota');
    });
  }
);

describe.concurrent('truncated on a type without replay', () => {
  const withNoReplay = (
    noReplay: EventsFixtureOptions['noReplay']
  ): EventsFixtureOptions => ({
    capability: { listChanged: true },
    descriptors: [
      descriptor({ name: 'push.event', delivery: ['push'] }),
      descriptor({ name: 'quiet.event', delivery: ['push'] })
    ],
    noReplay
  });
  const id = 'sep-3415-truncated-false-when-no-replay';

  test('a gap that sends nothing on a null-cursor stream passes', async () => {
    const checks = await pushChecks(withNoReplay({ name: 'quiet.event' }));
    const check = checks.get(id);
    expect(check?.status).toBe('SUCCESS');
    expect(check?.details?.name).toBe('quiet.event');
  });

  test('a gap that sends truncated:true on a null-cursor stream warns', async () => {
    const checks = await pushChecks(
      withNoReplay({ name: 'quiet.event', truncatedOnGap: true })
    );
    const check = checks.get(id);
    expect(check?.status).toBe('WARNING');
    expect(check?.details?.untestable).toBeUndefined();
    expect(check?.details?.frame).toMatchObject({
      cursor: null,
      truncated: true
    });
  });

  test('a catalog where every type replays makes the rule not apply', async () => {
    const checks = await pushChecks(withNoReplay({ name: 'absent.event' }));
    expect(checks.get(id)?.status).toBe('SKIPPED');
  });

  test('without the gap control the row is untestable and names it', async () => {
    const checks = await pushChecks(pushFixture());
    const check = checks.get(id);
    expect(check?.details?.untestable).toBe(true);
    expect(check?.errorMessage).toContain('events_conformance_yield_gap');
  });

  test('an early return still reports the row', async () => {
    const checks = await pushChecks({
      capability: { listChanged: true },
      listError: { code: -32603, message: 'boom' }
    });
    expect(checks.get(id)?.details?.untestable).toBe(true);
  });
});

describe.concurrent('concurrency and cancellation', () => {
  // The cap kitchen-sink applies to streams, which the document exempts them
  // from: the first stream confirms and the other two are refused -32025.
  test('a per-principal cap that catches streams fails', async () => {
    const checks = await pushChecks(pushFixture({ maxConcurrent: 1 }));
    const check = checks.get('sep-3415-stream-exempt-from-concurrency-cap');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('only 1 confirmed');
  });

  test('a server that keeps sending after the abort fails cancel-stops-delivery', async () => {
    // Nothing in the fixture can outlive an aborted request, so the row is
    // proven the other way round: it passes here, and the failure branch is
    // reachable only by a server that holds the connection open after abort.
    const checks = await pushChecks(pushFixture());
    expect(checks.get('sep-3415-stream-cancel-stops-delivery')?.status).toBe(
      'SUCCESS'
    );
  });
});

describe.concurrent('rows that are untestable against a real server', () => {
  test('a server-initiated close grades the final result instead of skipping it', async () => {
    const cancelled = await pushChecks(pushFixture());
    const untested = cancelled.get('sep-3415-stream-final-result-shape');
    expect(untested?.status).toBe('WARNING');
    expect(untested?.details?.untestable).toBe(true);

    const closed = await pushChecks(pushFixture({ closeAfterMs: 400 }));
    expect(closed.get('sep-3415-stream-final-result-shape')?.status).toBe(
      'SUCCESS'
    );
    expect(closed.get('sep-3415-stream-final-result-timing')?.status).toBe(
      'SUCCESS'
    );
  });

  test('a final result carrying fields fails, since it is defined as empty', async () => {
    const checks = await pushChecks(
      pushFixture({ closeAfterMs: 400, finalResult: { events: [] } })
    );
    const check = checks.get('sep-3415-stream-final-result-shape');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('events');
  });

  test('a final result without the subscription ID in _meta fails only the shape row', async () => {
    const ok = await pushChecks(pushFixture({ closeAfterMs: 400 }));
    expect(ok.get('sep-3415-stream-final-result-shape')?.status).toBe(
      'SUCCESS'
    );
    expect(ok.get('sep-3415-result-type-complete')?.status).toBe('SUCCESS');

    const bare = await pushChecks(
      pushFixture({
        closeAfterMs: 400,
        finalResult: { resultType: 'complete', _meta: {} }
      })
    );
    const check = bare.get('sep-3415-stream-final-result-shape');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain(
      'io.modelcontextprotocol/subscriptionId'
    );
    expect(bare.get('sep-3415-result-type-complete')?.status).toBe('SUCCESS');
  });

  test('a final result without resultType fails only the resultType row', async () => {
    const checks = await pushChecks({
      ...pushFixture({ closeAfterMs: 400 }),
      omitResultType: true
    });
    const check = checks.get('sep-3415-result-type-complete');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('events/stream');
    expect(checks.get('sep-3415-stream-final-result-shape')?.status).toBe(
      'SUCCESS'
    );
  });

  test('an error notification, a termination and a gap are all graded when they happen', async () => {
    const quiet = await pushChecks(pushFixture());
    for (const id of [
      'sep-3415-stream-error-is-recoverable',
      'sep-3415-stream-terminated-ends-subscription',
      'sep-3415-stream-gap-resends-active'
    ]) {
      expect(quiet.get(id)?.details?.untestable, id).toBe(true);
    }

    const busy = await pushChecks(
      pushFixture({
        errorNotificationAfterMs: 150,
        terminatedAfterMs: 250,
        gapAfterMs: 350
      })
    );
    for (const id of [
      'sep-3415-stream-error-is-recoverable',
      'sep-3415-stream-terminated-ends-subscription',
      'sep-3415-stream-gap-resends-active'
    ]) {
      expect(busy.get(id)?.status, id).toBe('SUCCESS');
    }
  });
});

/**
 * Under 30s a silent server and a slow one are indistinguishable, so this is the
 * only window in which the heartbeat MUST can fail rather than report a window
 * too short to judge. It costs half a minute, which is why it is one case and
 * not a pair, and why it runs last on a graph of its own.
 */
describe('the heartbeat MUST, on a window that outlasts the cadence', () => {
  test('silence past 30s fails instead of reporting untestable', async () => {
    const slow = await importWith(30_050);
    const checks = await pushChecks(pushFixture({ heartbeatMs: 0 }), slow);
    const check = checks.get('sep-3415-stream-heartbeat-required');
    expect(check?.status).toBe('FAILURE');
    expect(check?.details?.untestable).toBeUndefined();
    expect(check?.errorMessage).toContain('outlasts the 30s default');
  }, 90_000);
});

describe.concurrent('a catalog that changes under a live stream', () => {
  const ROWS = {
    terminates: 'sep-3415-removal-terminates-subscriptions',
    notFound: 'sep-3415-removal-error-not-found',
    schemaChanged: 'sep-3415-removal-error-schema-changed',
    additive: 'sep-3415-removal-additive-no-terminate'
  };
  const all = Object.values(ROWS);
  const withCatalog = (
    catalog: CatalogBehaviour = {}
  ): EventsFixtureOptions => ({
    ...pushFixture(),
    catalog
  });
  /** Every catalog row except `except` is SUCCESS. */
  const othersPass = (
    checks: Map<string, { status: string }>,
    except: string[]
  ) => {
    for (const id of all.filter((r) => !except.includes(r))) {
      expect(checks.get(id)?.status, id).toBe('SUCCESS');
    }
  };

  test('the conformant catalog passes all four rows', async () => {
    const checks = await pushChecks(withCatalog());
    othersPass(checks, []);
  });

  test('without the control, all four are untestable', async () => {
    const checks = await pushChecks(pushFixture());
    for (const id of all) {
      expect(checks.get(id)?.details?.untestable, id).toBe(true);
    }
  });

  test('a removal that ends no stream warns, and leaves NotFound ungraded', async () => {
    const checks = await pushChecks(withCatalog({ removeSilently: true }));
    expect(checks.get(ROWS.terminates)?.status).toBe('WARNING');
    expect(checks.get(ROWS.notFound)?.details?.untestable).toBe(true);
    othersPass(checks, [ROWS.terminates, ROWS.notFound]);
  });

  test('ending a removed type with Forbidden fails NotFound', async () => {
    const checks = await pushChecks(
      withCatalog({ removeError: { code: -32024 } })
    );
    expect(checks.get(ROWS.notFound)?.status).toBe('FAILURE');
    othersPass(checks, [ROWS.notFound]);
  });

  test('ending a retyped type with Forbidden fails schema_changed', async () => {
    const checks = await pushChecks(
      withCatalog({ retypeError: { code: -32024 } })
    );
    expect(checks.get(ROWS.schemaChanged)?.status).toBe('FAILURE');
    expect(checks.get(ROWS.schemaChanged)?.errorMessage).toContain(
      'Not Forbidden'
    );
    othersPass(checks, [ROWS.schemaChanged]);
  });

  test('a retype that ends nothing leaves schema_changed untestable', async () => {
    const checks = await pushChecks(withCatalog({ retypeSilently: true }));
    expect(checks.get(ROWS.schemaChanged)?.details?.untestable).toBe(true);
    othersPass(checks, [ROWS.schemaChanged]);
  });

  test('an additive change that ends the stream fails', async () => {
    const checks = await pushChecks(withCatalog({ extendTerminates: true }));
    expect(checks.get(ROWS.additive)?.status).toBe('FAILURE');
    othersPass(checks, [ROWS.additive]);
  });
});

describe.concurrent('the Mcp-Name routing header', () => {
  const MCP_NAME = [
    'sep-3415-mcp-name-missing-rejected',
    'sep-3415-mcp-name-mismatch-rejected'
  ];

  test('a stream opened despite a bad header fails both rows, naming the stream', async () => {
    const ok = await pushChecks(pushFixture());
    for (const id of MCP_NAME) expect(ok.get(id)?.status, id).toBe('SUCCESS');
    const broken = await pushChecks({ ...pushFixture(), mcpName: 'ignore' });
    for (const id of MCP_NAME) {
      expect(broken.get(id)?.status, id).toBe('FAILURE');
      expect(broken.get(id)?.errorMessage, id).toContain('open stream');
    }
  });
});

describe('the spare type a one-shot push probe uses', () => {
  const annotated = descriptor({
    name: 'push.regional',
    delivery: ['push'],
    inputSchema: {
      type: 'object',
      properties: { region: { type: 'string', 'x-mcp-header': 'Region' } }
    }
  });
  const plain = descriptor({ name: 'push.plain', delivery: ['push'] });
  const target = descriptor({ name: 'push.event', delivery: ['push'] });

  test('skips an x-mcp-header type listed first when a plain one is on offer', async () => {
    const { spareSupporting } = await import('./helpers');
    expect(
      spareSupporting([target, annotated, plain], 'push', 'push.event')
    ).toBe('push.plain');
  });

  test('falls back to the annotated type when it is the only other one', async () => {
    const { spareSupporting } = await import('./helpers');
    expect(spareSupporting([target, annotated], 'push', 'push.event')).toBe(
      'push.regional'
    );
    expect(spareSupporting([target], 'push', 'push.event')).toBeUndefined();
  });
});
