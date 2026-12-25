import type { ScenarioContext, MockServer } from '../../mock-server';
import type {
  Scenario,
  ConformanceCheck,
  ScenarioUrls,
  SpecVersion
} from '../../types';
import { isStatefulVersion } from '../../connection/select';
import { untestableCheck } from '../untestable';

/** Per-request timeout the client is asked to use, via MCP_CONFORMANCE_CONTEXT. */
export const REQUEST_TIMEOUT_MS = 1000;
/**
 * The mock ends the hung call itself this long after `requestTimeoutMs`, so a
 * client that never gives up still gets an error and exits on its own.
 */
const DEADLINE_AFTER_TIMEOUT_MS = 2000;
/**
 * How early a cancel may arrive: the client's clock starts before the request
 * reaches the mock. Anything earlier is not a cancellation on timeout.
 */
const EARLY_TOLERANCE_MS = 500;
/**
 * How late after `requestTimeoutMs` a cancel still shows the configured value
 * took effect. Tighter than any common SDK default (seconds to minutes).
 */
const LATE_TOLERANCE_MS = 1000;
const POLL_MS = 25;

export const HUNG_TOOL_NAME = 'test_hung_tool';

interface HungCall {
  id: string | number;
  startedAt: number;
  cancelledAfterMs: number | null;
  cancelledBy: string | null;
  /** The call has ended on the server (stream closed or deadline). */
  settled: boolean;
}

function markCancelled(call: HungCall, by: string) {
  if (call.cancelledAfterMs !== null) return;
  call.cancelledAfterMs = Date.now() - call.startedAt;
  call.cancelledBy = by;
}

/** Stateful revisions: mark the call if the client sent a cancel for its id. */
function checkCancelNotification(call: HungCall, srv: MockServer | null) {
  const sent = srv?.recorded.some(
    (r) =>
      r.method === 'notifications/cancelled' &&
      (r.params as { requestId?: unknown } | undefined)?.requestId === call.id
  );
  if (sent) markCancelled(call, 'notifications/cancelled');
}

function specRefs(specVersion: SpecVersion) {
  return isStatefulVersion(specVersion)
    ? [
        {
          id: 'MCP-Lifecycle-Timeouts',
          url: `https://modelcontextprotocol.io/specification/${specVersion}/basic/lifecycle#timeouts`
        }
      ]
    : [
        {
          id: 'MCP-Cancellation-Timeouts',
          url: 'https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation#timeouts'
        }
      ];
}

/**
 * A tool call that never gets an answer from the server. A client that
 * follows the Timeouts SHOULDs gives up after its per-request timeout and
 * cancels the request: `notifications/cancelled` with the request id on
 * stateful revisions, closing the response stream on 2026-07-28.
 */
export class RequestTimeoutScenario implements Scenario {
  name = 'client-request-timeout';
  readonly source = { introducedIn: '2025-03-26' } as const;
  description =
    'Tests that a client gives up on a request that gets no response within its per-request timeout and cancels it (SHOULD)';

  private srv: MockServer | null = null;
  private specVersion: SpecVersion = '2025-11-25';
  /** Calls to the hung tool, in order. The checks look at the first one. */
  private calls: HungCall[] = [];

  async start(ctx: ScenarioContext): Promise<ScenarioUrls> {
    this.specVersion = ctx.specVersion;
    const stateful = isStatefulVersion(ctx.specVersion);

    // Each run gets its own list, so a handler still waiting from an earlier
    // run (the scenario instance is shared) cannot write into this one.
    const calls: HungCall[] = [];
    this.calls = calls;

    const srv: MockServer = await ctx.createServer({
      'tools/list': () => ({
        tools: [
          {
            name: HUNG_TOOL_NAME,
            description: 'A tool whose call never returns a result',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      }),
      'tools/call': async (params, request, extra) => {
        if (params.name !== HUNG_TOOL_NAME) {
          throw new Error(`Unknown tool: ${String(params.name)}`);
        }
        const call: HungCall = {
          id: request.id,
          startedAt: Date.now(),
          cancelledAfterMs: null,
          cancelledBy: null,
          settled: false
        };
        calls.push(call);
        // 2026-07-28: closing the response stream is the cancellation.
        const onAbort = () => markCancelled(call, 'response stream closed');
        extra.signal.addEventListener('abort', onAbort, { once: true });
        const deadline =
          call.startedAt + REQUEST_TIMEOUT_MS + DEADLINE_AFTER_TIMEOUT_MS;
        // Stateful: a cancelled request SHOULD NOT get a response, so the closing
        // error waits for the deadline, when the client has normally gone.
        while (Date.now() < deadline && !extra.signal.aborted) {
          await new Promise((r) => setTimeout(r, POLL_MS));
          if (stateful) checkCancelNotification(call, srv);
        }
        extra.signal.removeEventListener('abort', onAbort);
        call.settled = true;
        throw new Error(
          `No response by design: the call is held for ${REQUEST_TIMEOUT_MS + DEADLINE_AFTER_TIMEOUT_MS} ms`
        );
      }
    });
    this.srv = srv;
    return {
      serverUrl: srv.url,
      context: { requestTimeoutMs: REQUEST_TIMEOUT_MS }
    };
  }

  async stop() {
    await this.srv?.close();
    this.srv = null;
  }

  getChecks(): ConformanceCheck[] {
    const stateful = isStatefulVersion(this.specVersion);
    const specReferences = specRefs(this.specVersion);
    const how = stateful
      ? 'send notifications/cancelled for the request'
      : 'close the response stream';
    const cancelDescription = `Client cancels a request that got no response within its timeout (SHOULD ${how})`;
    const perRequestDescription = `Client cancels at the configured per-request timeout (${REQUEST_TIMEOUT_MS} ms), not at a default (SHOULD)`;

    const call = this.calls[0];
    if (!call) {
      const reason = `client never called ${HUNG_TOOL_NAME}`;
      return [
        untestableCheck(
          'client-cancels-timed-out-request',
          'ClientCancelsTimedOutRequest',
          cancelDescription,
          reason,
          specReferences,
          'WARNING'
        ),
        untestableCheck(
          'client-request-timeout-per-request',
          'ClientRequestTimeoutPerRequest',
          perRequestDescription,
          reason,
          specReferences,
          'WARNING'
        )
      ];
    }

    // The runner asks for checks once the client process has exited, which can
    // be before the handler noticed the cancel. On 2026-07-28 the exit itself
    // closes the stream of an open call, which by the spec is a cancellation.
    // The time is taken here, so it is an upper bound.
    if (!call.settled) {
      if (stateful) checkCancelNotification(call, this.srv);
      else markCancelled(call, 'client exited with the call open');
    }

    const timestamp = new Date().toISOString();
    const after = call.cancelledAfterMs;
    const details = {
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      cancelledAfterMs: after,
      cancelledBy: call.cancelledBy
    };
    const earliest = REQUEST_TIMEOUT_MS - EARLY_TOLERANCE_MS;
    const latest = REQUEST_TIMEOUT_MS + LATE_TOLERANCE_MS;
    const cancelled = after !== null && after >= earliest;
    const inWindow = cancelled && after <= latest;

    return [
      {
        id: 'client-cancels-timed-out-request',
        name: 'ClientCancelsTimedOutRequest',
        description: cancelDescription,
        status: cancelled ? 'SUCCESS' : 'WARNING',
        timestamp,
        specReferences,
        details,
        ...(!cancelled && {
          errorMessage:
            after === null
              ? call.settled
                ? `Client did not ${how} within ${REQUEST_TIMEOUT_MS + DEADLINE_AFTER_TIMEOUT_MS} ms of the call`
                : `Client exited before the deadline and did not ${how}`
              : `Call ended after ${after} ms, before the ${REQUEST_TIMEOUT_MS} ms timeout could fire`
        })
      },
      {
        id: 'client-request-timeout-per-request',
        name: 'ClientRequestTimeoutPerRequest',
        description: perRequestDescription,
        status: inWindow ? 'SUCCESS' : 'WARNING',
        timestamp,
        specReferences,
        details,
        ...(!inWindow && {
          errorMessage:
            after === null
              ? 'No cancellation observed'
              : `Cancelled after ${after} ms, expected ${earliest}-${latest} ms`
        })
      }
    ];
  }
}
