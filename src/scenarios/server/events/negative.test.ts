import { describe, test, expect } from 'vitest';
import { testContext } from '../../../connection/testing';
// The events extension is defined against the 2026-07-28 stateless wire.
const STATELESS = '2026-07-28' as const;
import { takeWireViolations } from '../../../validation/wire-schema';
import { EventsDiscoveryScenario } from './discovery';
import { EventsPollScenario } from './poll';
import { mcpNameChecks, mcpNameListExemptCheck } from './routing-headers';
import {
  descriptor,
  occurrence,
  pollResult,
  startEventsFixture,
  type EventsFixtureOptions
} from './negative-fixture';

/**
 * Negative controls for the MCP Events scenarios.
 *
 * A passing run against a conformant fixture proves a check does not
 * false-positive. It does not prove the check catches anything, which is what
 * these tests are for: every assertion below pairs a conformant server with a
 * server broken in exactly one way, and asserts the check flips.
 *
 * The three divergences the suite is expected to find in mcpkit each get a
 * test here, so the checks that will report them are known to work before
 * anyone reads a red run and wonders whether the harness is wrong:
 * `nextPollSeconds` (gap G31), and the two error-code paths behind event-type
 * removal (gap G30).
 *
 * The fixture is a minimal SEP-2575 stateless server built per test rather
 * than a checked-in example file, matching the SEP-2640 negative tests. It
 * lives in negative-fixture.ts, shared with the controls for the other three
 * scenarios: negative-push.test.ts, negative-webhook.test.ts and
 * negative-delivery.test.ts.
 */

type Scenario = EventsDiscoveryScenario | EventsPollScenario;

async function checksFor(scenario: Scenario, opts: EventsFixtureOptions) {
  const fixture = await startEventsFixture(opts);
  try {
    const checks = await scenario.run(testContext(fixture.url, STATELESS));
    // Drained so an intentionally malformed response does not trip the global
    // vitest hook; these tests assert on the check, not the wire validator.
    takeWireViolations();
    return new Map(checks.map((c) => [c.id, c]));
  } finally {
    await fixture.close();
  }
}

const discovery = () => new EventsDiscoveryScenario();
const poll = () => new EventsPollScenario();

/** The baseline every negative case is compared against. */
const CONFORMANT: EventsFixtureOptions = {
  capability: { listChanged: true },
  descriptors: [descriptor()],
  pollResponses: [pollResult()]
};

describe('events capability declaration', () => {
  test('an object declaration passes; a boolean one fails rather than skipping', async () => {
    const ok = await checksFor(discovery(), CONFORMANT);
    expect(ok.get('sep-3415-capability-events-object')?.status).toBe('SUCCESS');

    const broken = await checksFor(discovery(), {
      ...CONFORMANT,
      capability: true
    });
    const check = broken.get('sep-3415-capability-events-object');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('a boolean');
  });

  test('a server that declares nothing and serves nothing skips all but the fallback row', async () => {
    const checks = await checksFor(discovery(), {
      listError: { code: -32601, message: 'Method not found' }
    });
    // Every events rule is inapplicable to a server that does not do events,
    // except the one saying what such a server answers. It answered it.
    expect(checks.get('sep-3415-fallback-method-not-found')?.status).toBe(
      'SUCCESS'
    );
    for (const check of checks.values()) {
      if (check.id === 'sep-3415-fallback-method-not-found') continue;
      expect(check.status, check.id).toBe('SKIPPED');
    }
  });

  test('the fallback row is emitted even when it cannot apply', async () => {
    // A row that vanishes on some servers makes pass counts incomparable
    // between them, which is why every path emits the whole set.
    const checks = await checksFor(discovery(), CONFORMANT);
    const check = checks.get('sep-3415-fallback-method-not-found');
    expect(check).toBeDefined();
    expect(check?.status).toBe('SKIPPED');
    expect(check?.errorMessage).toContain('declares the extension');
  });

  test('answering something other than -32601 fails the fallback row', async () => {
    const checks = await checksFor(discovery(), {
      listError: { code: -32000, message: 'nope' }
    });
    const check = checks.get('sep-3415-fallback-method-not-found');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('-32601 MethodNotFound');
  });

  test('empty settings pass, and declared settings make the rule inapplicable', async () => {
    const empty = await checksFor(discovery(), {
      ...CONFORMANT,
      capability: {}
    });
    expect(empty.get('sep-3415-capability-empty-settings')?.status).toBe(
      'SUCCESS'
    );

    const populated = await checksFor(discovery(), CONFORMANT);
    const check = populated.get('sep-3415-capability-empty-settings');
    expect(check?.status).toBe('SKIPPED');
    expect(check?.errorMessage).toContain('listChanged');
  });

  // The case mcpkit is actually in: events/list answers, but nothing is
  // declared, so a client that reads capabilities first never calls it. A
  // plain SKIP here would report that as a clean run.
  test('serving events/list while declaring nothing fails rather than skipping', async () => {
    const checks = await checksFor(discovery(), {
      descriptors: [descriptor()]
    });
    const cap = checks.get('sep-3415-capability-events-object');
    expect(cap?.status).toBe('FAILURE');
    expect(cap?.errorMessage).toContain('declares no `capabilities.extensions');
    expect(cap?.errorMessage).toContain('unreachable');

    // And the rest of the scenario is still graded, not abandoned.
    expect(checks.get('sep-3415-list-implemented')?.status).toBe('SUCCESS');
    expect(checks.get('sep-3415-descriptor-name')?.status).toBe('SUCCESS');
  });

  test('the poll scenario likewise grades an undeclared-but-serving server', async () => {
    const checks = await checksFor(poll(), { descriptors: [descriptor()] });
    expect(checks.get('sep-3415-poll-implemented')?.status).toBe('SUCCESS');

    const skipped = await checksFor(poll(), {
      listError: { code: -32601, message: 'Method not found' }
    });
    expect(skipped.get('sep-3415-poll-implemented')?.status).toBe('SKIPPED');
  });

  test('a non-boolean listChanged fails', async () => {
    const checks = await checksFor(discovery(), {
      ...CONFORMANT,
      capability: { listChanged: 'yes' }
    });
    const check = checks.get('sep-3415-capability-list-changed-flag');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('a string');
  });
});

describe('events/list descriptors', () => {
  test('a descriptor missing name fails', async () => {
    const checks = await checksFor(discovery(), {
      ...CONFORMANT,
      descriptors: [descriptor({ name: undefined })]
    });
    expect(checks.get('sep-3415-descriptor-name')?.status).toBe('FAILURE');
  });

  test('an empty delivery array fails; a valid subset passes', async () => {
    const ok = await checksFor(discovery(), CONFORMANT);
    expect(ok.get('sep-3415-descriptor-delivery-subset')?.status).toBe(
      'SUCCESS'
    );

    const broken = await checksFor(discovery(), {
      ...CONFORMANT,
      descriptors: [descriptor({ delivery: [] })]
    });
    const check = broken.get('sep-3415-descriptor-delivery-subset');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('non-empty');
  });

  test('a delivery mode outside poll/push/webhook fails', async () => {
    const checks = await checksFor(discovery(), {
      ...CONFORMANT,
      descriptors: [descriptor({ delivery: ['poll', 'carrier-pigeon'] })]
    });
    const check = checks.get('sep-3415-descriptor-delivery-subset');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('carrier-pigeon');
  });

  test('a missing payloadSchema fails', async () => {
    const checks = await checksFor(discovery(), {
      ...CONFORMANT,
      descriptors: [descriptor({ payloadSchema: undefined })]
    });
    expect(checks.get('sep-3415-descriptor-payload-schema')?.status).toBe(
      'FAILURE'
    );
  });

  test('an empty catalog reports descriptor checks untestable, never green', async () => {
    const checks = await checksFor(discovery(), {
      ...CONFORMANT,
      descriptors: []
    });
    const check = checks.get('sep-3415-descriptor-name');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('Not testable');
    expect(check?.details?.untestable).toBe(true);
  });

  test('an unimplemented events/list fails and names the capability mismatch', async () => {
    const checks = await checksFor(discovery(), {
      ...CONFORMANT,
      listError: { code: -32601, message: 'Method not found' }
    });
    const check = checks.get('sep-3415-list-implemented');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('declares `capabilities.extensions');
  });
});

describe('events error codes', () => {
  test('an unknown event name answering -32023 passes, -32026 fails', async () => {
    const ok = await checksFor(discovery(), CONFORMANT);
    expect(ok.get('sep-3415-error-not-found')?.status).toBe('SUCCESS');

    const broken = await checksFor(discovery(), {
      ...CONFORMANT,
      unknownNameCode: -32026
    });
    const check = broken.get('sep-3415-error-not-found');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('-32026 Unsupported` is for');
  });

  test('a code SEP-3415 does not allocate fails the allocation check', async () => {
    const checks = await checksFor(discovery(), {
      ...CONFORMANT,
      unknownNameCode: -1
    });
    const check = checks.get('sep-3415-error-server-range');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('not one of the five codes');
  });

  test("the design sketch's -32011 fails NotFound and the allocation check, and nothing else", async () => {
    const ok = await checksFor(discovery(), CONFORMANT);
    const legacy = await checksFor(discovery(), {
      ...CONFORMANT,
      unknownNameCode: -32011
    });
    const notFound = legacy.get('sep-3415-error-not-found');
    expect(notFound?.status).toBe('FAILURE');
    expect(notFound?.errorMessage).toContain('expected -32023 NotFound');
    const range = legacy.get('sep-3415-error-server-range');
    expect(range?.status).toBe('FAILURE');
    expect(range?.errorMessage).toContain("design sketch's numbers");
    for (const [id, check] of ok) {
      if (id === 'sep-3415-error-not-found') continue;
      if (id === 'sep-3415-error-server-range') continue;
      expect(legacy.get(id)?.status, id).toBe(check.status);
    }
  });
});

describe('resultType on events results', () => {
  for (const [label, make] of [
    ['events/list', discovery],
    ['events/poll', poll]
  ] as const) {
    test(`${label} without resultType fails only the resultType row`, async () => {
      const ok = await checksFor(make(), CONFORMANT);
      expect(ok.get('sep-3415-result-type-complete')?.status).toBe('SUCCESS');

      const bare = await checksFor(make(), {
        ...CONFORMANT,
        omitResultType: true
      });
      const check = bare.get('sep-3415-result-type-complete');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain(label);
      for (const [id, c] of ok) {
        if (id === 'sep-3415-result-type-complete') continue;
        expect(bare.get(id)?.status, id).toBe(c.status);
      }
    });
  }
});

describe('events/poll response shape', () => {
  test('nextPollSeconds is caught and named as the pre-rename field', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    expect(ok.get('sep-3415-poll-next-poll-ms')?.status).toBe('SUCCESS');

    // Gap G31: mcpkit still ships this. The check has to name the rename, or a
    // reader of the red run cannot tell it from a server that omits the field.
    const legacy = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [
        pollResult({ nextPollMs: undefined, nextPollSeconds: 30 })
      ]
    });
    const check = legacy.get('sep-3415-poll-next-poll-ms');
    expect(check?.status).toBe('WARNING');
    expect(check?.errorMessage).toContain('nextPollSeconds');
    expect(check?.errorMessage).toContain('197c32b4');
  });

  test('a non-array events field fails', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [pollResult({ events: null })]
    });
    expect(checks.get('sep-3415-poll-events-array')?.status).toBe('FAILURE');
  });

  test('a numeric cursor fails the opaque-string check', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [pollResult({ cursor: 42 })]
    });
    expect(checks.get('sep-3415-poll-response-cursor')?.status).toBe('FAILURE');
    expect(checks.get('sep-3415-cursor-opaque')?.status).toBe('FAILURE');
  });

  test('replaying history for a null cursor fails start-from-now', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [pollResult({ events: [occurrence()] })]
    });
    const check = checks.get('sep-3415-cursor-null-starts-from-now');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('start from now');
  });
});

describe('events/poll maxAgeMs floor', () => {
  // One event lands after the bootstrap cursor; every later poll from that
  // cursor can replay it. `honors` decides what a `maxAgeMs: 1` replay does.
  function aging(
    honors: 'truncate' | 'ignore' | 'silent'
  ): EventsFixtureOptions {
    const event = occurrence({ eventId: 'evt_aged' });
    return {
      ...CONFORMANT,
      pollFn: (params) => {
        if (params.cursor === null) return pollResult({ nextPollMs: 250 });
        if (params.maxAgeMs !== 1) return pollResult({ events: [event] });
        if (honors === 'ignore') return pollResult({ events: [event] });
        return pollResult({
          cursor: 'cursor_fresh',
          truncated: honors === 'truncate'
        });
      }
    };
  }

  test('a server that skips past the floor and sets truncated passes both rows', async () => {
    const checks = await checksFor(poll(), aging('truncate'));
    expect(checks.get('sep-3415-max-age-ms-sets-truncated')?.status).toBe(
      'SUCCESS'
    );
    expect(checks.get('sep-3415-truncated-returns-fresh-cursor')?.status).toBe(
      'SUCCESS'
    );
  });

  test('a server that ignores maxAgeMs is named, at SHOULD severity', async () => {
    const checks = await checksFor(poll(), aging('ignore'));
    const check = checks.get('sep-3415-max-age-ms-sets-truncated');
    expect(check?.status).toBe('WARNING');
    expect(check?.errorMessage).toContain('ignore');
    expect(check?.details?.staleEventIds).toEqual(['evt_aged']);
  });

  test('skipping the old events without truncated is still a warning', async () => {
    const checks = await checksFor(poll(), aging('silent'));
    const check = checks.get('sep-3415-max-age-ms-sets-truncated');
    expect(check?.status).toBe('WARNING');
    expect(check?.details?.staleEventIds).toEqual([]);
  });

  test('a cursor already out of retention is untestable, not a pass', async () => {
    const opts = aging('ignore');
    const checks = await checksFor(poll(), {
      ...opts,
      pollFn: (params) =>
        params.cursor === null
          ? pollResult({ nextPollMs: 250 })
          : params.maxAgeMs === undefined && params.maxEvents === undefined
            ? pollResult({
                cursor: 'cursor_fresh',
                truncated: true,
                events: [occurrence({ eventId: 'evt_aged' })]
              })
            : opts.pollFn!(params)
    });
    const check = checks.get('sep-3415-max-age-ms-sets-truncated');
    expect(check?.status).toBe('WARNING');
    expect(check?.details?.untestable).toBe(true);
  });

  test('a quiet server leaves the row untestable', async () => {
    const checks = await checksFor(poll(), CONFORMANT);
    const check = checks.get('sep-3415-max-age-ms-sets-truncated');
    expect(check?.status).toBe('WARNING');
    expect(check?.details?.untestable).toBe(true);
  });
});

describe('events/poll cursor lifecycle', () => {
  test('a quiet poll that drops the cursor fails advancement', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    expect(ok.get('sep-3415-cursor-advances-when-quiet')?.status).toBe(
      'SUCCESS'
    );

    const broken = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [pollResult(), pollResult({ cursor: 7 })]
    });
    expect(broken.get('sep-3415-cursor-advances-when-quiet')?.status).toBe(
      'FAILURE'
    );
  });

  test('a type that flips between a cursor and null warns on consistency', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [pollResult(), pollResult({ cursor: null })]
    });
    const check = checks.get('sep-3415-cursor-consistency');
    expect(check?.status).toBe('WARNING');
    expect(check?.errorMessage).toContain('branch once');
  });

  test('rejecting a poll that omits cursor fails absent-means-null', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      // Poll order: 1 bootstraps, 2 carries the cursor forward, 3 is the one
      // that omits `cursor` entirely. Only the third may fail here.
      pollResponses: [
        pollResult(),
        pollResult(),
        { error: { code: -32602, message: 'InvalidParams: cursor required' } }
      ]
    });
    const check = checks.get('sep-3415-cursor-absent-equals-null');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('absent cursor means');
  });

  test('truncated true with no fresh cursor fails', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [
        pollResult(),
        pollResult(),
        pollResult(),
        pollResult({ truncated: true, cursor: null })
      ]
    });
    const check = checks.get('sep-3415-truncated-returns-fresh-cursor');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('no fresh position');
  });
});

describe('events/poll error contract', () => {
  test('a poll omitting name must not return a result', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    expect(ok.get('sep-3415-poll-one-subscription-per-request')?.status).toBe(
      'SUCCESS'
    );
  });

  test('the -32602 error-table row carries the same verdict as the rule', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    const row = ok.get('sep-3415-error-invalid-params');
    expect(row?.status).toBe('SUCCESS');
    expect(row?.details?.gradedBy).toBe('sep-3415-poll-invalid-arguments');

    const broken = await checksFor(poll(), {
      ...CONFORMANT,
      invalidArgsCode: -32023
    });
    expect(broken.get('sep-3415-error-invalid-params')?.status).toBe('FAILURE');
  });

  test('wrong-typed arguments answering -32023 fails the invalid-params check', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    expect(ok.get('sep-3415-poll-invalid-arguments')?.status).toBe('SUCCESS');

    const broken = await checksFor(poll(), {
      ...CONFORMANT,
      invalidArgsCode: -32023
    });
    const check = broken.get('sep-3415-poll-invalid-arguments');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('expected -32602');
  });

  test('polling a push-only type must answer -32026, not a result', async () => {
    const pushOnly = descriptor({ name: 'push.only', delivery: ['push'] });
    const broken = await checksFor(poll(), {
      ...CONFORMANT,
      descriptors: [descriptor(), pushOnly],
      pollByName: { 'push.only': pollResult() }
    });
    const check = broken.get('sep-3415-poll-mode-unsupported');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('does not advertise');

    const ok = await checksFor(poll(), {
      ...CONFORMANT,
      descriptors: [descriptor(), pushOnly],
      pollByName: {
        'push.only': { error: { code: -32026, message: 'Unsupported' } }
      }
    });
    expect(ok.get('sep-3415-poll-mode-unsupported')?.status).toBe('SUCCESS');
  });

  test('every type offering poll reports the unsupported-mode check untestable', async () => {
    const checks = await checksFor(poll(), CONFORMANT);
    const check = checks.get('sep-3415-poll-mode-unsupported');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('Not testable');
  });
});

describe('EventOccurrence shape', () => {
  test('a quiet server reports the occurrence checks untestable, never green', async () => {
    const checks = await checksFor(poll(), CONFORMANT);
    const check = checks.get('sep-3415-occurrence-event-id');
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('Not testable');
  });

  test('a non-ISO timestamp fails', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [
        pollResult({
          events: [occurrence({ timestamp: 'last tuesday' })],
          cursor: null
        })
      ]
    });
    expect(checks.get('sep-3415-occurrence-timestamp')?.status).toBe('FAILURE');
  });

  test('a repeated eventId within one batch warns', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [
        pollResult({
          events: [occurrence(), occurrence()],
          cursor: null
        })
      ]
    });
    const check = checks.get('sep-3415-occurrence-event-id-from-upstream');
    expect(check?.status).toBe('WARNING');
    expect(check?.errorMessage).toContain('dedup');
  });

  test('a missing data object fails', async () => {
    const checks = await checksFor(poll(), {
      ...CONFORMANT,
      pollResponses: [
        pollResult({
          events: [occurrence({ data: undefined })],
          cursor: null
        })
      ]
    });
    expect(checks.get('sep-3415-occurrence-data')?.status).toBe('FAILURE');
  });
});

describe('list_changed over subscriptions/listen', () => {
  const GATED = 'sep-3415-capability-list-changed-gated';
  const NOTIFIED = 'sep-3415-list-changed-notification';
  const LISTENING: EventsFixtureOptions = { ...CONFORMANT, listen: {} };

  /** Ids whose status differs between two runs. */
  const flipped = (
    a: Map<string, { status: string }>,
    b: Map<string, { status: string }>
  ) => [...a.keys()].filter((id) => a.get(id)?.status !== b.get(id)?.status);

  test('a declaring server that honors the opt-in and notifies on a catalog change passes', async () => {
    const checks = await checksFor(discovery(), LISTENING);
    expect(checks.get(NOTIFIED)?.status).toBe('SUCCESS');
    expect(checks.get(GATED)?.status).toBe('SKIPPED');
    expect(checks.get(GATED)?.errorMessage).toContain('listChanged: true');
  });

  test('a server that did not declare listChanged leaves the key out and is not asked to notify', async () => {
    const checks = await checksFor(discovery(), {
      ...LISTENING,
      capability: {}
    });
    expect(checks.get(GATED)?.status).toBe('SUCCESS');
    expect(checks.get(NOTIFIED)?.status).toBe('SKIPPED');
  });

  test('echoing eventsListChanged without declaring listChanged fails only the gate', async () => {
    const ok = await checksFor(discovery(), { ...LISTENING, capability: {} });
    const broken = await checksFor(discovery(), {
      ...LISTENING,
      capability: {},
      listen: { echo: 'always' }
    });
    expect(broken.get(GATED)?.status).toBe('FAILURE');
    expect(broken.get(GATED)?.errorMessage).toContain('acknowledged');
    expect(flipped(ok, broken)).toEqual([GATED]);
  });

  test('acknowledging the opt-in but never notifying fails only the notification', async () => {
    const ok = await checksFor(discovery(), LISTENING);
    const broken = await checksFor(discovery(), {
      ...LISTENING,
      listen: { sendListChanged: false }
    });
    expect(broken.get(NOTIFIED)?.status).toBe('FAILURE');
    expect(broken.get(NOTIFIED)?.errorMessage).toContain(
      'no `notifications/events/list_changed`'
    );
    expect(flipped(ok, broken)).toEqual([NOTIFIED]);
  });

  test('declaring listChanged and then declining the opt-in fails the notification', async () => {
    const checks = await checksFor(discovery(), {
      ...LISTENING,
      listen: { echo: 'never' }
    });
    expect(checks.get(NOTIFIED)?.status).toBe('FAILURE');
    expect(checks.get(NOTIFIED)?.errorMessage).toContain('did not honor');
  });

  test('a server with no subscriptions/listen reports the notification untestable, naming the method', async () => {
    const checks = await checksFor(discovery(), CONFORMANT);
    const check = checks.get(NOTIFIED);
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('subscriptions/listen');
  });
});

describe('the Mcp-Name routing header', () => {
  const MISSING = 'sep-3415-mcp-name-missing-rejected';
  const MISMATCH = 'sep-3415-mcp-name-mismatch-rejected';
  const LIST_EXEMPT = 'sep-3415-mcp-name-list-exempt';
  const METHOD_MISMATCH = 'sep-3415-mcp-method-mismatch-rejected';

  /** Ids whose status differs between two runs. */
  const flipped = (
    a: Map<string, { status: string }>,
    b: Map<string, { status: string }>
  ) => [...a.keys()].filter((id) => a.get(id)?.status !== b.get(id)?.status);

  test('a server that validates the headers passes all three poll rows', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    expect(ok.get(MISSING)?.status).toBe('SUCCESS');
    expect(ok.get(MISMATCH)?.status).toBe('SUCCESS');
    expect(ok.get(METHOD_MISMATCH)?.status).toBe('SUCCESS');
  });

  test('ignoring Mcp-Method fails only the method row', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    const broken = await checksFor(poll(), {
      ...CONFORMANT,
      mcpMethod: 'ignore'
    });
    expect(flipped(ok, broken)).toEqual([METHOD_MISMATCH]);
    expect(broken.get(METHOD_MISMATCH)?.errorMessage).toContain(
      'Mcp-Method: events/list'
    );
  });

  test('a non-Latin-1 event name is still graded, not crashed on', async () => {
    // Luca's café case on conformance PR 521: the mismatch probe used to set
    // the raw name and fetch threw a ByteError before reaching the server.
    const opts: EventsFixtureOptions = {
      ...CONFORMANT,
      descriptors: [descriptor({ name: 'café' })]
    };
    const ok = await checksFor(poll(), opts);
    expect(ok.get(MISSING)?.status).toBe('SUCCESS');
    expect(ok.get(MISMATCH)?.status).toBe('SUCCESS');
    expect(ok.get(METHOD_MISMATCH)?.status).toBe('SUCCESS');
  });

  test('a probe that cannot reach the server fails its rows, and the others still report', async () => {
    const ctx = testContext('http://127.0.0.1:9/unreachable', '2026-07-28');
    const checks = await mcpNameChecks(ctx, [
      { method: 'events/poll', params: { name: 'x' } }
    ]);
    expect(checks.map((c) => [c.id, c.status])).toEqual([
      [MISSING, 'FAILURE'],
      [MISMATCH, 'FAILURE'],
      [METHOD_MISMATCH, 'FAILURE']
    ]);
    expect(checks[0].errorMessage).toContain('no answer');
  });

  test('accepting a poll with no Mcp-Name fails only the missing row', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    const broken = await checksFor(poll(), {
      ...CONFORMANT,
      mcpName: 'acceptMissing'
    });
    expect(flipped(ok, broken)).toEqual([MISSING]);
    expect(broken.get(MISSING)?.errorMessage).toContain('events/poll');
  });

  test('ignoring the header fails both poll rows', async () => {
    const ok = await checksFor(poll(), CONFORMANT);
    const broken = await checksFor(poll(), {
      ...CONFORMANT,
      mcpName: 'ignore'
    });
    expect(flipped(ok, broken).sort()).toEqual([MISMATCH, MISSING]);
    expect(broken.get(MISMATCH)?.errorMessage).toContain('HTTP 200');
  });

  test('events/list without Mcp-Name passes, and refusing it fails only the exempt row', async () => {
    const ok = await checksFor(discovery(), CONFORMANT);
    expect(ok.get(LIST_EXEMPT)?.status).toBe('SUCCESS');
    const broken = await checksFor(discovery(), {
      ...CONFORMANT,
      mcpName: 'requireOnList'
    });
    expect(broken.get(LIST_EXEMPT)?.status).toBe('FAILURE');
    expect(flipped(ok, broken)).toContain(LIST_EXEMPT);
  });

  test('on the 2025-11-25 lifecycle the rows skip without sending anything', async () => {
    const ctx = testContext('http://127.0.0.1:9/unreachable', '2025-11-25');
    const checks = await mcpNameChecks(ctx, [
      { method: 'events/poll', params: { name: 'x' } }
    ]);
    expect(checks.map((c) => [c.id, c.status])).toEqual([
      [MISSING, 'SKIPPED'],
      [MISMATCH, 'SKIPPED'],
      [METHOD_MISMATCH, 'SKIPPED']
    ]);
    expect((await mcpNameListExemptCheck(ctx)).status).toBe('SKIPPED');
  });
});

describe.concurrent('Mcp-Param headers on events requests', () => {
  const MISSING = 'sep-3415-mcp-param-missing-rejected';
  const MISMATCH = 'sep-3415-mcp-param-mismatch-rejected';

  /** A poll type that mirrors its `region` argument into `Mcp-Param-Region`. */
  const annotated = descriptor({
    name: 'region.event',
    inputSchema: {
      type: 'object',
      properties: { region: { type: 'string', 'x-mcp-header': 'Region' } },
      required: ['region']
    }
  });
  const WITH_ANNOTATED: EventsFixtureOptions = {
    ...CONFORMANT,
    descriptors: [annotated, descriptor()]
  };

  const flipped = (
    a: Map<string, { status: string }>,
    b: Map<string, { status: string }>
  ) => [...a.keys()].filter((id) => a.get(id)?.status !== b.get(id)?.status);

  test('a server that validates the header passes both rows', async () => {
    const ok = await checksFor(poll(), WITH_ANNOTATED);
    expect(ok.get(MISSING)?.status).toBe('SUCCESS');
    expect(ok.get(MISMATCH)?.status).toBe('SUCCESS');
    expect(ok.get(MISMATCH)?.details?.header).toBe('Mcp-Param-Region');
  });

  test('the annotated type listed first does not become the poll target', async () => {
    const ok = await checksFor(poll(), WITH_ANNOTATED);
    const refused = [...ok.values()].filter(
      (c) => c.status === 'FAILURE' && c.errorMessage?.includes('Mcp-Param')
    );
    expect(refused.map((c) => c.id)).toEqual([]);
  });

  test('with no annotated type both rows are untestable', async () => {
    const checks = await checksFor(poll(), CONFORMANT);
    for (const id of [MISSING, MISMATCH]) {
      expect(checks.get(id)?.status, id).toBe('WARNING');
      expect(checks.get(id)?.details?.untestable, id).toBe(true);
    }
  });

  test('accepting a missing header fails only the missing row', async () => {
    const ok = await checksFor(poll(), WITH_ANNOTATED);
    const broken = await checksFor(poll(), {
      ...WITH_ANNOTATED,
      mcpParam: 'acceptMissing'
    });
    expect(flipped(ok, broken)).toEqual([MISSING]);
  });

  test('ignoring the header fails both rows', async () => {
    const ok = await checksFor(poll(), WITH_ANNOTATED);
    const broken = await checksFor(poll(), {
      ...WITH_ANNOTATED,
      mcpParam: 'ignore'
    });
    expect(flipped(ok, broken).sort()).toEqual([MISMATCH, MISSING]);
    expect(broken.get(MISMATCH)?.errorMessage).toContain(
      'Mcp-Param-Region: mcp-conformance-mismatch'
    );
  });

  test('refusing even a matching header fails both rows and says so', async () => {
    const broken = await checksFor(poll(), {
      ...WITH_ANNOTATED,
      mcpParam: 'refuseAll'
    });
    for (const id of [MISSING, MISMATCH]) {
      expect(broken.get(id)?.status, id).toBe('FAILURE');
      expect(broken.get(id)?.errorMessage, id).toContain('matching');
    }
  });
});
