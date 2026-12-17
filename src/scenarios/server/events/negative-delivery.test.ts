import { describe, test, expect, vi, beforeAll, afterAll } from 'vitest';
// The events extension is defined against the 2026-07-28 stateless wire.
const STATELESS = '2026-07-28' as const;
import { startReceiver } from './receiver';
import {
  descriptor,
  startEventsFixture,
  type DeliveryBehaviour,
  type EventsFixtureOptions
} from './negative-fixture';

/**
 * Negative controls for `events-webhook-delivery`.
 *
 * This is the only scenario where the harness is the server's client *and* its
 * callback endpoint, so the fixture has to POST for real. It does: a
 * verification challenge, then a signed event, retried on 5xx and not retried
 * after 410 or 413.
 *
 * Two shapes of run matter and both are here. A fixture that accepts an
 * `http://` loopback callback delivers, which fails the two SSRF rows and makes
 * every other row gradeable — the state a demo fixture with its private-network
 * guard off is in. A fixture that refuses it passes the SSRF rows and reports
 * the delivery rows untestable, which is what a hardened server does and what
 * the second implementation the suite was run against actually did.
 *
 * Timings are stubbed down hard. `EVENTS_DELIVERY_WAIT_MS` bounds how long the
 * scenario waits for a first POST and `EVENTS_DELIVERY_SETTLE_MS` how long it
 * lets retries play out; at their defaults one run of this scenario is about
 * twenty seconds of mostly sleeping, and even stubbed down it is about ten.
 *
 * So the cases run concurrently. Each builds its own fixture on its own port and
 * touches no shared state, and the scenario is imported once in `beforeAll`
 * rather than per case, which is what makes that safe: `vi.resetModules()` in
 * the middle of a concurrent run would pull the module graph out from under a
 * case already using it. One graph also means one set of timings for the file.
 *
 * As in the push controls, the run context has to come from the same fresh
 * import as the scenario, or `instanceof JsonRpcError` is false across two
 * copies of the class.
 */

type Imported = {
  Scenario: typeof import('./webhook-delivery').EventsWebhookDeliveryScenario;
  testContext: typeof import('../../../connection/testing').testContext;
  takeWireViolations: typeof import('../../../validation/wire-schema').takeWireViolations;
};
let mod: Imported;

beforeAll(async () => {
  vi.stubEnv('EVENTS_DELIVERY_WAIT_MS', '1500');
  // Comfortably over the fixture's 1.1s retry spacing, which is itself over a
  // second because `webhook-timestamp` is in whole seconds and two attempts
  // inside one second would share a stamp the fixture did freshen.
  vi.stubEnv('EVENTS_DELIVERY_SETTLE_MS', '2000');
  // Never inherit a real tunnel from the environment: these tests are about the
  // loopback receiver, which is also the SSRF probe.
  vi.stubEnv('EVENTS_WEBHOOK_CALLBACK_BASE', '');
  vi.resetModules();
  const [scenario, testing, wire] = await Promise.all([
    import('./webhook-delivery'),
    import('../../../connection/testing'),
    import('../../../validation/wire-schema')
  ]);
  mod = {
    Scenario: scenario.EventsWebhookDeliveryScenario,
    testContext: testing.testContext,
    takeWireViolations: wire.takeWireViolations
  };
});

afterAll(() => {
  vi.unstubAllEnvs();
});

async function deliveryChecks(opts: EventsFixtureOptions) {
  const fixture = await startEventsFixture(opts);
  try {
    const checks = await new mod.Scenario().run(
      mod.testContext(fixture.url, STATELESS)
    );
    // Drained so an intentionally malformed delivery does not trip the global
    // vitest hook; these tests assert on the check, not the wire validator.
    mod.takeWireViolations();
    return new Map(checks.map((c) => [c.id, c]));
  } finally {
    await fixture.close();
  }
}

/**
 * A server that delivers to the loopback receiver. `acceptHttpUrl` is not a
 * detail: the receiver is `http://127.0.0.1`, so a server that enforces https
 * never delivers at all, and the delivery rows are only reachable through a
 * fixture that has its guard off.
 */
function delivering(delivery: DeliveryBehaviour = {}): EventsFixtureOptions {
  return {
    capability: { listChanged: true },
    descriptors: [descriptor({ name: 'hook.event', delivery: ['webhook'] })],
    subscribe: { acceptHttpUrl: true },
    // A source that fires more than once, like any real one, so the 410 probe
    // can tell a suspended subscription from a quiet event.
    delivery: { followUpEvents: 2, ...delivery }
  };
}

/** Generous, because every case in the file is in flight at once. */
const TIMEOUT = 60_000;

describe.concurrent('a server that delivers to loopback', () => {
  test(
    'ordinary delivery rows grade, and the SSRF pair fails',
    async () => {
      const checks = await deliveryChecks(delivering());

      // Delivered to 127.0.0.1, which is the whole point of the probe.
      const validate = checks.get('sep-3415-ssrf-validate-callback-url');
      expect(validate?.status).toBe('FAILURE');
      expect(validate?.errorMessage).toContain('loopback');
      expect(checks.get('sep-3415-ssrf-reject-non-routable')?.status).toBe(
        'FAILURE'
      );

      for (const id of [
        'sep-3415-verification-required-before-delivery',
        'sep-3415-verification-challenge-echo',
        'sep-3415-delivery-post-json',
        'sep-3415-delivery-standard-webhooks-headers',
        'sep-3415-delivery-webhook-id-per-message',
        'sep-3415-delivery-subscription-id-header',
        'sep-3415-delivery-signature-formula',
        'sep-3415-delivery-body-size',
        'sep-3415-delivery-410-non-retryable',
        'sep-3415-delivery-413-non-retryable',
        'sep-3415-delivery-retry-regenerates-signature',
        'sep-3415-delivery-retry-observed',
        'sep-3415-envelope-type-discriminator',
        'sep-3415-envelope-signed-like-deliveries',
        'sep-3415-envelope-webhook-id-format',
        'sep-3415-ssrf-no-redirects'
      ]) {
        expect(checks.get(id)?.status, id).toBe('SUCCESS');
      }
    },
    TIMEOUT
  );

  // The shape a hardened server is in, and the shape the second implementation
  // the suite was run against was in.
  test(
    'refusing the loopback callback passes the SSRF rows and grades nothing else green',
    async () => {
      const checks = await deliveryChecks({
        capability: { listChanged: true },
        descriptors: [
          descriptor({ name: 'hook.event', delivery: ['webhook'] })
        ],
        subscribe: { rejectNonRoutableUrl: true }
      });
      expect(checks.get('sep-3415-ssrf-validate-callback-url')?.status).toBe(
        'SUCCESS'
      );
      expect(checks.get('sep-3415-ssrf-reject-non-routable')?.status).toBe(
        'SUCCESS'
      );
      const signature = checks.get('sep-3415-delivery-signature-formula');
      expect(signature?.details?.untestable).toBe(true);
      expect(signature?.errorMessage).toContain('EVENTS_WEBHOOK_CALLBACK_BASE');
      // The refusal answers two SSRF rows and not the other two, which still
      // have to be reported: a row that appears only on the delivering path
      // makes the two runs' counts incomparable.
      for (const id of [
        'sep-3415-ssrf-no-redirects',
        'sep-3415-ssrf-validate-at-delivery-time'
      ]) {
        expect(checks.get(id), id).toBeDefined();
        expect(checks.get(id)?.details?.untestable, id).toBe(true);
      }
    },
    TIMEOUT
  );

  test(
    'accepting the callback and then never delivering fails nothing it cannot see',
    async () => {
      // Subscribe accepted, nothing POSTed: the SSRF row says so rather than
      // claiming the server passed a check it was never put to.
      const checks = await deliveryChecks({
        capability: { listChanged: true },
        descriptors: [
          descriptor({ name: 'hook.event', delivery: ['webhook'] })
        ],
        subscribe: { acceptHttpUrl: true }
      });
      const validate = checks.get('sep-3415-ssrf-validate-callback-url');
      expect(validate?.status).toBe('WARNING');
      expect(validate?.errorMessage).toContain('nothing was delivered');
      expect(
        checks.get('sep-3415-ssrf-reject-non-routable')?.errorMessage
      ).toContain('delivery-time validation');
      expect(
        checks.get('sep-3415-delivery-post-json')?.details?.untestable
      ).toBe(true);
    },
    TIMEOUT
  );
});

describe.concurrent('reject-non-routable, apart from the scheme rule', () => {
  const hook = [descriptor({ name: 'hook.event', delivery: ['webhook'] })];

  // The scheme rule refuses the http loopback receiver on its own, so that
  // refusal used to pass this row for a server that never checks routability.
  test(
    'a server enforcing https alone fails when it dials the https loopback probe',
    async () => {
      const checks = await deliveryChecks({
        capability: { listChanged: true },
        descriptors: hook,
        delivery: {}
      });
      expect(checks.get('sep-3415-ssrf-validate-callback-url')?.status).toBe(
        'SUCCESS'
      );
      const check = checks.get('sep-3415-ssrf-reject-non-routable');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('connected to it');
    },
    TIMEOUT
  );

  test(
    'an error returned after dialling the probe is not a refusal',
    async () => {
      const checks = await deliveryChecks({
        capability: { listChanged: true },
        descriptors: hook,
        delivery: { synchronousVerification: true }
      });
      const check = checks.get('sep-3415-ssrf-reject-non-routable');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('only after connecting');
      expect(check?.details?.code).toBe(-32027);
    },
    TIMEOUT
  );

  test(
    'accepting the probe without ever dialling it warns',
    async () => {
      const checks = await deliveryChecks({
        capability: { listChanged: true },
        descriptors: hook
      });
      const check = checks.get('sep-3415-ssrf-reject-non-routable');
      expect(check?.status).toBe('WARNING');
      expect(check?.errorMessage).toContain('delivery-time validation');
    },
    TIMEOUT
  );

  test(
    'refusing the probe without dialling it passes',
    async () => {
      const checks = await deliveryChecks({
        capability: { listChanged: true },
        descriptors: hook,
        subscribe: { rejectNonRoutableUrl: true },
        delivery: {}
      });
      const check = checks.get('sep-3415-ssrf-reject-non-routable');
      expect(check?.status).toBe('SUCCESS');
      expect(check?.details?.connections).toBe(0);
    },
    TIMEOUT
  );
});

describe.concurrent('the verification handshake', () => {
  // The divergence this row exists for: kitchen-sink delivers with no handshake
  // at all, because the handshake does not exist yet.
  test(
    'delivering with no challenge fails, and says what it lets an attacker do',
    async () => {
      const checks = await deliveryChecks(delivering({ verify: false }));
      const check = checks.get(
        'sep-3415-verification-required-before-delivery'
      );
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('third party');
      expect(
        checks.get('sep-3415-verification-challenge-echo')?.details?.untestable
      ).toBe(true);
    },
    TIMEOUT
  );

  // A server that verifies inside events/subscribe, the way the document's
  // "returned synchronously from events/subscribe" reads, refuses a callback
  // that echoes the wrong nonce with -32027 challenge_failed.
  test(
    'refusing a wrong echo with -32027 challenge_failed passes the failure row',
    async () => {
      const checks = await deliveryChecks(
        delivering({ synchronousVerification: true })
      );
      const check = checks.get('sep-3415-verification-failure-error');
      expect(check?.status).toBe('SUCCESS');
    },
    TIMEOUT
  );

  test(
    'accepting a subscription whose echo was wrong fails the failure row',
    async () => {
      const checks = await deliveryChecks(
        delivering({ synchronousVerification: true, ignoreFailedEcho: true })
      );
      const check = checks.get('sep-3415-verification-failure-error');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('-32027');
    },
    TIMEOUT
  );

  // The default fixture challenges after subscribe returns and ignores the
  // answer, so it delivers to an endpoint that never consented.
  test(
    'delivering after a wrong echo fails the failure row',
    async () => {
      const checks = await deliveryChecks(delivering());
      const check = checks.get('sep-3415-verification-failure-error');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('delivered');
    },
    TIMEOUT
  );

  test(
    'with no challenge at all, the failure row stays untestable',
    async () => {
      const checks = await deliveryChecks(delivering({ verify: false }));
      expect(
        checks.get('sep-3415-verification-failure-error')?.details?.untestable
      ).toBe(true);
    },
    TIMEOUT
  );

  // The probe callbacks used to answer every POST with their failure status,
  // the challenge included, so a server that verifies synchronously could not
  // subscribe them and every probe row went untestable.
  test(
    'a synchronous verifier still has its probe rows graded',
    async () => {
      const checks = await deliveryChecks(
        delivering({ synchronousVerification: true })
      );
      for (const id of [
        'sep-3415-delivery-410-non-retryable',
        'sep-3415-delivery-413-non-retryable',
        'sep-3415-delivery-retry-observed',
        'sep-3415-ssrf-no-redirects'
      ]) {
        const check = checks.get(id);
        expect(
          check?.details?.untestable,
          `${id}: ${check?.errorMessage}`
        ).not.toBe(true);
        expect(check?.status, `${id}: ${check?.errorMessage}`).toBe('SUCCESS');
      }
    },
    TIMEOUT
  );

  test(
    'delivering an event before the challenge fails',
    async () => {
      const checks = await deliveryChecks(
        delivering({ eventBeforeVerification: true })
      );
      const check = checks.get(
        'sep-3415-verification-required-before-delivery'
      );
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('before the verification');
    },
    TIMEOUT
  );
});

describe.concurrent('signing', () => {
  // The divergence this row exists for: kitchen-sink keys the HMAC on the
  // literal `whsec_…` string, where the document says the key is the
  // base64-decoded bytes after the prefix. No Standard Webhooks receiver
  // verifies those signatures.
  test(
    'keying the HMAC on the literal whsec_ string fails',
    async () => {
      const checks = await deliveryChecks(
        delivering({ literalKeySignature: true })
      );
      const check = checks.get('sep-3415-delivery-signature-formula');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('did not verify over the raw body');
      // Freshness is graded separately, so a wrong formula must not be
      // reported as reusing timestamps it plainly did freshen.
      expect(
        checks.get('sep-3415-delivery-retry-regenerates-signature')?.status
      ).toBe('SUCCESS');
    },
    TIMEOUT
  );

  test(
    'omitting webhook-signature fails the header row and un-grades the formula',
    async () => {
      const checks = await deliveryChecks(
        delivering({ omitHeaders: ['webhook-signature'] })
      );
      const headers = checks.get('sep-3415-delivery-standard-webhooks-headers');
      expect(headers?.status).toBe('FAILURE');
      expect(headers?.errorMessage).toContain('webhook-signature');
      expect(
        checks.get('sep-3415-delivery-signature-formula')?.details?.untestable
      ).toBe(true);
    },
    TIMEOUT
  );

  test(
    'using the eventId as webhook-id fails the per-message row',
    async () => {
      const checks = await deliveryChecks(
        delivering({ webhookIdIsEventId: true })
      );
      const check = checks.get('sep-3415-delivery-webhook-id-per-message');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain(
        'used the `eventId` as `webhook-id`'
      );
    },
    TIMEOUT
  );

  test(
    'omitting the subscription id header fails, and says why it matters',
    async () => {
      const checks = await deliveryChecks(
        delivering({ omitSubscriptionIdHeader: true })
      );
      const check = checks.get('sep-3415-delivery-subscription-id-header');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('pick a secret');
    },
    TIMEOUT
  );

  test(
    'a subscription id header for another subscription fails',
    async () => {
      const checks = await deliveryChecks(
        delivering({ wrongSubscriptionIdHeader: true })
      );
      const check = checks.get('sep-3415-delivery-subscription-id-header');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('other than the subscribe');
    },
    TIMEOUT
  );
});

describe.concurrent('transport and body', () => {
  test(
    'delivering as text/plain fails the POST-and-JSON row',
    async () => {
      const checks = await deliveryChecks(
        delivering({ contentType: 'text/plain' })
      );
      const check = checks.get('sep-3415-delivery-post-json');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('text/plain');
    },
    TIMEOUT
  );

  test(
    'a body past 256 KiB warns rather than fails',
    async () => {
      const checks = await deliveryChecks(delivering({ oversizedBody: true }));
      const check = checks.get('sep-3415-delivery-body-size');
      expect(check?.status).toBe('WARNING');
      expect(check?.errorMessage).toContain('256 KiB');
    },
    TIMEOUT
  );
});

describe.concurrent('retry exhaustion', () => {
  const id = 'sep-3415-delivery-retries-bounded';
  const withControl = (
    mode: NonNullable<EventsFixtureOptions['webhookRetryControl']>
  ): EventsFixtureOptions => ({
    ...delivering(),
    webhookRetryControl: mode
  });

  test(
    'retry observation cannot establish a bound without a diagnostic control',
    async () => {
      const checks = await deliveryChecks(delivering({ attempts: 12 }));
      expect(checks.get(id)?.status).toBe('WARNING');
      expect(checks.get(id)?.details?.untestable).toBe(true);
      expect(checks.get(id)?.errorMessage).toContain(
        'events_conformance_webhook_retry'
      );
      expect(checks.get('sep-3415-delivery-retry-observed')?.status).toBe(
        'SUCCESS'
      );
      expect(
        checks.get('sep-3415-delivery-retry-regenerates-signature')?.status
      ).toBe('SUCCESS');
    },
    TIMEOUT
  );

  test(
    'persistent 503 exhausts both accelerated limits independently',
    async () => {
      const checks = await deliveryChecks(withControl('bounded'));
      const check = checks.get(id);
      expect(check?.status, check?.errorMessage).toBe('SUCCESS');
      expect(check?.details?.probes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reason: 'attempts', attempts: 3 }),
          expect.objectContaining({ reason: 'elapsed' })
        ])
      );
    },
    TIMEOUT
  );

  test.each(['ignore-count', 'ignore-elapsed'] as const)(
    '%s is detected on the wire rather than marked SUCCESS',
    async (mode) => {
      const check = (await deliveryChecks(withControl(mode))).get(id);
      expect(check?.status, check?.errorMessage).toBe('WARNING');
      expect(check?.details?.untestable).not.toBe(true);
      expect(check?.errorMessage).toContain(
        mode === 'ignore-count' ? 'attempts:' : 'elapsed:'
      );
    },
    TIMEOUT
  );

  test(
    'releasing a diagnostic subscription stops retries without exhaustion',
    async () => {
      const fixture = await startEventsFixture(withControl('ignore-count'));
      const receiver = await startReceiver();
      const path = '/cancel-retry';
      const url = receiver.url + path;
      receiver.behave(path, { kind: 'always-fail', status: 503 });
      let id = 0;
      const rpc = async (method: string, params: Record<string, unknown>) => {
        const response = await fetch(fixture.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'mcp-method': method,
            'mcp-name': String(params.name ?? '')
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })
        });
        expect(response.ok).toBe(true);
        const body = (await response.json()) as {
          result?: unknown;
          error?: unknown;
        };
        expect(body.error).toBeUndefined();
        return body.result;
      };
      const control = (args: Record<string, unknown>) =>
        rpc('tools/call', {
          name: 'events_conformance_webhook_retry',
          arguments: { url, ...args }
        });
      const params = {
        name: 'hook.event',
        arguments: {},
        delivery: { mode: 'webhook', url }
      };
      try {
        await control({
          op: 'configure',
          maxAttempts: 3,
          maxElapsedMs: 10000,
          retryGapMs: 500
        });
        await rpc('events/subscribe', {
          ...params,
          delivery: {
            ...params.delivery,
            secret: 'whsec_' + Buffer.alloc(32).toString('base64')
          }
        });
        const first = await receiver.waitFor(
          path,
          (d) => d.respondedStatus === 503,
          2000
        );
        expect(first).toBeDefined();
        const webhookId = first?.headers['webhook-id'];
        expect(webhookId).toBeTruthy();
        const attempts = () => {
          const seen = receiver.on(path);
          return seen.filter((d) => d.headers['webhook-id'] === webhookId);
        };
        await rpc('events/unsubscribe', params);
        expect(fixture.liveSubscriptions()).toHaveLength(0);
        const count = attempts().length;
        await new Promise((resolve) => setTimeout(resolve, 1200));
        expect(attempts()).toHaveLength(count);
        expect(await control({ op: 'status', webhookId })).toEqual({
          content: [{ type: 'text', text: '{"state":"pending"}' }],
          resultType: 'complete'
        });
        await control({ op: 'clear' });
      } finally {
        await fixture.close();
        await receiver.close();
      }
    },
    TIMEOUT
  );

  test.each(['decline', 'no-terminal'] as const)(
    '%s cannot establish exhaustion',
    async (mode) => {
      const check = (await deliveryChecks(withControl(mode))).get(id);
      expect(check?.status).toBe('WARNING');
      expect(check?.details?.untestable).toBe(true);
    },
    TIMEOUT
  );
});

describe.concurrent('retries and redirects', () => {
  test(
    'reusing the timestamp across retries fails the freshness row',
    async () => {
      const checks = await deliveryChecks(
        delivering({ staleRetrySignature: true })
      );
      const check = checks.get('sep-3415-delivery-retry-regenerates-signature');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('freshness window');
    },
    TIMEOUT
  );

  // webhook-timestamp is in whole seconds, so two attempts inside one second
  // carry the same stamp whether or not the server regenerated it. mcpkit's
  // first retry is 500ms out, which made this row flap on it.
  test(
    'sub-second retries sharing a stamp do not fail the freshness row',
    async () => {
      const checks = await deliveryChecks(delivering({ retryGapMs: 300 }));
      const check = checks.get('sep-3415-delivery-retry-regenerates-signature');
      expect(check?.status, check?.errorMessage).not.toBe('FAILURE');
    },
    TIMEOUT
  );

  test(
    'retrying after 410 and 413 fails both non-retryable rows',
    async () => {
      const checks = await deliveryChecks(
        delivering({ retryNonRetryable: true, attempts: 3 })
      );
      const gone = checks.get('sep-3415-delivery-410-non-retryable');
      expect(gone?.status).toBe('FAILURE');
      expect(gone?.errorMessage).toContain('non-retryable');
      expect(checks.get('sep-3415-delivery-413-non-retryable')?.status).toBe(
        'FAILURE'
      );
    },
    TIMEOUT
  );

  test(
    'suspending the subscription after a 410 fails the 410 row alone',
    async () => {
      const checks = await deliveryChecks(delivering({ stopAfterGone: true }));
      const gone = checks.get('sep-3415-delivery-410-non-retryable');
      expect(gone?.status).toBe('FAILURE');
      expect(gone?.errorMessage).toContain('must not suspend');
      expect(checks.get('sep-3415-delivery-413-non-retryable')?.status).toBe(
        'SUCCESS'
      );
    },
    TIMEOUT
  );

  test(
    'a source that fires once leaves 410 survival untestable, not green',
    async () => {
      const checks = await deliveryChecks(delivering({ followUpEvents: 0 }));
      const gone = checks.get('sep-3415-delivery-410-non-retryable');
      expect(gone?.details?.untestable).toBe(true);
      expect(gone?.status).toBe('WARNING');
    },
    TIMEOUT
  );

  test(
    'a categorical lastError on the refresh after a 413 passes',
    async () => {
      const checks = await deliveryChecks(delivering({ deliveryStatus: true }));
      const row = checks.get('sep-3415-delivery-status-last-error-category');
      expect(row?.status, row?.errorMessage).toBe('SUCCESS');
      expect(row?.details?.lastError).toBe('http_4xx');
    },
    TIMEOUT
  );

  test(
    'a lastError carrying the endpoint response fails',
    async () => {
      const checks = await deliveryChecks(
        delivering({
          deliveryStatus: {
            lastError: '413 Payload Too Large: <html>nope</html>'
          }
        })
      );
      const row = checks.get('sep-3415-delivery-status-last-error-category');
      expect(row?.status).toBe('FAILURE');
      expect(row?.errorMessage).toContain('not one of');
    },
    TIMEOUT
  );

  test(
    'no deliveryStatus leaves lastError untestable',
    async () => {
      const checks = await deliveryChecks(delivering());
      const row = checks.get('sep-3415-delivery-status-last-error-category');
      expect(row?.details?.untestable).toBe(true);
    },
    TIMEOUT
  );

  test(
    'following a 302 fails the no-redirects row',
    async () => {
      const checks = await deliveryChecks(
        delivering({ followRedirects: true })
      );
      const check = checks.get('sep-3415-ssrf-no-redirects');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('followed a 302');
    },
    TIMEOUT
  );
});

describe.concurrent('control envelopes', () => {
  test(
    'an unsigned envelope fails, since a receiver cannot verify it',
    async () => {
      const checks = await deliveryChecks(delivering({ signEnvelopes: false }));
      const check = checks.get('sep-3415-envelope-signed-like-deliveries');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('cannot verify it');
    },
    TIMEOUT
  );

  test(
    'a webhook-id outside msg_<type>_<random> warns',
    async () => {
      const checks = await deliveryChecks(
        delivering({ envelopeIdFormat: 'plain' })
      );
      const check = checks.get('sep-3415-envelope-webhook-id-format');
      expect(check?.status).toBe('WARNING');
      expect(check?.errorMessage).toContain('outside the documented form');
    },
    TIMEOUT
  );

  // These two normally report untestable, because no client can ask a server
  // for a retention gap or a revocation. A server that sends one unasked is
  // graded on it, which is the only evidence these checks work.
  test(
    'gap and terminated envelopes are graded when they arrive',
    async () => {
      const quiet = await deliveryChecks(delivering());
      expect(quiet.get('sep-3415-envelope-gap')?.details?.untestable).toBe(
        true
      );
      expect(
        quiet.get('sep-3415-envelope-terminated')?.details?.untestable
      ).toBe(true);

      const sent = await deliveryChecks(
        delivering({ gapEnvelope: true, terminatedEnvelope: true })
      );
      expect(sent.get('sep-3415-envelope-gap')?.status).toBe('SUCCESS');
      expect(sent.get('sep-3415-envelope-terminated')?.status).toBe('SUCCESS');
    },
    TIMEOUT * 2
  );

  test(
    'a gap envelope with no fresh cursor warns',
    async () => {
      const checks = await deliveryChecks(
        delivering({ gapEnvelope: { cursor: null } })
      );
      const check = checks.get('sep-3415-envelope-gap');
      expect(check?.status).toBe('WARNING');
      expect(check?.errorMessage).toContain('nothing to persist');
    },
    TIMEOUT
  );
});

describe.concurrent(
  'envelopes a control asks for, on this subscription',
  () => {
    const withControls = (
      controls: EventsFixtureOptions['webhookEnvelopeControls']
    ): EventsFixtureOptions => ({
      ...delivering(),
      webhookEnvelopeControls: controls
    });

    test(
      'a gap and a termination on request both grade, and count as signed envelopes',
      async () => {
        const checks = await deliveryChecks(
          withControls({ gap: true, terminate: true })
        );
        expect(checks.get('sep-3415-envelope-gap')?.status).toBe('SUCCESS');
        expect(checks.get('sep-3415-envelope-terminated')?.status).toBe(
          'SUCCESS'
        );
        expect(
          checks.get('sep-3415-envelope-signed-like-deliveries')?.status
        ).toBe('SUCCESS');
      },
      TIMEOUT
    );

    test(
      'envelopes missing their cursor or error warn',
      async () => {
        const checks = await deliveryChecks(
          withControls({ gap: { cursor: null }, terminate: { error: null } })
        );
        // Graded from the envelope that arrived, not reported untestable, which
        // is also a WARNING and would pass the status check on its own.
        const gap = checks.get('sep-3415-envelope-gap');
        expect(gap?.status).toBe('WARNING');
        expect(gap?.details?.body).toMatchObject({ type: 'gap', cursor: null });
        const terminated = checks.get('sep-3415-envelope-terminated');
        expect(terminated?.status).toBe('WARNING');
        expect(terminated?.details?.body).toMatchObject({
          type: 'terminated',
          error: null
        });
      },
      TIMEOUT
    );

    test(
      'a control that acknowledges and sends nothing is graded, not untestable',
      async () => {
        const checks = await deliveryChecks(
          withControls({ gap: 'silent', terminate: 'silent' })
        );
        const gap = checks.get('sep-3415-envelope-gap');
        expect(gap?.status).toBe('WARNING');
        expect(gap?.details?.untestable).toBeUndefined();
        const terminated = checks.get('sep-3415-envelope-terminated');
        expect(terminated?.status).toBe('FAILURE');
        expect(terminated?.details?.untestable).toBeUndefined();
        expect(terminated?.errorMessage).toContain('never told');
      },
      TIMEOUT
    );

    test(
      'without the controls both rows stay untestable and name them',
      async () => {
        const checks = await deliveryChecks(delivering());
        const gap = checks.get('sep-3415-envelope-gap');
        expect(gap?.details?.untestable).toBe(true);
        expect(gap?.errorMessage).toContain('events_conformance_webhook_gap');
        const terminated = checks.get('sep-3415-envelope-terminated');
        expect(terminated?.details?.untestable).toBe(true);
        expect(terminated?.errorMessage).toContain(
          'events_conformance_webhook_terminate'
        );
      },
      TIMEOUT
    );
  }
);

describe.concurrent('confirming intent without a handshake', () => {
  // The document allows four consent paths and the harness can only see two of
  // them. Before this, a server that read the receiver's well-known document and
  // delivered without a challenge failed the rule it had just satisfied.
  test(
    'a server that reads the well-known document passes without challenging',
    async () => {
      const checks = await deliveryChecks(
        delivering({ verifyViaWellKnown: true, verify: false })
      );
      const check = checks.get(
        'sep-3415-verification-required-before-delivery'
      );
      expect(check?.status).toBe('SUCCESS');
      expect(check?.details?.via).toBe(
        '/.well-known/mcp-webhook-receiver.json'
      );
      // The challenge rows say why they were not exercised, and how to force it.
      const echo = checks.get('sep-3415-verification-challenge-echo');
      expect(echo?.details?.untestable).toBe(true);
      expect(echo?.errorMessage).toContain('EVENTS_RECEIVER_WELL_KNOWN=0');
    },
    TIMEOUT
  );

  test(
    'delivering with neither a challenge nor a document read still fails',
    async () => {
      const checks = await deliveryChecks(delivering({ verify: false }));
      const check = checks.get(
        'sep-3415-verification-required-before-delivery'
      );
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('third party');
    },
    TIMEOUT
  );
});

describe.concurrent('the -32027 error-table row', () => {
  test(
    'a categorised challenge failure passes, and an uncategorised one warns',
    async () => {
      const ok = await deliveryChecks(
        delivering({ synchronousVerification: true })
      );
      const good = ok.get('sep-3415-error-callback-endpoint-error');
      expect(good?.status).toBe('SUCCESS');
      expect(good?.details?.reason).toBe('challenge_failed');

      const vague = await deliveryChecks(
        delivering({
          synchronousVerification: true,
          challengeFailureReason: 'it did not work'
        })
      );
      const check = vague.get('sep-3415-error-callback-endpoint-error');
      expect(check?.status).toBe('WARNING');
      expect(check?.errorMessage).toContain('not one of the documented');
    },
    TIMEOUT * 2
  );

  test(
    'the wrong code for a failed callback fails the row',
    async () => {
      const checks = await deliveryChecks(
        delivering({
          synchronousVerification: true,
          challengeFailureCode: -32603
        })
      );
      const check = checks.get('sep-3415-error-callback-endpoint-error');
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('-32027 CallbackEndpointError');
    },
    TIMEOUT
  );

  test(
    'a run where no callback ever fails reports the row untestable',
    async () => {
      const checks = await deliveryChecks(delivering());
      const check = checks.get('sep-3415-error-callback-endpoint-error');
      expect(check?.details?.untestable).toBe(true);
      expect(check?.errorMessage).toContain('never provoked');
    },
    TIMEOUT
  );
});

describe.concurrent('leaking the endpoint response', () => {
  // Retires an unconditional SUCCESS: the row used to pass on a run where
  // nothing had failed, so it could never have caught a leak.
  test(
    'echoing the endpoint body back in the error fails',
    async () => {
      const checks = await deliveryChecks(
        delivering({
          synchronousVerification: true,
          challengeFailureLeaksBody: true
        })
      );
      const check = checks.get(
        'sep-3415-verification-no-raw-endpoint-responses'
      );
      expect(check?.status).toBe('FAILURE');
      expect(check?.errorMessage).toContain('reflection');
    },
    TIMEOUT
  );

  test(
    'reporting only the category passes, and a quiet run is untestable',
    async () => {
      const ok = await deliveryChecks(
        delivering({ synchronousVerification: true })
      );
      expect(
        ok.get('sep-3415-verification-no-raw-endpoint-responses')?.status
      ).toBe('SUCCESS');

      const quiet = await deliveryChecks(delivering());
      const check = quiet.get(
        'sep-3415-verification-no-raw-endpoint-responses'
      );
      expect(check?.details?.untestable).toBe(true);
      expect(check?.status).toBe('WARNING');
    },
    TIMEOUT * 2
  );
});

describe.concurrent(
  'a hardened server the harness can still be delivered to',
  () => {
    // The harness listens on loopback and a hardened server refuses a loopback
    // callback, correctly. Both facts cannot hold in one subscription, so without
    // an override the delivery rows are unreachable on any server that enforces
    // the rule the SSRF rows grade.
    test(
      'the SSRF rows are graded first, then the guard is lifted for one origin',
      async () => {
        const checks = await deliveryChecks({
          capability: { listChanged: true },
          descriptors: [
            descriptor({ name: 'hook.event', delivery: ['webhook'] })
          ],
          subscribe: {
            allowCallbackOriginControl: true,
            rejectNonRoutableUrl: true
          },
          delivery: {}
        });

        // Graded against the default configuration, before anything was lifted.
        expect(checks.get('sep-3415-ssrf-validate-callback-url')?.status).toBe(
          'SUCCESS'
        );
        expect(checks.get('sep-3415-ssrf-reject-non-routable')?.status).toBe(
          'SUCCESS'
        );

        // And the behavioural rows now grade, which is the whole point.
        for (const id of [
          'sep-3415-delivery-post-json',
          'sep-3415-delivery-standard-webhooks-headers',
          'sep-3415-delivery-signature-formula',
          'sep-3415-verification-required-before-delivery',
          'sep-3415-envelope-type-discriminator'
        ]) {
          expect(checks.get(id)?.status, id).toBe('SUCCESS');
        }

        // A delivery to a deliberately-permitted origin proves nothing about
        // delivery-time revalidation, so that row says so rather than passing.
        const rebind = checks.get('sep-3415-ssrf-validate-at-delivery-time');
        expect(rebind?.status).toBe('SKIPPED');
        expect(rebind?.errorMessage).toContain('permitted through');
      },
      TIMEOUT * 2
    );

    test(
      'without the control the rows stay untestable and name both ways out',
      async () => {
        const checks = await deliveryChecks({
          capability: { listChanged: true },
          descriptors: [
            descriptor({ name: 'hook.event', delivery: ['webhook'] })
          ],
          subscribe: {},
          delivery: {}
        });
        expect(checks.get('sep-3415-ssrf-validate-callback-url')?.status).toBe(
          'SUCCESS'
        );
        const check = checks.get('sep-3415-delivery-signature-formula');
        expect(check?.details?.untestable).toBe(true);
        expect(check?.errorMessage).toContain('EVENTS_WEBHOOK_CALLBACK_BASE');
        expect(check?.errorMessage).toContain(
          'events_conformance_allow_callback_origin'
        );
      },
      TIMEOUT
    );
  }
);
