/**
 * Events client, push mode.
 *
 * Each type's first stream confirms with `notifications/events/active`,
 * delivers one event, sends four heartbeats 500ms apart, then goes silent
 * without closing. Later streams heartbeat until the client hangs up. The sketch says a client SHOULD treat
 * a stream as dead after two heartbeat intervals of silence and reconnect with
 * its cursor.
 *
 * The heartbeat interval is never announced to the client, so this grades the
 * reconnect inside the run window only, as a WARNING. A client that assumes
 * the 30s maximum would need over a minute to notice. "Do not apply the
 * default request timeout to events/stream" needs a window longer than any
 * client's default timeout, and stays excluded in sep-3415.yaml for now
 * (modelcontextprotocol/conformance#540).
 *
 * Two more types grade what a client does with the control notifications
 * (modelcontextprotocol/conformance#636). One stream sends
 * `notifications/events/error` and then an event: the error is recoverable,
 * so the client keeps that stream. The other sends
 * `notifications/events/terminated` and closes: the subscription is gone, so
 * the client does not open it again. Neither of these streams goes silent.
 */

import http from 'http';
import { ConformanceCheck } from '../../../types.js';
import {
  EVENTS_ACTIVE_NOTIFICATION,
  EVENTS_ERROR_NOTIFICATION,
  EVENTS_EVENT_NOTIFICATION,
  EVENTS_FORBIDDEN,
  EVENTS_HEARTBEAT_NOTIFICATION,
  EVENTS_STREAM_METHOD,
  EVENTS_TERMINATED_NOTIFICATION,
  SUBSCRIPTION_ID_META
} from '../../server/events/helpers.js';
import {
  CURSORLESS_TYPE,
  EventsClientScenarioBase,
  REPLAY_TYPE,
  clientUntestable,
  cursorOf,
  descriptor,
  graded
} from './helpers.js';

/** Its first stream reports a recoverable `error`, then delivers an event. */
const ERROR_TYPE = 'conformance.errors';
/** Its first stream sends `terminated` and closes. */
const TERMINATED_TYPE = 'conformance.terminated';

const HEARTBEAT_MS = 500;
const HEARTBEATS_BEFORE_SILENCE = 4;

export class EventsClientPushScenario extends EventsClientScenarioBase {
  name = 'events-client-push';
  description =
    'Events client, push mode: treats a silent stream as dead and reconnects with its cursor, and never replays a null cursor.';
  protected durationMs = 9000;
  protected mode = 'push' as const;

  /** The last cursor each type's first stream sent before going silent. */
  private lastCursor = new Map<string, string | null>();
  private timers = new Set<NodeJS.Timeout>();

  async start(ctx: Parameters<EventsClientScenarioBase['start']>[0]) {
    this.lastCursor = new Map();
    return super.start(ctx);
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers.clear();
    this.server?.closeAllConnections?.();
    return super.stop();
  }

  protected extraDescriptors(): object[] {
    return [
      descriptor(ERROR_TYPE, 'push'),
      descriptor(TERMINATED_TYPE, 'push')
    ];
  }

  protected handleEvents(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    request: any
  ): boolean {
    if (request.method !== EVENTS_STREAM_METHOD) return false;
    const name = String(request.params?.name);
    const first = this.requestsFor(EVENTS_STREAM_METHOD, name).length === 1;
    const replay = name === REPLAY_TYPE;
    const meta = { [SUBSCRIPTION_ID_META]: request.id };
    const send = this.openSse(res);

    let n = 0;
    const position = () => (replay ? `p-${n}` : null);
    send({
      jsonrpc: '2.0',
      method: EVENTS_ACTIVE_NOTIFICATION,
      params: {
        cursor: position(),
        truncated: false,
        heartbeatMs: HEARTBEAT_MS,
        _meta: meta
      }
    });
    if (first && name === TERMINATED_TYPE) {
      send({
        jsonrpc: '2.0',
        method: EVENTS_TERMINATED_NOTIFICATION,
        params: {
          error: { code: EVENTS_FORBIDDEN, message: 'Forbidden' },
          _meta: meta
        }
      });
      res.end();
      return true;
    }
    if (first && name === ERROR_TYPE) {
      send({
        jsonrpc: '2.0',
        method: EVENTS_ERROR_NOTIFICATION,
        params: {
          error: { code: -32603, message: 'upstream fetch failed' },
          _meta: meta
        }
      });
    }
    send({
      jsonrpc: '2.0',
      method: EVENTS_EVENT_NOTIFICATION,
      params: {
        eventId: `${name}-1`,
        name,
        timestamp: new Date().toISOString(),
        data: {},
        cursor: position(),
        _meta: meta
      }
    });

    const goesSilent = first && name !== ERROR_TYPE && name !== TERMINATED_TYPE;
    const timer = setInterval(() => {
      if (goesSilent && n >= HEARTBEATS_BEFORE_SILENCE) {
        clearInterval(timer);
        this.timers.delete(timer);
        return;
      }
      n++;
      send({
        jsonrpc: '2.0',
        method: EVENTS_HEARTBEAT_NOTIFICATION,
        params: { cursor: position(), _meta: meta }
      });
      if (first) this.lastCursor.set(name, position());
    }, HEARTBEAT_MS);
    this.timers.add(timer);
    const done = () => {
      clearInterval(timer);
      this.timers.delete(timer);
    };
    // `res`, not `req`: Node closes the request side as soon as the body has
    // been read, long before the client hangs up.
    res.on('close', done);
    return true;
  }

  getChecks(): ConformanceCheck[] {
    const checks: ConformanceCheck[] = [];
    const ticks = this.requestsFor(EVENTS_STREAM_METHOD, REPLAY_TYPE);

    const RECONNECT_ID = 'sep-3415-client-stream-reconnect-with-cursor';
    const RECONNECT_DESC =
      'A client that has received no message on the stream for three times the granted `heartbeatMs`, counted from `notifications/events/active`, SHOULD treat the stream as dead and reconnect with its cursor.';
    const expected = this.lastCursor.get(REPLAY_TYPE);
    if (ticks.length === 0) {
      checks.push(
        clientUntestable(
          RECONNECT_ID,
          RECONNECT_DESC,
          `the client never opened a stream for ${REPLAY_TYPE}`,
          'WARNING'
        )
      );
    } else if (ticks.length === 1) {
      checks.push(
        graded(
          RECONNECT_ID,
          RECONNECT_DESC,
          false,
          'WARNING',
          `The stream for ${REPLAY_TYPE} heartbeat every ${HEARTBEAT_MS}ms and then went silent, and the client did not reconnect within the ${this.durationMs / 1000}s run.`
        )
      );
    } else {
      const sent = cursorOf(ticks[1].params);
      checks.push(
        graded(
          RECONNECT_ID,
          RECONNECT_DESC,
          sent === expected,
          'WARNING',
          `The client reconnected with cursor ${JSON.stringify(sent)}; the last heartbeat before the silence carried ${JSON.stringify(expected)}.`
        )
      );
    }

    const NULL_ID = 'sep-3415-client-null-cursor-not-replayed';
    const NULL_DESC =
      'A client receiving `cursor: null` MUST NOT attempt to persist or replay from it; on reconnect/resubscribe it sends `cursor: null`.';
    const later = this.requestsFor(EVENTS_STREAM_METHOD, CURSORLESS_TYPE).slice(
      1
    );
    const replayed = later.filter((r) => cursorOf(r.params) !== null);
    checks.push(
      later.length === 0
        ? clientUntestable(
            NULL_ID,
            NULL_DESC,
            `the client never reconnected its ${CURSORLESS_TYPE} stream, so no reconnect cursor was sent`,
            'FAILURE'
          )
        : graded(
            NULL_ID,
            NULL_DESC,
            replayed.length === 0,
            'FAILURE',
            `Every frame for ${CURSORLESS_TYPE} carried a null cursor, and the client reconnected with ${replayed.map((r) => JSON.stringify(r.params.cursor)).join(', ')}.`
          )
    );

    checks.push(
      this.oneStreamCheck(
        'sep-3415-client-stream-survives-error',
        '`notifications/events/error` reports a recoverable failure, such as a single failed upstream fetch. The subscription stays active, and the server retries and resumes.',
        ERROR_TYPE,
        `\`${EVENTS_ERROR_NOTIFICATION}\``
      ),
      this.oneStreamCheck(
        'sep-3415-client-no-reopen-after-terminated',
        'The client SDK SHOULD remove the subscription and notify the application.',
        TERMINATED_TYPE,
        `\`${EVENTS_TERMINATED_NOTIFICATION}\` (${EVENTS_FORBIDDEN} Forbidden)`
      )
    );

    checks.push(this.mcpNameSetCheck());

    return checks;
  }

  /**
   * The client kept to the one stream it opened for `name`: after `what`
   * there was nothing to reconnect for.
   */
  private oneStreamCheck(
    id: string,
    description: string,
    name: string,
    what: string
  ): ConformanceCheck {
    const streams = this.requestsFor(EVENTS_STREAM_METHOD, name);
    if (streams.length === 0) {
      return clientUntestable(
        id,
        description,
        `the client never opened a stream for ${name}`,
        'WARNING'
      );
    }
    return graded(
      id,
      description,
      streams.length === 1,
      'WARNING',
      `After ${what} on its stream for ${name}, the client opened ${streams.length - 1} more \`${EVENTS_STREAM_METHOD}\` request(s) for it.`,
      { streams: streams.length }
    );
  }
}
