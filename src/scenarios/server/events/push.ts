/**
 * MCP Events: push delivery over a long-lived `events/stream` request.
 *
 * Scored against the merged design sketch on `main` of
 * modelcontextprotocol/experimental-ext-triggers-events. Each check's verbatim
 * excerpt lives beside its id in src/seps/sep-3415.yaml.
 *
 * Two things shape what this scenario can grade.
 *
 * The heartbeat is a MUST, and its interval is negotiated. The harness
 * suggests `heartbeatMs: 1000` on `events/stream`, and the server grants an
 * interval on `notifications/events/active`. With a grant, the window is three
 * grants (at least 5s), the client's dead-stream deadline. A server that
 * grants nothing may still heartbeat at the 30s default, so then the window
 * has to outlast 30s, which is why that default is 35s and why the scenario
 * needs `--timeout 60000` rather than the runner's 30s default. A shorter
 * window would report a compliant slow-heartbeat server as broken, which is
 * worse than taking the time.
 *
 * Several rows need a server doing something no protocol request can ask for:
 * an upstream failure (`stream-error-is-recoverable`), a retention gap
 * (`stream-gap-resends-active`), a termination (`stream-terminated-*`), or a
 * server-initiated close (`stream-final-result-*`).
 *
 * A fixture MAY expose diagnostic controls as ordinary tools, and this scenario
 * calls the two that are safe to fire mid-stream: neither ends the
 * subscription, so the rows below still see the heartbeats and deliveries they
 * grade. Termination is not fired, because it is terminal for the source and
 * these scenarios share one fixture process, so terminating here would poison
 * whatever runs next.
 *
 * A server with no controls is unaffected and keeps reporting untestable with
 * the missing prerequisite named, per src/scenarios/untestable.ts, rather than
 * passing vacuously against a server that simply never did it.
 */

import { ClientScenario, ConformanceCheck } from '../../../types';
import type { Connection, RunContext } from '../../../connection';
import { untestableCheck } from '../../untestable';
import {
  EVENTS_ACTIVE_NOTIFICATION,
  EVENTS_EXTENSION_ID,
  EVENTS_CONTROL_YIELD_ERROR,
  EVENTS_CONTROL_YIELD_GAP,
  EVENTS_CONTROL_TERMINATE,
  EVENTS_CONTROL_QUOTA,
  EVENTS_CONTROL_CATALOG,
  askControl,
  deliveryModes,
  type EventDescriptor,
  hasControl,
  fireControl,
  extensionsOf,
  EVENTS_ERROR_NOTIFICATION,
  EVENTS_EVENT_NOTIFICATION,
  EVENTS_HEARTBEAT_NOTIFICATION,
  EVENTS_SPEC_REF,
  EVENTS_STREAM_METHOD,
  resultTypeCheck,
  RESULT_TYPE_ID,
  EVENTS_TERMINATED_NOTIFICATION,
  EVENTS_NOT_FOUND,
  EVENTS_RESOURCE_EXHAUSTED,
  EVENTS_UNSUPPORTED,
  JSONRPC_METHOD_NOT_FOUND,
  SUBSCRIPTION_ID_META,
  describeValue,
  descriptorName,
  eventsCheck,
  eventsListAll,
  firstSupporting,
  spareSupporting,
  isIso8601,
  isObject,
  isValidCursor,
  minimalArguments,
  guardScenario
} from './helpers';
import {
  MCP_NAME_IDS,
  MCP_PARAM_IDS,
  mcpNameChecks,
  mcpParamChecks
} from './routing-headers';
import {
  openEventStream,
  type StreamNotification,
  type StreamSession
} from './stream';

/**
 * How long to watch an idle stream when the server grants no heartbeat
 * interval. Must outlast the 30s the document recommends as a default.
 */
const WATCH_MS = Number(process.env.EVENTS_PUSH_WATCH_MS ?? 35000);

/**
 * The `heartbeatMs` the harness suggests on `events/stream`. Short, so a server
 * that honors it gets its heartbeat rows graded in seconds; a server may clamp
 * it to its own bounds, and the grant is what the rows grade against.
 */
const SUGGESTED_HEARTBEAT_MS = 1000;

/** With a grant, watch three grants (the client's dead-stream deadline). */
const GRANTED_WATCH_FLOOR_MS = 5000;

/** How long to wait for the subscription confirmation before grading it. */
const ACTIVE_MS = 3000;
// How long to wait for the terminated frame after firing the control. Generous
// against ACTIVE_MS because the control travels on its own connection and the
// fanout is asynchronous.
const TERMINATE_MS = 5000;

/** Slack on the 30s default, for scheduling and network jitter. */
const HEARTBEAT_TOLERANCE_MS = 2000;

/** Slack on a granted interval: half the grant, and at least 250ms. */
const grantTolerance = (grantMs: number) => Math.max(grantMs / 2, 250);

/** A positive integer `heartbeatMs`, or undefined. */
const grantOf = (params: Record<string, unknown> | undefined) => {
  const v = params?.heartbeatMs;
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
};

const STREAM_IDS = [
  'sep-3415-stream-implemented',
  'sep-3415-stream-error-before-open',
  'sep-3415-stream-mode-unsupported',
  'sep-3415-stream-active-confirmation',
  'sep-3415-stream-subscription-id-meta',
  'sep-3415-stream-event-notification',
  'sep-3415-stream-error-is-recoverable',
  'sep-3415-stream-terminated-ends-subscription',
  'sep-3415-stream-gap-resends-active',
  'sep-3415-stream-heartbeat-required',
  'sep-3415-stream-heartbeat-granted',
  'sep-3415-stream-heartbeat-carries-cursor',
  'sep-3415-stream-heartbeat-interval',
  'sep-3415-stream-heartbeat-not-sse-comment',
  'sep-3415-stream-final-result-shape',
  'sep-3415-stream-final-result-timing',
  RESULT_TYPE_ID,
  'sep-3415-stream-cancel-stops-delivery',
  'sep-3415-stream-exempt-from-concurrency-cap',
  'sep-3415-stream-carries-only-event-notifications'
] as const;

/**
 * The error-table row this scenario claims. `-32025` is only reached when a
 * server actually refuses for a quota, and the concurrency probe is the one
 * place the suite asks for more than one of anything, so the row is graded there
 * and reported untestable on a server that never hits a limit.
 */
const ERROR_IDS = ['sep-3415-error-resource-exhausted'] as const;

/**
 * The rows about a catalog that changes under a live stream (SEP-3415 § Event
 * type removal and breaking changes). Reachable only through the
 * `events_conformance_catalog` control, which mints a disposable type per probe
 * so removing or retyping it poisons nothing another row relies on. Severity
 * follows each row: the termination signal is a SHOULD, the two error shapes
 * and the additive MUST NOT are FAILURE.
 */
const CATALOG_ROWS = {
  terminates: {
    id: 'sep-3415-removal-terminates-subscriptions',
    severity: 'WARNING',
    description:
      "The server SHOULD end them with each mode's termination signal: `notifications/events/terminated` on push streams, and a `terminated` envelope to webhook subscriptions."
  },
  notFound: {
    id: 'sep-3415-removal-error-not-found',
    severity: 'FAILURE',
    description:
      '`NotFound` with `data: {"kind": "event"}` when the type was removed.'
  },
  schemaChanged: {
    id: 'sep-3415-removal-error-schema-changed',
    severity: 'FAILURE',
    description:
      '`Unsupported` with `data: {"feature": "payloadSchema" | "inputSchema", "reason": "schema_changed"}` when it was changed in place.'
  },
  additive: {
    id: 'sep-3415-removal-additive-no-terminate',
    severity: 'FAILURE',
    description: 'Purely additive changes MUST NOT terminate subscriptions.'
  }
} as const;
type CatalogRow = (typeof CATALOG_ROWS)[keyof typeof CATALOG_ROWS];
const CATALOG_IDS = Object.values(CATALOG_ROWS).map((r) => r.id);

/** How long an additive change gets to (wrongly) end a stream. */
const ADDITIVE_WATCH_MS = 2000;

/** The `error` of a `notifications/events/terminated`, if it carries one. */
function terminatedError(
  n: StreamNotification | undefined
): { code?: unknown; data?: Record<string, unknown> } | undefined {
  const err = n?.params?.error;
  if (!isObject(err)) return undefined;
  return {
    code: err.code,
    data: isObject(err.data) ? (err.data as Record<string, unknown>) : undefined
  };
}

function catalogUntestable(row: CatalogRow, reason: string): ConformanceCheck {
  return untestableCheck(
    row.id,
    row.id,
    row.description,
    reason,
    [EVENTS_SPEC_REF],
    row.severity
  );
}

/**
 * Graded by poll too, where a replay-capable target makes it not applicable.
 * Push can reach a type without replay whenever one offers push, so it grades
 * the gap signal there: `truncated` SHOULD stay false with no position to have
 * advanced past.
 */
const NO_REPLAY_ID = 'sep-3415-truncated-false-when-no-replay';
const NO_REPLAY_DESCRIPTION =
  'For event types that do not support replay (`cursor` is always `null`), `truncated` SHOULD be `false`.';

/** How long to watch a no-replay stream after asking for a gap. */
const NO_REPLAY_WATCH_MS = 1500;

function untestableAll(
  ids: readonly string[],
  reason: string,
  severity: 'FAILURE' | 'WARNING' = 'FAILURE'
): ConformanceCheck[] {
  return ids.map((id) =>
    untestableCheck(id, id, id, reason, [EVENTS_SPEC_REF], severity)
  );
}

const PUSH_ROW_IDS = [
  ...STREAM_IDS,
  ...ERROR_IDS,
  ...MCP_NAME_IDS,
  ...MCP_PARAM_IDS,
  NO_REPLAY_ID
] as const;

function skipAll(reason: string): ConformanceCheck[] {
  return PUSH_ROW_IDS.map((id) =>
    eventsCheck(id, id, 'SKIPPED', { errorMessage: reason })
  );
}

/**
 * The push rows a server cannot exercise because none of its event types
 * offers push, as SKIPPED. `delivery` is "any non-empty subset" of the three
 * modes and "No mode is mandatory", so such a server is conformant and the
 * rows do not apply to it: the optional-capability case SKIPPED is reserved
 * for, not a missing prerequisite (#248). `stream-mode-unsupported` is left
 * out, since a type that declines push is exactly what it probes.
 */
function skipNoPush(reason: string): ConformanceCheck[] {
  return [...PUSH_ROW_IDS]
    .filter((id) => id !== 'sep-3415-stream-mode-unsupported')
    .map((id) => eventsCheck(id, id, 'SKIPPED', { errorMessage: reason }));
}

export class EventsPushScenario implements ClientScenario {
  name = 'events-push';
  readonly source = { extensionId: EVENTS_EXTENSION_ID } as const;
  description = `MCP Events: push delivery over a long-lived \`events/stream\` request.

**Methods**: \`events/stream\`, plus \`events/list\` to discover an event type advertising \`push\` delivery

**Requirements covered** (each check carries a verbatim spec excerpt in src/seps/sep-3415.yaml):

- \`sep-3415-stream-implemented\` / \`sep-3415-stream-error-before-open\` — a valid subscription opens a stream; an invalid one answers a JSON-RPC error and opens nothing
- \`sep-3415-stream-active-confirmation\` / \`sep-3415-stream-subscription-id-meta\` — the \`notifications/events/active\` confirmation, and the parent request id echoed on every notification
- \`sep-3415-stream-event-notification\` / \`sep-3415-stream-carries-only-event-notifications\` — events arrive as \`notifications/events/event\`, and nothing else rides the stream
- \`sep-3415-stream-heartbeat-*\` — the keepalive is required, its interval is granted on every \`active\`, it carries a cursor, it arrives whenever the granted interval passes in silence, and it is a \`data:\` frame rather than an SSE comment
- \`sep-3415-stream-exempt-from-concurrency-cap\` — concurrent streams stay open together
- \`sep-3415-stream-cancel-stops-delivery\` / \`sep-3415-stream-final-result-*\` — cancellation and the empty final result
- \`sep-3415-mcp-name-missing-rejected\` / \`sep-3415-mcp-name-mismatch-rejected\` — an \`events/stream\` whose \`Mcp-Name\` header is missing or names another event is rejected with HTTP 400 and \`-32020\` (2026-07-28 only)
- \`sep-3415-mcp-method-mismatch-rejected\` — an \`events/stream\` whose \`Mcp-Method\` header names another method is rejected with HTTP 400 and \`-32020\` (2026-07-28 only)
- \`sep-3415-mcp-param-missing-rejected\` / \`sep-3415-mcp-param-mismatch-rejected\` — an \`events/stream\` on a type that annotates an argument with \`x-mcp-header\`, whose \`Mcp-Param-*\` header is missing or disagrees with the body, is rejected with HTTP 400 and \`-32020\`; the matching header is sent too, as a control (2026-07-28 only)

**This scenario needs \`--timeout 60000\`** against a server that grants no \`heartbeatMs\`. It then watches an idle stream for ${WATCH_MS / 1000}s, because such a server may heartbeat at the 30s default and still be conformant. With a grant it watches three grants, at least 5s. Override the no-grant window with \`EVENTS_PUSH_WATCH_MS\`.

**Untestable rather than green**: an upstream failure, a retention gap, a termination and a server-initiated close cannot be provoked from the client side, so those rows name the missing prerequisite instead of passing against a server that simply never did it.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    return guardScenario(
      [
        ...STREAM_IDS,
        ...ERROR_IDS,
        ...MCP_NAME_IDS,
        ...MCP_PARAM_IDS,
        NO_REPLAY_ID,
        ...CATALOG_IDS
      ],
      () => this.runUnguarded(ctx)
    );
  }

  private async runUnguarded(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks = await this.runStreams(ctx);
    if (
      checks.length > 0 &&
      checks
        .filter((c) => c.id !== 'sep-3415-stream-mode-unsupported')
        .every((c) => c.status === 'SKIPPED')
    ) {
      for (const id of CATALOG_IDS) {
        checks.push(
          eventsCheck(id, id, 'SKIPPED', {
            errorMessage: checks[0].errorMessage
          })
        );
      }
    } else {
      checks.push(...(await this.catalogChecks(ctx)));
    }
    // Every path reports the no-replay row, so runs stay comparable: the early
    // returns above the stream never reach the probe that grades it.
    if (!checks.some((c) => c.id === NO_REPLAY_ID)) {
      checks.push(
        untestableCheck(
          NO_REPLAY_ID,
          NO_REPLAY_ID,
          NO_REPLAY_DESCRIPTION,
          'No stream was opened, so no event type without replay was probed.',
          [EVENTS_SPEC_REF],
          'WARNING'
        )
      );
    }
    return checks;
  }

  private async runStreams(ctx: RunContext): Promise<ConformanceCheck[]> {
    const conn = await ctx.connect();
    let declared = false;
    try {
      const capabilities = await conn.discover();
      const caps = isObject(capabilities.capabilities)
        ? capabilities.capabilities
        : {};
      declared = extensionsOf(caps)[EVENTS_EXTENSION_ID] !== undefined;

      const listed = await eventsListAll(conn);
      if ('error' in listed) {
        if (!declared && listed.error.code === JSONRPC_METHOD_NOT_FOUND) {
          return skipAll(
            'Server does not declare the `events` capability and does not implement `events/list`; the extension is optional.'
          );
        }
        return untestableAll(
          [...STREAM_IDS, ...ERROR_IDS, ...MCP_NAME_IDS, ...MCP_PARAM_IDS],
          `\`events/list\` failed (${listed.error.code} ${listed.error.message}), so no push-capable event type could be discovered. See the events-discovery scenario.`
        );
      }

      const target = firstSupporting(listed.descriptors, 'push');
      const name = target ? descriptorName(target) : undefined;
      if (!target && listed.descriptors.length > 0) {
        // A server whose types decline push is exactly where the
        // unsupported-mode row has something to grade. The push rows
        // themselves do not apply to it, so they are skipped rather than
        // failed. runUnguarded skips the catalog rows on the same
        // condition: every other row is SKIPPED.
        return dedupe([
          await this.unsupportedModeCheck(ctx, listed.descriptors),
          ...skipNoPush(
            'No event type advertises `push` delivery, so `events/stream` does not apply to this server. Push is optional per event type (`delivery` is any non-empty subset of the modes, and no mode is mandatory).'
          )
        ]);
      }
      if (!target || !name) {
        // An empty catalog, or a push type without a name.
        return dedupe([
          await this.unsupportedModeCheck(ctx, listed.descriptors),
          ...untestableAll(
            [...STREAM_IDS, ...ERROR_IDS, ...MCP_NAME_IDS, ...MCP_PARAM_IDS],
            listed.descriptors.length === 0
              ? '`events/list` returned an empty catalog, so no push-capable event type could be exercised.'
              : 'No event type advertises `push` delivery, so `events/stream` could not be exercised. Push is optional per event type.'
          )
        ]);
      }

      // Probe for the diagnostic controls here, on the connection that is
      // already open. A server without them must pay nothing for the question:
      // doing this later, around the stream, cost two round trips inside the
      // observation window and was enough to miss a termination arriving at
      // 250ms.
      const controls = {
        error: await hasControl(conn, EVENTS_CONTROL_YIELD_ERROR),
        gap: await hasControl(conn, EVENTS_CONTROL_YIELD_GAP),
        terminate: await hasControl(conn, EVENTS_CONTROL_TERMINATE)
      };

      const args = minimalArguments(target);
      if (args === undefined) {
        return untestableAll(
          [...STREAM_IDS, ...ERROR_IDS, ...MCP_NAME_IDS, ...MCP_PARAM_IDS],
          `Event type \`${name}\` declares required \`inputSchema\` properties the harness cannot satisfy from the schema, so no stream could be opened.`
        );
      }

      const quota = await this.readQuota(conn);
      const checks = await this.streamChecks(
        ctx,
        name,
        args,
        controls,
        listed.descriptors,
        quota
      );
      // After the stream checks, so a server that accepts a bad header and
      // opens a stream cannot push the concurrency probe over its cap.
      checks.push(
        ...(await mcpNameChecks(ctx, [
          {
            method: EVENTS_STREAM_METHOD,
            params: { name, arguments: args, cursor: null }
          }
        ]))
      );
      checks.push(
        ...(await mcpParamChecks(ctx, listed.descriptors, 'push', (n, a) => [
          {
            method: EVENTS_STREAM_METHOD,
            params: { name: n, arguments: a, cursor: null }
          }
        ]))
      );
      return checks;
    } finally {
      await conn.close();
    }
  }

  private async streamChecks(
    ctx: RunContext,
    name: string,
    args: Record<string, unknown>,
    controls: { error: boolean; gap: boolean; terminate: boolean },
    descriptors: EventDescriptor[],
    quota?: QuotaReport
  ): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];
    const session = await openEventStream(
      ctx.serverUrl,
      ctx.specVersion,
      {
        name,
        arguments: args,
        cursor: null,
        heartbeatMs: SUGGESTED_HEARTBEAT_MS
      },
      { openTimeoutMs: ACTIVE_MS }
    );

    try {
      // --- The stream opened at all ---------------------------------------
      if (!session.contentType?.includes('text/event-stream')) {
        const err = session.error;
        checks.push(
          eventsCheck(
            'sep-3415-stream-implemented',
            'Push delivery uses a long-lived `events/stream` request — one per subscription, a standard JSON-RPC request with an `id`.',
            'FAILURE',
            {
              errorMessage: err
                ? `Event type \`${name}\` advertises \`push\` delivery but \`${EVENTS_STREAM_METHOD}\` answered ${err.code} ${err.message} instead of opening a stream.`
                : `\`${EVENTS_STREAM_METHOD}\` answered HTTP ${session.status} with content-type ${describeValue(session.contentType)}, expected an SSE stream.`,
              details: { status: session.status, error: err }
            }
          )
        );
        checks.push(
          // Independent of the target stream, so graded before the rest are
          // stamped untestable; dedupe keeps the first per id.
          await this.unsupportedModeCheck(ctx, descriptors),
          ...untestableAll(
            [...STREAM_IDS, ...ERROR_IDS].filter(
              (id) => id !== 'sep-3415-stream-implemented'
            ),
            `No stream was opened for \`${name}\`, so nothing on it could be observed.`
          )
        );
        checks.push(...(await this.errorBeforeOpenChecks(ctx, args)));
        return dedupe(checks);
      }

      checks.push(
        eventsCheck(
          'sep-3415-stream-implemented',
          'Push delivery uses a long-lived `events/stream` request — one per subscription, a standard JSON-RPC request with an `id`.',
          'SUCCESS',
          { details: { name, status: session.status } }
        )
      );

      // --- Confirmation ----------------------------------------------------
      const active = await session.waitFor(
        (n) => n.method === EVENTS_ACTIVE_NOTIFICATION,
        ACTIVE_MS
      );
      checks.push(this.activeCheck(active, session));

      // --- Provoke the conditions a healthy server never produces ----------
      // An upstream failure and a retention gap are both things the protocol
      // gives a client no way to ask for, so against a server with no
      // diagnostic controls these rows watch, see nothing, and report
      // untestable. A fixture that registers the controls gets them graded.
      // Fired inside the observation window so the frames land in this
      // session's notification list alongside everything else.
      //
      // Neither control ends the subscription, which is what makes them safe
      // to fire here: the stream stays open and the rows below still see the
      // heartbeats and deliveries they grade.
      //
      // Fired over their own connection rather than the streaming one, which is
      // also the more faithful simulation: an upstream failure does not arrive
      // as a request from the subscriber watching for it. The signals fan out
      // to every live subscriber of the event type, so they reach this session
      // regardless. A server with no controls opens no connection here.
      if (controls.error || controls.gap) {
        const control = await ctx.connect();
        try {
          if (controls.error) {
            await fireControl(control, EVENTS_CONTROL_YIELD_ERROR, name);
          }
          if (controls.gap) {
            await fireControl(control, EVENTS_CONTROL_YIELD_GAP, name);
          }
        } finally {
          await control.close();
        }
      }

      // --- Watch the stream ------------------------------------------------
      // One window serves every timing row: heartbeats, delivered events, and
      // whatever else the server chooses to put on the stream. A granted
      // interval bounds it at three grants, the client's dead-stream deadline;
      // with no grant it falls back to outlasting the 30s default.
      const grant = grantOf(active?.params);
      const watchMs = grant
        ? Math.min(WATCH_MS, Math.max(3 * grant, GRANTED_WATCH_FLOOR_MS))
        : WATCH_MS;
      await session.settle(watchMs);

      checks.push(...this.notificationChecks(session, name, controls));
      checks.push(...this.heartbeatChecks(session, active, watchMs));

      // --- Cancellation ------------------------------------------------------
      const beforeCancel = session.notifications.length;
      await session.cancel();
      await sleep(500);
      checks.push(
        session.notifications.length === beforeCancel
          ? eventsCheck(
              'sep-3415-stream-cancel-stops-delivery',
              'On cancellation the server MUST stop delivering events and release any associated resources.',
              'SUCCESS',
              {
                details: {
                  note: 'Aborting the request stream is the Streamable HTTP cancel; no further frames were read.',
                  notifications: beforeCancel
                }
              }
            )
          : eventsCheck(
              'sep-3415-stream-cancel-stops-delivery',
              'On cancellation the server MUST stop delivering events and release any associated resources.',
              'FAILURE',
              {
                errorMessage: `${session.notifications.length - beforeCancel} further notification(s) arrived after the request stream was aborted.`
              }
            )
      );

      // Opportunistic, and pushed first so dedupe keeps it: a server that
      // closed this stream itself has already answered the final-result rows,
      // and does not need the control path to provoke a second close.
      checks.push(...this.finalResultChecks(session, false));

      checks.push(
        ...(await this.terminateChecks(
          ctx,
          descriptors,
          name,
          controls.terminate
        ))
      );
      // Ahead of the concurrency probe, whose own -32025 grading is the
      // fallback for a server without the control; dedupe keeps the first.
      if (quota) checks.push(await this.quotaCheck(ctx, quota, descriptors));
      checks.push(...(await this.concurrencyChecks(ctx, name, args)));
      checks.push(await this.noReplayGapCheck(ctx, descriptors, controls.gap));
      checks.push(...(await this.errorBeforeOpenChecks(ctx, args)));
      checks.push(await this.unsupportedModeCheck(ctx, descriptors));
      return dedupe(checks);
    } finally {
      await session.cancel();
    }
  }

  /**
   * `truncated-false-when-no-replay` on push: ask for a gap on a type whose
   * stream confirms with `cursor: null`, and check no `active` frame arrives
   * with `truncated: true`.
   *
   * Replay support is read off the stream's own `active`, the push analogue
   * of poll reading `cursor: null` off its result, since `events/list` has no
   * field that declares it. Each push type is opened in turn until one
   * confirms with a null cursor; a catalog where every type replays makes the
   * rule not applicable, as it is on poll.
   */
  private async noReplayGapCheck(
    ctx: RunContext,
    descriptors: EventDescriptor[],
    hasGap: boolean
  ): Promise<ConformanceCheck> {
    const untestable = (reason: string) =>
      untestableCheck(
        NO_REPLAY_ID,
        NO_REPLAY_ID,
        NO_REPLAY_DESCRIPTION,
        reason,
        [EVENTS_SPEC_REF],
        'WARNING'
      );
    if (!hasGap) {
      return untestable(
        `A gap cannot be provoked from the client side. Needs a fixture exposing the \`${EVENTS_CONTROL_YIELD_GAP}\` control for an event type without replay.`
      );
    }

    let chosen: { name: string; session: StreamSession } | undefined;
    for (const d of descriptors) {
      const name = descriptorName(d);
      const args = minimalArguments(d);
      if (!name || args === undefined || !deliveryModes(d).includes('push'))
        continue;
      const session = await openEventStream(
        ctx.serverUrl,
        ctx.specVersion,
        { name, arguments: args, cursor: null },
        { openTimeoutMs: ACTIVE_MS }
      );
      const active = await session.waitFor(
        (n) => n.method === EVENTS_ACTIVE_NOTIFICATION,
        ACTIVE_MS
      );
      if (active && active.params.cursor === null) {
        chosen = { name, session };
        break;
      }
      await session.cancel();
    }
    if (!chosen) {
      return eventsCheck(NO_REPLAY_ID, NO_REPLAY_DESCRIPTION, 'SKIPPED', {
        errorMessage:
          'Every push-capable event type confirmed its stream with a non-null cursor, so each supports replay and this rule does not apply.'
      });
    }

    const { name, session } = chosen;
    try {
      const control = await ctx.connect();
      let fired: boolean;
      try {
        fired = await fireControl(control, EVENTS_CONTROL_YIELD_GAP, name);
      } finally {
        await control.close();
      }
      if (!fired) {
        return untestable(
          `\`${name}\` confirms with \`cursor: null\`, but \`${EVENTS_CONTROL_YIELD_GAP}\` declined to signal a gap on it.`
        );
      }
      await session.settle(NO_REPLAY_WATCH_MS);
      const truncated = session.notifications.find(
        (n) =>
          n.method === EVENTS_ACTIVE_NOTIFICATION && n.params.truncated === true
      );
      return truncated
        ? eventsCheck(NO_REPLAY_ID, NO_REPLAY_DESCRIPTION, 'WARNING', {
            errorMessage: `Event type \`${name}\` confirms its stream with \`cursor: null\` (no replay), and after a gap it sent \`${EVENTS_ACTIVE_NOTIFICATION}\` with \`truncated: true\`; there is no position to have advanced past.`,
            details: { name, frame: truncated.params }
          })
        : eventsCheck(NO_REPLAY_ID, NO_REPLAY_DESCRIPTION, 'SUCCESS', {
            details: { name, watchedMs: NO_REPLAY_WATCH_MS }
          });
    } finally {
      await session.cancel();
    }
  }

  /** `notifications/events/active {cursor, truncated, _meta.subscriptionId}`. */
  private activeCheck(
    active: { params: Record<string, unknown> } | undefined,
    session: StreamSession
  ): ConformanceCheck {
    const description =
      'The server confirms the subscription with `notifications/events/active {cursor, truncated, _meta.subscriptionId}`.';
    if (!active) {
      return eventsCheck(
        'sep-3415-stream-active-confirmation',
        description,
        'FAILURE',
        {
          errorMessage: `No \`${EVENTS_ACTIVE_NOTIFICATION}\` arrived within ${ACTIVE_MS}ms of the stream opening.`,
          details: {
            notifications: session.notifications.map((n) => n.method)
          }
        }
      );
    }
    const problems: string[] = [];
    if (!isValidCursor(active.params.cursor)) {
      problems.push(
        `\`cursor\` is ${describeValue(active.params.cursor)}, expected a string or null`
      );
    }
    if (
      active.params.truncated !== undefined &&
      typeof active.params.truncated !== 'boolean'
    ) {
      problems.push(
        `\`truncated\` is ${describeValue(active.params.truncated)}, expected a boolean`
      );
    }
    return problems.length === 0
      ? eventsCheck(
          'sep-3415-stream-active-confirmation',
          description,
          'SUCCESS',
          { details: { params: active.params } }
        )
      : eventsCheck(
          'sep-3415-stream-active-confirmation',
          description,
          'FAILURE',
          {
            errorMessage: problems.join('; '),
            details: { params: active.params }
          }
        );
  }

  /** What rode the stream, and whether every frame was routable. */
  private notificationChecks(
    session: StreamSession,
    name: string,
    controls: { error: boolean; gap: boolean; terminate: boolean }
  ): ConformanceCheck[] {
    const out: ConformanceCheck[] = [];
    const notifications = session.notifications;

    // Every notifications/events/* message carries the parent request id.
    const missingMeta = notifications.filter((n) => {
      const meta = isObject(n.params._meta) ? n.params._meta : {};
      return meta[SUBSCRIPTION_ID_META] !== session.requestId;
    });
    out.push(
      missingMeta.length === 0 && notifications.length > 0
        ? eventsCheck(
            'sep-3415-stream-subscription-id-meta',
            'Every `notifications/events/*` message carries the JSON-RPC `id` of the parent `events/stream` request in `params._meta["io.modelcontextprotocol/subscriptionId"]`.',
            'SUCCESS',
            { details: { checked: notifications.length } }
          )
        : notifications.length === 0
          ? untestableCheck(
              'sep-3415-stream-subscription-id-meta',
              'sep-3415-stream-subscription-id-meta',
              'Every `notifications/events/*` message carries the parent request id in `_meta`.',
              'The stream delivered no notifications, so no message could be checked for the correlation id.',
              [EVENTS_SPEC_REF]
            )
          : eventsCheck(
              'sep-3415-stream-subscription-id-meta',
              'Every `notifications/events/*` message carries the JSON-RPC `id` of the parent `events/stream` request in `params._meta["io.modelcontextprotocol/subscriptionId"]`.',
              'FAILURE',
              {
                errorMessage: `${missingMeta.length} of ${notifications.length} notification(s) did not carry \`${SUBSCRIPTION_ID_META}\` = ${session.requestId}.`,
                details: {
                  offending: missingMeta
                    .slice(0, 3)
                    .map((n) => ({ method: n.method, meta: n.params._meta }))
                }
              }
            )
    );

    // The stream carries only notifications/events/*.
    const foreign = notifications.filter(
      (n) => !n.method.startsWith('notifications/events/')
    );
    out.push(
      foreign.length === 0
        ? eventsCheck(
            'sep-3415-stream-carries-only-event-notifications',
            'The `events/stream` response carries only `notifications/events/*` messages; it is not a general server-to-client channel.',
            'SUCCESS',
            { details: { checked: notifications.length } }
          )
        : eventsCheck(
            'sep-3415-stream-carries-only-event-notifications',
            'The `events/stream` response carries only `notifications/events/*` messages; it is not a general server-to-client channel.',
            'FAILURE',
            {
              errorMessage: `Non-event messages rode the stream: ${[...new Set(foreign.map((n) => n.method))].join(', ')}.`
            }
          )
    );

    // Delivered events.
    const events = notifications.filter(
      (n) => n.method === EVENTS_EVENT_NOTIFICATION
    );
    if (events.length === 0) {
      out.push(
        untestableCheck(
          'sep-3415-stream-event-notification',
          'sep-3415-stream-event-notification',
          'Events are delivered as `notifications/events/event` whose params are an `EventOccurrence`.',
          `No event was delivered for \`${name}\` in ${WATCH_MS}ms. The fixture needs an event type that emits while the stream is open.`,
          [EVENTS_SPEC_REF]
        )
      );
    } else {
      const bad = events.filter((n) => {
        const p = n.params;
        return (
          typeof p.eventId !== 'string' ||
          typeof p.name !== 'string' ||
          !isIso8601(p.timestamp) ||
          !isObject(p.data)
        );
      });
      out.push(
        bad.length === 0
          ? eventsCheck(
              'sep-3415-stream-event-notification',
              'Events are delivered as `notifications/events/event` whose params are an `EventOccurrence`.',
              'SUCCESS',
              { details: { delivered: events.length } }
            )
          : eventsCheck(
              'sep-3415-stream-event-notification',
              'Events are delivered as `notifications/events/event` whose params are an `EventOccurrence`.',
              'FAILURE',
              {
                errorMessage: `${bad.length} of ${events.length} event notification(s) were not a valid EventOccurrence (eventId, name, timestamp and data are required).`,
                details: { first: bad[0]?.params }
              }
            )
      );
    }

    // Rows that need the server to do something the harness cannot ask for.
    const errorNotes = notifications.filter(
      (n) => n.method === EVENTS_ERROR_NOTIFICATION
    );
    out.push(
      errorNotes.length === 0
        ? untestableCheck(
            'sep-3415-stream-error-is-recoverable',
            'sep-3415-stream-error-is-recoverable',
            '`notifications/events/error` reports a recoverable failure; the subscription remains active.',
            controls.error
              ? `The \`${EVENTS_CONTROL_YIELD_ERROR}\` control was called for \`${name}\` but no \`${EVENTS_ERROR_NOTIFICATION}\` arrived, so the recovery path could not be observed.`
              : `No upstream failure occurred during the run, and the harness cannot provoke one over the protocol. Needs a fixture exposing the \`${EVENTS_CONTROL_YIELD_ERROR}\` control.`,
            [EVENTS_SPEC_REF]
          )
        : eventsCheck(
            'sep-3415-stream-error-is-recoverable',
            '`notifications/events/error` reports a recoverable failure; the subscription remains active and the server retries and resumes.',
            session.open ? 'SUCCESS' : 'FAILURE',
            {
              errorMessage: session.open
                ? undefined
                : 'The stream closed after `notifications/events/error`, but only `notifications/events/terminated` ends a subscription.',
              details: { errors: errorNotes.length }
            }
          )
    );

    // A server that terminates on its own during the main window is graded
    // here and the control path below never runs for these ids, since dedupe
    // is first-wins. Nothing is emitted when it does not: terminateChecks owns
    // the untestable branch, because it is the one that knows whether a
    // control existed and whether a spare event type was available.
    const terminated = notifications.filter(
      (n) => n.method === EVENTS_TERMINATED_NOTIFICATION
    );
    if (terminated.length > 0) {
      out.push(
        eventsCheck(
          'sep-3415-stream-terminated-ends-subscription',
          'Only `notifications/events/terminated` ends the subscription.',
          'SUCCESS',
          { details: { terminated: terminated.length } }
        )
      );
    }

    const actives = notifications.filter(
      (n) => n.method === EVENTS_ACTIVE_NOTIFICATION
    );
    const gapActive = actives.slice(1).find((n) => n.params.truncated === true);
    out.push(
      gapActive
        ? eventsCheck(
            'sep-3415-stream-gap-resends-active',
            'A gap is not an error — the server sends a fresh `notifications/events/active {cursor:<fresh>, truncated:true}` and continues delivering.',
            'SUCCESS',
            { details: { params: gapActive.params } }
          )
        : untestableCheck(
            'sep-3415-stream-gap-resends-active',
            'sep-3415-stream-gap-resends-active',
            'A gap is signalled by a fresh `notifications/events/active` with `truncated: true`, not an error.',
            controls.gap
              ? `The \`${EVENTS_CONTROL_YIELD_GAP}\` control was called for \`${name}\` but no second \`active\` carrying \`truncated: true\` arrived.`
              : `No retention gap occurred during the run, and the harness cannot force one from the client side. Needs a fixture exposing the \`${EVENTS_CONTROL_YIELD_GAP}\` control.`,
            [EVENTS_SPEC_REF],
            'WARNING'
          )
    );

    return out;
  }

  /** The heartbeat rows, all graded off the same watch window. */
  private heartbeatChecks(
    session: StreamSession,
    active: StreamNotification | undefined,
    watchMs: number
  ): ConformanceCheck[] {
    const out: ConformanceCheck[] = [];
    const beats = session.notifications.filter(
      (n) => n.method === EVENTS_HEARTBEAT_NOTIFICATION
    );
    const grant = grantOf(active?.params);

    // A window shorter than the cadence the server may use cannot tell a
    // silent server from a slow one, so it reports the missing prerequisite
    // rather than failing a server that may be conformant.
    const windowCoversCadence = grant ? watchMs > grant : watchMs > 30000;
    // A heartbeat is owed only after a full granted interval with nothing
    // else on the stream, so a server whose events kept arriving faster than
    // its grant never owed one. The quietest stretch runs to the end of the
    // watch. Without a grant the window barely clears the 30s default, too
    // close to measure, so that case keeps the window rule above.
    const from = active?.atMs ?? 0;
    const marks = [
      from,
      ...session.notifications.filter((n) => n.atMs > from).map((n) => n.atMs),
      session.elapsedMs()
    ];
    const quietestMs = Math.max(...marks.slice(1).map((m, i) => m - marks[i]));
    const neverOwed = grant !== undefined && quietestMs <= grant;
    out.push(
      beats.length > 0
        ? eventsCheck(
            'sep-3415-stream-heartbeat-required',
            'The server MUST send periodic keepalive messages on the push stream so the client can distinguish "nothing to send" from "connection is dead."',
            'SUCCESS',
            { details: { beats: beats.length, windowMs: watchMs } }
          )
        : windowCoversCadence && neverOwed
          ? untestableCheck(
              'sep-3415-stream-heartbeat-required',
              'sep-3415-stream-heartbeat-required',
              'The server MUST send periodic keepalive messages on the push stream.',
              `No heartbeat arrived, but the stream was never quiet for the granted \`heartbeatMs\` of ${grant} (its longest silence was ${quietestMs}ms), so none was owed. Point the scenario at an event type that stays quiet.`,
              [EVENTS_SPEC_REF]
            )
          : windowCoversCadence
            ? eventsCheck(
                'sep-3415-stream-heartbeat-required',
                'The server MUST send periodic keepalive messages on the push stream so the client can distinguish "nothing to send" from "connection is dead."',
                'FAILURE',
                {
                  errorMessage: grant
                    ? `No \`${EVENTS_HEARTBEAT_NOTIFICATION}\` arrived in ${watchMs}ms, against a granted \`heartbeatMs\` of ${grant}.`
                    : `No \`${EVENTS_HEARTBEAT_NOTIFICATION}\` arrived in ${watchMs}ms, which outlasts the 30s default the document recommends.`,
                  details: {
                    windowMs: watchMs,
                    grantMs: grant,
                    sawSseComments: session.sseComments.length
                  }
                }
              )
            : untestableCheck(
                'sep-3415-stream-heartbeat-required',
                'sep-3415-stream-heartbeat-required',
                'The server MUST send periodic keepalive messages on the push stream.',
                `No heartbeat arrived, but the server granted no \`heartbeatMs\`, the watch window was ${watchMs}ms, and the document recommends a 30s default, so a conformant server could look identical. Re-run with EVENTS_PUSH_WATCH_MS above 30000.`,
                [EVENTS_SPEC_REF]
              )
    );

    // Every `active` carries the grant: the confirmation, and a fresh one
    // after truncation.
    const actives = session.notifications.filter(
      (n) => n.method === EVENTS_ACTIVE_NOTIFICATION
    );
    const grantDescription =
      'The server grants one in `heartbeatMs` on every `notifications/events/active`, and the grant is authoritative.';
    const ungranted = actives.filter((n) => grantOf(n.params) === undefined);
    out.push(
      actives.length === 0
        ? untestableCheck(
            'sep-3415-stream-heartbeat-granted',
            'sep-3415-stream-heartbeat-granted',
            grantDescription,
            `No \`${EVENTS_ACTIVE_NOTIFICATION}\` arrived, so no grant could be read.`,
            [EVENTS_SPEC_REF]
          )
        : ungranted.length === 0
          ? eventsCheck(
              'sep-3415-stream-heartbeat-granted',
              grantDescription,
              'SUCCESS',
              {
                details: {
                  suggestedMs: SUGGESTED_HEARTBEAT_MS,
                  grantsMs: actives.map((n) => n.params.heartbeatMs)
                }
              }
            )
          : eventsCheck(
              'sep-3415-stream-heartbeat-granted',
              grantDescription,
              'FAILURE',
              {
                errorMessage: `${ungranted.length} of ${actives.length} \`${EVENTS_ACTIVE_NOTIFICATION}\` frame(s) carried no positive integer \`heartbeatMs\` (first: ${describeValue(ungranted[0]?.params.heartbeatMs)}), after the harness suggested ${SUGGESTED_HEARTBEAT_MS}.`,
                details: { frames: ungranted.map((n) => n.params) }
              }
            )
    );

    if (beats.length === 0) {
      out.push(
        ...untestableAll(
          [
            'sep-3415-stream-heartbeat-carries-cursor',
            'sep-3415-stream-heartbeat-interval'
          ],
          `No heartbeat arrived in ${watchMs}ms, so its contents and cadence could not be observed.`
        )
      );
    } else {
      const badCursor = beats.filter((n) => !isValidCursor(n.params.cursor));
      out.push(
        badCursor.length === 0
          ? eventsCheck(
              'sep-3415-stream-heartbeat-carries-cursor',
              'The heartbeat carries `cursor`, the position the server has checked up to; it is `null` for event types that do not support replay.',
              'SUCCESS',
              { details: { beats: beats.length } }
            )
          : eventsCheck(
              'sep-3415-stream-heartbeat-carries-cursor',
              'The heartbeat carries `cursor`, the position the server has checked up to; it is `null` for event types that do not support replay.',
              'FAILURE',
              {
                errorMessage: `${badCursor.length} heartbeat(s) carried a \`cursor\` that was neither a string nor null (first: ${describeValue(badCursor[0]?.params.cursor)}).`
              }
            )
      );

      // The silence a client would see: from the confirmation to the first
      // message, then between messages. Any message resets the clock, events
      // included, so the server only owes a heartbeat after a quiet grant.
      const from = active?.atMs ?? 0;
      const marks = [
        from,
        ...session.notifications.filter((n) => n.atMs > from).map((n) => n.atMs)
      ];
      const gaps = marks.slice(1).map((m, i) => m - marks[i]);
      const worst = Math.max(...gaps);
      const intervalDescription =
        'The server sends a heartbeat whenever `heartbeatMs` passes without any other message on the stream.';
      // Without a grant there is no interval to hold the server to, so the
      // 30s default stands in. A server timing its heartbeat at exactly 30s
      // lands a few ms over once scheduling and the network have had their
      // say; kitchen-sink measured 30005ms.
      const limit = grant
        ? grant + grantTolerance(grant)
        : 30000 + HEARTBEAT_TOLERANCE_MS;
      out.push(
        worst <= limit
          ? eventsCheck(
              'sep-3415-stream-heartbeat-interval',
              intervalDescription,
              'SUCCESS',
              {
                details: {
                  worstSilenceMs: worst,
                  grantMs: grant,
                  beats: beats.length
                }
              }
            )
          : eventsCheck(
              'sep-3415-stream-heartbeat-interval',
              intervalDescription,
              'WARNING',
              {
                errorMessage: grant
                  ? `Longest silence was ${worst}ms, over the granted \`heartbeatMs\` of ${grant} (with ${grantTolerance(grant)}ms of tolerance).`
                  : `Longest silence was ${worst}ms. The server granted no \`heartbeatMs\`, and that is over the 30s default the document recommends (with ${HEARTBEAT_TOLERANCE_MS}ms of tolerance).`,
                details: { silencesMs: gaps, grantMs: grant }
              }
            )
      );
    }

    out.push(
      session.sseComments.length === 0
        ? eventsCheck(
            'sep-3415-stream-heartbeat-not-sse-comment',
            'On Streamable HTTP the heartbeat is an SSE `data:` frame; the SSE comment form (`: keepalive`) is not used since it cannot carry cursor state.',
            'SUCCESS',
            { details: { comments: 0 } }
          )
        : eventsCheck(
            'sep-3415-stream-heartbeat-not-sse-comment',
            'On Streamable HTTP the heartbeat is an SSE `data:` frame; the SSE comment form (`: keepalive`) is not used since it cannot carry cursor state.',
            beats.length === 0 ? 'FAILURE' : 'WARNING',
            {
              errorMessage: `The stream carried ${session.sseComments.length} SSE comment line(s) (e.g. ${JSON.stringify(session.sseComments[0])}), which cannot carry cursor state.`
            }
          )
    );

    return out;
  }

  /** The `StreamEventsResult`, which only a server-initiated close produces. */
  /**
   * Grade the three rows that need the *server* to end the stream:
   * `stream-terminated-ends-subscription` and both `stream-final-result-*`.
   *
   * These cannot be graded on the main session. The harness cancels that one
   * to test `stream-cancel-stops-delivery`, and on Streamable HTTP a
   * client-side abort is terminal, so no final frame is ever sent. A
   * server-ended stream is a different stream.
   *
   * Termination is one-shot for the event type and the events scenarios share
   * a fixture process, so this deliberately refuses to terminate the type the
   * rest of the run depends on. A fixture with only one push-capable type gets
   * untestable rather than a poisoned suite.
   */
  private async terminateChecks(
    ctx: RunContext,
    descriptors: EventDescriptor[],
    usedName: string,
    hasTerminate: boolean
  ): Promise<ConformanceCheck[]> {
    // Severity follows each row's own wording, not the reason they share.
    // Terminating is a MUST. The final-result shape is a shape the SEP states
    // without a keyword, and the timing sentence has none either, so when
    // neither can be observed they report untestable at WARNING; flattening
    // all three to FAILURE overstates two of them. A shape that is observed
    // and wrong still fails, per the header's shape-row rule.
    const untestableHere = (reason: string): ConformanceCheck[] => [
      ...untestableAll(
        ['sep-3415-stream-terminated-ends-subscription'],
        reason
      ),
      ...untestableAll(
        [
          'sep-3415-stream-final-result-shape',
          'sep-3415-stream-final-result-timing',
          RESULT_TYPE_ID
        ],
        reason,
        'WARNING'
      )
    ];

    if (!hasTerminate) {
      return untestableHere(
        `The subscription was not terminated during the run, and the harness cannot revoke one over the protocol. Needs a fixture exposing the \`${EVENTS_CONTROL_TERMINATE}\` control.`
      );
    }

    const spare = spareSupporting(descriptors, 'push', usedName);
    if (!spare) {
      return untestableHere(
        `Terminating an event type is one-shot for the life of the fixture, and \`${usedName}\` is the only push-capable type on offer, so terminating it would break every scenario after this one. Needs a second push-capable type the run does not otherwise depend on.`
      );
    }

    const args = minimalArguments(
      descriptors.find((d) => descriptorName(d) === spare)!
    );
    if (args === undefined) {
      return untestableHere(
        `Event type \`${spare}\` declares required \`inputSchema\` properties the harness cannot satisfy, so no stream could be opened to terminate.`
      );
    }

    const session = await openEventStream(
      ctx.serverUrl,
      ctx.specVersion,
      { name: spare, arguments: args, cursor: null },
      { openTimeoutMs: ACTIVE_MS }
    );
    try {
      if (!session.contentType?.includes('text/event-stream')) {
        return untestableHere(
          `\`${EVENTS_STREAM_METHOD}\` did not open a stream for \`${spare}\`, so there was nothing to terminate.`
        );
      }
      await session.waitFor(
        (n) => n.method === EVENTS_ACTIVE_NOTIFICATION,
        ACTIVE_MS
      );

      const control = await ctx.connect();
      try {
        await fireControl(control, EVENTS_CONTROL_TERMINATE, spare);
      } finally {
        await control.close();
      }

      const terminated = await session.waitFor(
        (n) => n.method === EVENTS_TERMINATED_NOTIFICATION,
        TERMINATE_MS
      );
      await session.settle(500);

      const out: ConformanceCheck[] = [];
      out.push(
        terminated
          ? eventsCheck(
              'sep-3415-stream-terminated-ends-subscription',
              'Only `notifications/events/terminated` ends the subscription.',
              session.open ? 'FAILURE' : 'SUCCESS',
              {
                errorMessage: session.open
                  ? `\`${EVENTS_TERMINATED_NOTIFICATION}\` arrived for \`${spare}\` but the stream stayed open.`
                  : undefined,
                details: { name: spare }
              }
            )
          : eventsCheck(
              'sep-3415-stream-terminated-ends-subscription',
              'Only `notifications/events/terminated` ends the subscription.',
              'FAILURE',
              {
                errorMessage: `The \`${EVENTS_CONTROL_TERMINATE}\` control was called for \`${spare}\` but no \`${EVENTS_TERMINATED_NOTIFICATION}\` arrived within ${TERMINATE_MS}ms.`
              }
            )
      );
      out.push(...this.finalResultChecks(session));
      return out;
    } finally {
      await session.cancel();
    }
  }

  private finalResultChecks(
    session: StreamSession,
    emitUntestable = true
  ): ConformanceCheck[] {
    const result = session.finalResult?.result;
    if (result === undefined) {
      // The main session calls this opportunistically: a server that closed
      // the stream itself has answered these rows, and one that did not leaves
      // them to terminateChecks, which knows why they could not be exercised.
      if (!emitUntestable) return [];
      return untestableAll(
        [
          'sep-3415-stream-final-result-shape',
          'sep-3415-stream-final-result-timing',
          RESULT_TYPE_ID
        ],
        'The server did not close the stream itself, so no final frame was sent.',
        'WARNING'
      );
    }
    const out: ConformanceCheck[] = [];
    // `_meta` and `resultType` are base-protocol fields on the common `Result`
    // interface, not information this extension's final frame carries. Servers
    // MUST include `resultType`, so counting it as a payload field fails every
    // conformant server; mcpkit is how that surfaced.
    const keys = isObject(result)
      ? Object.keys(result).filter((k) => k !== '_meta' && k !== 'resultType')
      : ['<not an object>'];
    const meta =
      isObject(result) && isObject(result._meta) ? result._meta : undefined;
    const subscriptionId = meta?.[SUBSCRIPTION_ID_META];
    const shapeDesc =
      'The `StreamEventsResult` is an empty result that carries only `resultType` and the subscription ID in `_meta`, mirroring `SubscriptionsListenResult`. It carries no information.';
    out.push(
      keys.length > 0
        ? eventsCheck(
            'sep-3415-stream-final-result-shape',
            shapeDesc,
            'FAILURE',
            {
              errorMessage: `The final result carried ${keys.join(', ')}; it is defined to carry only \`resultType\` and the subscription ID in \`_meta\`.`,
              details: { result }
            }
          )
        : subscriptionId === undefined || subscriptionId === null
          ? eventsCheck(
              'sep-3415-stream-final-result-shape',
              shapeDesc,
              'FAILURE',
              {
                errorMessage: `The final result's \`_meta\` carried no \`${SUBSCRIPTION_ID_META}\`, which SEP-3415 puts there.`,
                details: { result }
              }
            )
          : eventsCheck(
              'sep-3415-stream-final-result-shape',
              shapeDesc,
              'SUCCESS',
              {
                details: { result }
              }
            )
    );
    out.push(resultTypeCheck([{ method: EVENTS_STREAM_METHOD, result }]));
    out.push(
      eventsCheck(
        'sep-3415-stream-final-result-timing',
        'The final result is sent whenever the server can write a final frame; on Streamable HTTP only when the server initiates the close.',
        'SUCCESS',
        {
          details: {
            note: 'The server initiated the close and wrote a final frame.'
          }
        }
      )
    );
    return out;
  }

  /** Concurrent streams, which a request-concurrency cap would strangle. */
  private async concurrencyChecks(
    ctx: RunContext,
    name: string,
    args: Record<string, unknown>
  ): Promise<ConformanceCheck[]> {
    const description =
      'Server SDKs MUST exempt `events/stream` from any general request-concurrency cap, since each push subscription is a long-lived request that never completes until cancelled.';
    const sessions: StreamSession[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        sessions.push(
          await openEventStream(
            ctx.serverUrl,
            ctx.specVersion,
            { name, arguments: args, cursor: null },
            { openTimeoutMs: ACTIVE_MS }
          )
        );
      }
      const streamed = sessions.filter((s) =>
        s.contentType?.includes('text/event-stream')
      );
      const confirmed = await Promise.all(
        streamed.map((s) =>
          s.waitFor((n) => n.method === EVENTS_ACTIVE_NOTIFICATION, ACTIVE_MS)
        )
      );
      const live = confirmed.filter(Boolean).length;
      return [
        live === sessions.length
          ? eventsCheck(
              'sep-3415-stream-exempt-from-concurrency-cap',
              description,
              'SUCCESS',
              { details: { concurrent: live } }
            )
          : eventsCheck(
              'sep-3415-stream-exempt-from-concurrency-cap',
              description,
              'FAILURE',
              {
                errorMessage: `Opened ${sessions.length} concurrent \`${EVENTS_STREAM_METHOD}\` requests; only ${live} confirmed with \`${EVENTS_ACTIVE_NOTIFICATION}\`.`,
                details: {
                  statuses: sessions.map((s) => ({
                    status: s.status,
                    contentType: s.contentType,
                    error: s.error
                  }))
                }
              }
            ),
        this.resourceExhaustedCheck(sessions.map((s) => s.error))
      ];
    } finally {
      await Promise.all(sessions.map((s) => s.cancel()));
    }
  }

  /**
   * What `events_conformance_quota` reported, or undefined when the server has
   * no such control, which is the normal case.
   */
  private async readQuota(conn: Connection): Promise<QuotaReport | undefined> {
    if (!(await hasControl(conn, EVENTS_CONTROL_QUOTA))) return undefined;
    const text = await askControl(conn, EVENTS_CONTROL_QUOTA, {});
    let parsed: unknown;
    try {
      parsed = text === undefined ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (
      isObject(parsed) &&
      typeof parsed.name === 'string' &&
      typeof parsed.max === 'number' &&
      Number.isInteger(parsed.max) &&
      parsed.max >= 0
    ) {
      return { name: parsed.name, max: parsed.max };
    }
    return { malformed: text ?? '(no text, or the call failed)' };
  }

  /**
   * `-32025`, provoked on the type the server says is capped.
   *
   * Opens streams one at a time, up to one past the reported cap, and stops at
   * the first refusal. Refused earlier than the cap still counts, since other
   * scenarios in the run may hold subscriptions under the same principal.
   */
  private async quotaCheck(
    ctx: RunContext,
    quota: QuotaReport,
    descriptors: EventDescriptor[]
  ): Promise<ConformanceCheck> {
    const id = 'sep-3415-error-resource-exhausted';
    const description =
      '`-32025 ResourceExhausted` — a server-imposed limit or quota was reached. `data.limit` names it (e.g. `"subscriptions"`).';
    const untestable = (reason: string) =>
      untestableCheck(id, id, description, reason, [EVENTS_SPEC_REF]);

    if ('malformed' in quota) {
      return untestable(
        `\`${EVENTS_CONTROL_QUOTA}\` answered ${quota.malformed}, where \`{"name": "<event type>", "max": <n>}\` was expected, so no capped type was known to probe.`
      );
    }
    const target = descriptors.find((d) => descriptorName(d) === quota.name);
    const args = target ? minimalArguments(target) : undefined;
    if (!target || args === undefined) {
      return untestable(
        target
          ? `\`${quota.name}\`, the type \`${EVENTS_CONTROL_QUOTA}\` reported as capped, declares required \`inputSchema\` properties the harness cannot satisfy.`
          : `\`${EVENTS_CONTROL_QUOTA}\` reported \`${quota.name}\` as capped, but \`events/list\` does not serve it.`
      );
    }

    const sessions: StreamSession[] = [];
    try {
      let refusal: StreamSession['error'];
      for (let i = 0; i <= quota.max && !refusal; i++) {
        const s = await openEventStream(
          ctx.serverUrl,
          ctx.specVersion,
          { name: quota.name, arguments: args, cursor: null },
          { openTimeoutMs: ACTIVE_MS }
        );
        sessions.push(s);
        refusal = s.error;
      }
      if (!refusal) {
        return untestable(
          `\`${EVENTS_CONTROL_QUOTA}\` reported a cap of ${quota.max} on \`${quota.name}\`, and ${sessions.length} streams opened on it without a refusal, so the cap it reported was never reached.`
        );
      }
      if (refusal.code !== EVENTS_RESOURCE_EXHAUSTED) {
        return eventsCheck(id, description, 'FAILURE', {
          errorMessage: `Stream ${sessions.length} on \`${quota.name}\`, past its reported cap of ${quota.max}, was refused with ${refusal.code} ${refusal.message}. A refusal for a quota is \`${EVENTS_RESOURCE_EXHAUSTED}\`.`,
          details: { code: refusal.code, message: refusal.message }
        });
      }
      return this.resourceExhaustedCheck([refusal]);
    } finally {
      await Promise.all(sessions.map((s) => s.cancel()));
    }
  }

  /**
   * The `-32025` row from the error table.
   *
   * A conformant server reaches no limit here, so this usually reports
   * untestable. It grades when one refuses, which is worth claiming rather than
   * leaving to the concurrency row: that row says streams are exempt from the
   * cap, this one says a refusal for a quota names the quota.
   */
  private resourceExhaustedCheck(
    errors: (StreamSession['error'] | undefined)[]
  ): ConformanceCheck {
    const id = 'sep-3415-error-resource-exhausted';
    const description =
      '`-32025 ResourceExhausted` — a server-imposed limit or quota was reached. `data.limit` names it (e.g. `"subscriptions"`).';
    const hit = errors.find((e) => e?.code === EVENTS_RESOURCE_EXHAUSTED);
    if (!hit) {
      return untestableCheck(
        id,
        id,
        description,
        `No request in this run was refused for a server-imposed limit, so the code was never provoked. A server that caps concurrent subscriptions answers it for the third stream above, or can name a capped event type through the \`${EVENTS_CONTROL_QUOTA}\` control so the cap is probed on its own.`,
        [EVENTS_SPEC_REF]
      );
    }
    const limit = isObject(hit.data) ? hit.data.limit : undefined;
    return typeof limit === 'string' && limit.length > 0
      ? eventsCheck(id, description, 'SUCCESS', {
          details: { limit, message: hit.message }
        })
      : eventsCheck(id, description, 'WARNING', {
          errorMessage: `\`${EVENTS_RESOURCE_EXHAUSTED}\` carried \`data.limit\` ${describeValue(limit)}. Without it a client cannot tell which quota it hit, so it cannot know what to stop doing.`,
          details: { data: hit.data, message: hit.message }
        });
  }

  /** An invalid subscription answers an error and opens no stream. */
  private async errorBeforeOpenChecks(
    ctx: RunContext,
    args: Record<string, unknown>
  ): Promise<ConformanceCheck[]> {
    const unknown = `conformance.nonexistent.${Date.now()}`;
    const session = await openEventStream(
      ctx.serverUrl,
      ctx.specVersion,
      { name: unknown, arguments: args, cursor: null },
      { openTimeoutMs: 1000 }
    );
    try {
      const description =
        'If the subscription is invalid (`NotFound`, `Forbidden`, `InvalidParams`, `Unsupported`), the server responds immediately with a JSON-RPC error and no stream is opened.';
      if (!session.error) {
        return [
          eventsCheck(
            'sep-3415-stream-error-before-open',
            description,
            'FAILURE',
            {
              errorMessage: `\`${EVENTS_STREAM_METHOD}\` for unknown event type \`${unknown}\` did not answer a JSON-RPC error (HTTP ${session.status}, content-type ${describeValue(session.contentType)}).`,
              details: {
                notifications: session.notifications.map((n) => n.method)
              }
            }
          )
        ];
      }
      return [
        session.error.code === EVENTS_NOT_FOUND
          ? eventsCheck(
              'sep-3415-stream-error-before-open',
              description,
              'SUCCESS',
              { details: { code: session.error.code } }
            )
          : eventsCheck(
              'sep-3415-stream-error-before-open',
              description,
              'WARNING',
              {
                errorMessage: `Unknown event type answered ${session.error.code} ${session.error.message}; the document names \`-32023 NotFound\` for a referenced entity that does not exist.`,
                details: { error: session.error }
              }
            )
      ];
    } finally {
      await session.cancel();
    }
  }

  /**
   * Remove, retype and extend a minted type under a live stream, one type per
   * probe, and grade what the stream sees.
   */
  private async catalogChecks(ctx: RunContext): Promise<ConformanceCheck[]> {
    const conn = await ctx.connect();
    try {
      if (!(await hasControl(conn, EVENTS_CONTROL_CATALOG))) {
        return Object.values(CATALOG_ROWS).map((row) =>
          catalogUntestable(
            row,
            `A healthy server never changes its catalog mid-run. Grading this needs the \`${EVENTS_CONTROL_CATALOG}\` control, which adds a type and then removes, retypes or extends it.`
          )
        );
      }
      const out: ConformanceCheck[] = [];

      // Removal: the termination signal, and the NotFound it carries.
      const removed = await this.watchCatalogOp(ctx, conn, 'remove');
      if ('untestable' in removed) {
        out.push(
          catalogUntestable(CATALOG_ROWS.terminates, removed.untestable),
          catalogUntestable(CATALOG_ROWS.notFound, removed.untestable)
        );
      } else {
        out.push(
          removed.terminated
            ? eventsCheck(
                CATALOG_ROWS.terminates.id,
                CATALOG_ROWS.terminates.description,
                'SUCCESS',
                {
                  details: {
                    removed: removed.name,
                    note: 'Push leg only; the minted type does not offer webhook.'
                  }
                }
              )
            : eventsCheck(
                CATALOG_ROWS.terminates.id,
                CATALOG_ROWS.terminates.description,
                'WARNING',
                {
                  errorMessage: `Removed \`${removed.name}\` while a stream was open on it, and no \`${EVENTS_TERMINATED_NOTIFICATION}\` arrived within ${TERMINATE_MS}ms. The subscriber is left waiting on a name that is gone.`
                }
              )
        );
        const err = terminatedError(removed.terminated);
        out.push(
          !removed.terminated
            ? catalogUntestable(
                CATALOG_ROWS.notFound,
                'The removal ended no stream, so there was no termination error to read.'
              )
            : err?.code === EVENTS_NOT_FOUND && err.data?.kind === 'event'
              ? eventsCheck(
                  CATALOG_ROWS.notFound.id,
                  CATALOG_ROWS.notFound.description,
                  'SUCCESS',
                  { details: { error: removed.terminated.params.error } }
                )
              : eventsCheck(
                  CATALOG_ROWS.notFound.id,
                  CATALOG_ROWS.notFound.description,
                  'FAILURE',
                  {
                    errorMessage: `The stream on removed type \`${removed.name}\` ended with ${describeValue(removed.terminated.params.error)}, expected ${EVENTS_NOT_FOUND} NotFound with \`data.kind: "event"\`, which tells a client the type is gone rather than its subscription.`
                  }
                )
        );
      }

      // A breaking in-place change: Unsupported with schema_changed.
      const retyped = await this.watchCatalogOp(ctx, conn, 'retype');
      if ('untestable' in retyped) {
        out.push(
          catalogUntestable(CATALOG_ROWS.schemaChanged, retyped.untestable)
        );
      } else if (!retyped.terminated) {
        out.push(
          catalogUntestable(
            CATALOG_ROWS.schemaChanged,
            `Retyping \`${retyped.name}\` in place ended no stream within ${TERMINATE_MS}ms, so there was no error to read.`
          )
        );
      } else {
        const err = terminatedError(retyped.terminated);
        const ok =
          err?.code === EVENTS_UNSUPPORTED &&
          err.data?.reason === 'schema_changed' &&
          (err.data?.feature === 'inputSchema' ||
            err.data?.feature === 'payloadSchema');
        out.push(
          ok
            ? eventsCheck(
                CATALOG_ROWS.schemaChanged.id,
                CATALOG_ROWS.schemaChanged.description,
                'SUCCESS',
                { details: { error: retyped.terminated.params.error } }
              )
            : eventsCheck(
                CATALOG_ROWS.schemaChanged.id,
                CATALOG_ROWS.schemaChanged.description,
                'FAILURE',
                {
                  errorMessage: `The stream on retyped \`${retyped.name}\` ended with ${describeValue(retyped.terminated.params.error)}, expected ${EVENTS_UNSUPPORTED} Unsupported with \`data: {feature, reason: "schema_changed"}\`. Not Forbidden: the principal's access did not change.`
                }
              )
        );
      }

      // An additive change: the stream stays open.
      const extended = await this.watchCatalogOp(ctx, conn, 'extend');
      out.push(
        'untestable' in extended
          ? catalogUntestable(CATALOG_ROWS.additive, extended.untestable)
          : extended.terminated
            ? eventsCheck(
                CATALOG_ROWS.additive.id,
                CATALOG_ROWS.additive.description,
                'FAILURE',
                {
                  errorMessage: `Extending \`${extended.name}\` with an optional property ended its stream (${describeValue(extended.terminated.params.error)}). An additive change MUST NOT terminate subscriptions.`
                }
              )
            : eventsCheck(
                CATALOG_ROWS.additive.id,
                CATALOG_ROWS.additive.description,
                'SUCCESS',
                {
                  details: {
                    extended: extended.name,
                    watchedMs: ADDITIVE_WATCH_MS
                  }
                }
              )
      );
      return out;
    } finally {
      await conn.close();
    }
  }

  /**
   * Mint a type, open a stream on it, apply op, and report the
   * `notifications/events/terminated` it caused, if any. Cleans up the type
   * unless op removed it.
   */
  private async watchCatalogOp(
    ctx: RunContext,
    conn: Connection,
    op: 'remove' | 'retype' | 'extend'
  ): Promise<
    { untestable: string } | { name: string; terminated?: StreamNotification }
  > {
    const added = await askControl(conn, EVENTS_CONTROL_CATALOG, { op: 'add' });
    const name = added?.match(/^ok:\s*(\S+)/)?.[1];
    if (!name) {
      return {
        untestable: `\`${EVENTS_CONTROL_CATALOG}\` {op: "add"} did not add a type (answered ${JSON.stringify(added)}).`
      };
    }
    const session = await openEventStream(
      ctx.serverUrl,
      ctx.specVersion,
      { name, arguments: {}, cursor: null },
      { openTimeoutMs: ACTIVE_MS }
    );
    try {
      if (!session.contentType?.includes('text/event-stream')) {
        return {
          untestable: `\`${EVENTS_STREAM_METHOD}\` did not open a stream on minted type \`${name}\`, so there was nothing for the ${op} to act on.`
        };
      }
      await session.waitFor(
        (n) => n.method === EVENTS_ACTIVE_NOTIFICATION,
        ACTIVE_MS
      );
      const answered = await askControl(conn, EVENTS_CONTROL_CATALOG, {
        op,
        name
      });
      if (!answered?.startsWith('ok')) {
        return {
          untestable: `\`${EVENTS_CONTROL_CATALOG}\` {op: "${op}"} was refused for \`${name}\` (answered ${JSON.stringify(answered)}).`
        };
      }
      const terminated = await session.waitFor(
        (n) => n.method === EVENTS_TERMINATED_NOTIFICATION,
        op === 'extend' ? ADDITIVE_WATCH_MS : TERMINATE_MS
      );
      return { name, terminated };
    } finally {
      await session.cancel();
      if (op !== 'remove') {
        await askControl(conn, EVENTS_CONTROL_CATALOG, { op: 'remove', name });
      }
    }
  }

  /** Open a stream on an event type whose `delivery` omits `push`. */
  private async unsupportedModeCheck(
    ctx: RunContext,
    descriptors: EventDescriptor[]
  ): Promise<ConformanceCheck> {
    const id = 'sep-3415-stream-mode-unsupported';
    const description =
      'A stream against an event type whose `delivery` does not list `push` returns `-32026 Unsupported`, and opens nothing.';
    const nonPush = descriptors.find(
      (d) =>
        descriptorName(d) !== undefined &&
        !deliveryModes(d).includes('push') &&
        minimalArguments(d) !== undefined
    );
    if (!nonPush) {
      return untestableCheck(
        id,
        id,
        description,
        'Every event type the server offers advertises `push` delivery, so there is no event type to probe the unsupported-mode path with.',
        [EVENTS_SPEC_REF]
      );
    }
    const name = descriptorName(nonPush)!;
    const session = await openEventStream(
      ctx.serverUrl,
      ctx.specVersion,
      { name, arguments: minimalArguments(nonPush)!, cursor: null },
      { openTimeoutMs: 1000 }
    );
    try {
      if (!session.error) {
        return eventsCheck(id, description, 'FAILURE', {
          errorMessage: `Event type \`${name}\` does not advertise \`push\` delivery (\`delivery\` is ${JSON.stringify(nonPush.delivery)}) but \`${EVENTS_STREAM_METHOD}\` opened a stream instead of answering an error.`,
          details: {
            name,
            delivery: deliveryModes(nonPush),
            notifications: session.notifications.map((n) => n.method)
          }
        });
      }
      return session.error.code === EVENTS_UNSUPPORTED
        ? eventsCheck(id, description, 'SUCCESS', {
            details: {
              name,
              code: session.error.code,
              data: session.error.data
            }
          })
        : eventsCheck(id, description, 'FAILURE', {
            errorMessage: `Streaming \`${name}\`, which does not offer push delivery, answered ${session.error.code} ${session.error.message}, expected ${EVENTS_UNSUPPORTED} Unsupported.`,
            details: {
              name,
              delivery: deliveryModes(nonPush),
              error: session.error
            }
          });
    } finally {
      await session.cancel();
    }
  }
}

/** Keep the first check emitted per id, so a fallback path cannot double-report. */
/** What `events_conformance_quota` answered: a capped type, or garbage. */
type QuotaReport = { name: string; max: number } | { malformed: string };

function dedupe(checks: ConformanceCheck[]): ConformanceCheck[] {
  const seen = new Set<string>();
  return checks.filter((c) => {
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
