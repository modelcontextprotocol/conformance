/**
 * SEP-3415 "Streamable HTTP: Routing Headers". `events/poll`, `events/stream`,
 * `events/subscribe` and `events/unsubscribe` carry `Mcp-Name: <params.name>`,
 * and a server rejects one whose header is missing or does not match the body
 * with HTTP 400 and `-32020 HeaderMismatch`. `events/list` has no
 * `params.name` and carries no `Mcp-Name`. `Mcp-Method` is the JSON-RPC
 * method on every request, so a server rejects a named `events/*` request
 * whose `Mcp-Method` names another method, the same way.
 *
 * `Connection.request` can override a header but not drop one, and cannot set
 * either on the stateful wire, so each probe is its own POST. A server that
 * accepts a bad `events/stream` probe answers with a stream, which the probe
 * aborts once it has the status line.
 *
 * The header comes from SEP-2243, which is a 2026-07-28 rule, and SEP-3415 is
 * defined for 2026-07-28 and later. On an earlier lifecycle these rows skip.
 */

import {
  buildStandardHeaders,
  encodeMcpHeaderValue,
  isStateless,
  withRequestMeta,
  type RunContext
} from '../../../connection';
import { HEADER_MISMATCH } from '../../../spec-types/draft';
import type { ConformanceCheck } from '../../../types';
import { untestableCheck } from '../../untestable';
import {
  EVENTS_LIST_METHOD,
  descriptorName,
  eventsCheck,
  firstAnnotated,
  headerAnnotations,
  isObject,
  minimalArguments,
  schemaValue,
  EVENTS_SPEC_REF,
  type DeliveryMode,
  type EventDescriptor
} from './helpers';

export const MCP_NAME_MISSING_ID = 'sep-3415-mcp-name-missing-rejected';
export const MCP_NAME_MISMATCH_ID = 'sep-3415-mcp-name-mismatch-rejected';
export const MCP_NAME_LIST_EXEMPT_ID = 'sep-3415-mcp-name-list-exempt';
export const MCP_METHOD_MISMATCH_ID = 'sep-3415-mcp-method-mismatch-rejected';
export const MCP_PARAM_MISSING_ID = 'sep-3415-mcp-param-missing-rejected';
export const MCP_PARAM_MISMATCH_ID = 'sep-3415-mcp-param-mismatch-rejected';

/**
 * The `Mcp-Param-*` rows: an annotated argument's header missing, or not
 * matching the body. Graded by every scenario on the methods it sends.
 */
export const MCP_PARAM_IDS = [
  MCP_PARAM_MISSING_ID,
  MCP_PARAM_MISMATCH_ID
] as const;

/**
 * The routing-header rows every scenario that sends a named `events/*`
 * request grades: `Mcp-Name` missing or mismatched, and `Mcp-Method`
 * mismatched.
 */
export const MCP_NAME_IDS = [
  MCP_NAME_MISSING_ID,
  MCP_NAME_MISMATCH_ID,
  MCP_METHOD_MISMATCH_ID
] as const;

const REJECT_DESCRIPTION =
  'A request whose `Mcp-Name` header is missing, or does not match `params.name`, is rejected with HTTP status `400 Bad Request` and `HeaderMismatch` (`-32020`).';
const METHOD_DESCRIPTION =
  'The `Mcp-Method` header is set to the JSON-RPC method name, as for every request.';
const PARAM_DESCRIPTION =
  "Servers validate the headers against the request body as the transport's server validation rules describe, and reject a mismatch with HTTP status `400 Bad Request` and `HeaderMismatch` (`-32020`).";
const LIST_DESCRIPTION =
  '`events/list` has no `params.name` and carries no `Mcp-Name` header.';

/** The method a mismatched `Mcp-Method` probe names in place of the real one. */
const WRONG_METHOD = EVENTS_LIST_METHOD;

const LEGACY_REASON =
  'The `Mcp-Name` routing header is a SEP-2243 rule of the 2026-07-28 Streamable HTTP transport, and SEP-3415 is defined for 2026-07-28 and later. Rerun with `--spec-version 2026-07-28` to grade it.';

/** One named `events/*` request to send with a bad header. */
export interface McpNameProbe {
  method: string;
  params: Record<string, unknown>;
}

interface ProbeOutcome {
  status: number;
  code?: number;
  /** The server answered with a stream, so it accepted the request. */
  streamed: boolean;
  /** The probe never got an answer: `fetch` threw, or the connection failed. */
  error?: string;
}

/** How a probe changes the standard routing headers before it is sent. */
interface HeaderChange {
  /** Replaces `Mcp-Name`. null drops it, undefined keeps the standard value. */
  mcpName?: string | null;
  /** Replaces `Mcp-Method`. undefined keeps the standard value. */
  mcpMethod?: string;
  /** Headers added as given, already encoded. */
  extra?: Record<string, string>;
}

/**
 * POST `method` with the standard headers, changed as `change` says. A
 * replacement `Mcp-Name` is SEP-2243 encoded, so a name like `café`
 * reaches the server instead of failing in `fetch`.
 */
async function send(
  ctx: RunContext,
  method: string,
  params: Record<string, unknown>,
  change: HeaderChange
): Promise<ProbeOutcome> {
  const headers = buildStandardHeaders(method, params, {
    specVersion: ctx.specVersion
  });
  if (change.mcpName === null) delete headers['Mcp-Name'];
  else if (change.mcpName !== undefined)
    headers['Mcp-Name'] = encodeMcpHeaderValue(change.mcpName);
  if (change.mcpMethod !== undefined) headers['Mcp-Method'] = change.mcpMethod;
  Object.assign(headers, change.extra ?? {});

  const controller = new AbortController();
  const res = await fetch(ctx.serverUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1_000_000) + 1,
      method,
      params: withRequestMeta(params, ctx.specVersion)
    }),
    signal: controller.signal
  });
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    controller.abort();
    return { status: res.status, streamed: true };
  }
  let code: number | undefined;
  try {
    const body: unknown = JSON.parse(await res.text());
    if (isObject(body) && isObject(body.error)) code = Number(body.error.code);
  } catch {
    // A 400 with no JSON-RPC body still fails the code half of the rule.
  }
  return { status: res.status, code, streamed: false };
}

function describeOutcome(o: ProbeOutcome): string {
  if (o.error !== undefined) return `no answer (${o.error})`;
  if (o.streamed) return `HTTP ${o.status} with an open stream`;
  return o.code === undefined
    ? `HTTP ${o.status} with no JSON-RPC error`
    : `HTTP ${o.status} with ${o.code}`;
}

/** The row text for one of the routing-header ids. */
export function descriptionFor(id: (typeof MCP_NAME_IDS)[number]): string {
  return id === MCP_METHOD_MISMATCH_ID
    ? METHOD_DESCRIPTION
    : REJECT_DESCRIPTION;
}

function rejected(o: ProbeOutcome): boolean {
  return !o.streamed && o.status === 400 && o.code === HEADER_MISMATCH;
}

/**
 * Grade the missing and mismatched rows over every probe given. Each row
 * passes only if every method rejected its bad header.
 */
export async function mcpNameChecks(
  ctx: RunContext,
  probes: McpNameProbe[]
): Promise<ConformanceCheck[]> {
  if (!isStateless(ctx)) {
    return MCP_NAME_IDS.map((id) =>
      eventsCheck(id, descriptionFor(id), 'SKIPPED', {
        errorMessage: LEGACY_REASON
      })
    );
  }

  const cases: Array<{
    id: (typeof MCP_NAME_IDS)[number];
    change: (p: McpNameProbe) => HeaderChange;
    what: string;
  }> = [
    {
      id: MCP_NAME_MISSING_ID,
      change: () => ({ mcpName: null }),
      what: 'no `Mcp-Name`'
    },
    {
      id: MCP_NAME_MISMATCH_ID,
      change: (p) => ({ mcpName: `${String(p.params.name)}-mismatch` }),
      what: '`Mcp-Name` naming a different event'
    },
    {
      id: MCP_METHOD_MISMATCH_ID,
      change: () => ({ mcpMethod: WRONG_METHOD }),
      what: `\`Mcp-Method: ${WRONG_METHOD}\``
    }
  ];

  const out: ConformanceCheck[] = [];
  for (const c of cases) {
    const outcomes: Record<string, string> = {};
    const wrong: string[] = [];
    for (const p of probes) {
      // One probe that cannot be sent must not take the other rows down.
      const o = await send(ctx, p.method, p.params, c.change(p)).catch(
        (err: unknown): ProbeOutcome => ({
          status: 0,
          streamed: false,
          error: err instanceof Error ? err.message : String(err)
        })
      );
      outcomes[p.method] = describeOutcome(o);
      if (!rejected(o)) wrong.push(`\`${p.method}\` (${describeOutcome(o)})`);
    }
    out.push(
      eventsCheck(
        c.id,
        descriptionFor(c.id),
        wrong.length === 0 ? 'SUCCESS' : 'FAILURE',
        {
          details: outcomes,
          errorMessage:
            wrong.length === 0
              ? undefined
              : `Sent with ${c.what}, these were not rejected with HTTP 400 and ${HEADER_MISMATCH}: ${wrong.join(', ')}.`
        }
      )
    );
  }
  return out;
}

/** `events/list` without `Mcp-Name` must not be refused for lacking one. */
export async function mcpNameListExemptCheck(
  ctx: RunContext
): Promise<ConformanceCheck> {
  if (!isStateless(ctx)) {
    return eventsCheck(MCP_NAME_LIST_EXEMPT_ID, LIST_DESCRIPTION, 'SKIPPED', {
      errorMessage: LEGACY_REASON
    });
  }
  const o = await send(ctx, EVENTS_LIST_METHOD, {}, { mcpName: null });
  const refused = o.status === 400 || o.code === HEADER_MISMATCH;
  return eventsCheck(
    MCP_NAME_LIST_EXEMPT_ID,
    LIST_DESCRIPTION,
    refused ? 'FAILURE' : 'SUCCESS',
    {
      details: { outcome: describeOutcome(o) },
      errorMessage: refused
        ? `\`${EVENTS_LIST_METHOD}\` sent without \`Mcp-Name\` was refused (${describeOutcome(o)}), but it has no \`params.name\` to mirror.`
        : undefined
    }
  );
}

/** A different value of the same type, for the mismatched-header probe. */
function otherValue(v: string | number | boolean): string | number | boolean {
  if (typeof v === 'number') return v + 1;
  if (typeof v === 'boolean') return !v;
  return `${v}-mismatch`;
}

/** The arguments and `Mcp-Param` header for one annotated type. */
export interface ParamTarget {
  name: string;
  args: Record<string, unknown>;
  /** `Mcp-Param-{suffix}` with the encoded body value. */
  headers: Record<string, string>;
}

/**
 * The first type offering `mode` that annotates an argument, with arguments
 * that give the annotated property a primitive value, and the header that
 * mirrors it. Undefined when no such type exists.
 */
export function paramTarget(
  descriptors: EventDescriptor[],
  mode: DeliveryMode
):
  | (ParamTarget & { header: string; value: string | number | boolean })
  | undefined {
  const d = firstAnnotated(descriptors, mode);
  const name = d ? descriptorName(d) : undefined;
  const args = d ? minimalArguments(d) : undefined;
  if (!d || !name || !args) return undefined;
  const schema = d.inputSchema as { properties: Record<string, unknown> };
  for (const [prop, suffix] of Object.entries(headerAnnotations(d))) {
    const value = args[prop] ?? schemaValue(schema.properties[prop]);
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      continue;
    }
    const header = `Mcp-Param-${suffix}`;
    return {
      name,
      args: { ...args, [prop]: value },
      header,
      value,
      headers: { [header]: encodeMcpHeaderValue(String(value)) }
    };
  }
  return undefined;
}

/**
 * Grade the `Mcp-Param` rows. `build` turns the annotated type's name and
 * arguments into the probes for this scenario's methods. Each probe is sent
 * three times: with the matching header, without it, and with a different
 * value. The matching send is the control: a server that refuses it too is
 * not validating the header, and both rows fail.
 */
export async function mcpParamChecks(
  ctx: RunContext,
  descriptors: EventDescriptor[],
  mode: DeliveryMode,
  build: (name: string, args: Record<string, unknown>) => McpNameProbe[]
): Promise<ConformanceCheck[]> {
  if (!isStateless(ctx)) {
    return MCP_PARAM_IDS.map((id) =>
      eventsCheck(id, PARAM_DESCRIPTION, 'SKIPPED', {
        errorMessage: LEGACY_REASON
      })
    );
  }
  const target = paramTarget(descriptors, mode);
  if (!target) {
    const reason = `No event type offering \`${mode}\` annotates a primitive argument with \`x-mcp-header\`, so there is no \`Mcp-Param-*\` header to send.`;
    return MCP_PARAM_IDS.map((id) =>
      untestableCheck(
        id,
        id,
        PARAM_DESCRIPTION,
        reason,
        [EVENTS_SPEC_REF],
        'WARNING'
      )
    );
  }
  const probes = build(target.name, target.args);
  const sendSafe = (p: McpNameProbe, change: HeaderChange) =>
    send(ctx, p.method, p.params, change).catch(
      (err: unknown): ProbeOutcome => ({
        status: 0,
        streamed: false,
        error: err instanceof Error ? err.message : String(err)
      })
    );

  const refusedMatching: string[] = [];
  for (const p of probes) {
    const o = await sendSafe(p, { extra: target.headers });
    if (rejected(o)) refusedMatching.push(`\`${p.method}\``);
  }
  const wrong = encodeMcpHeaderValue(String(otherValue(target.value)));
  const cases = [
    {
      id: MCP_PARAM_MISSING_ID,
      change: {} as HeaderChange,
      what: `no \`${target.header}\``
    },
    {
      id: MCP_PARAM_MISMATCH_ID,
      change: { extra: { [target.header]: wrong } },
      what: `\`${target.header}: ${wrong}\` against a body value of ${JSON.stringify(target.value)}`
    }
  ];

  const out: ConformanceCheck[] = [];
  for (const c of cases) {
    if (refusedMatching.length > 0) {
      out.push(
        eventsCheck(c.id, PARAM_DESCRIPTION, 'FAILURE', {
          errorMessage: `With a matching \`${target.header}\`, these were rejected with HTTP 400 and ${HEADER_MISMATCH} too, so the rejection does not depend on the header: ${refusedMatching.join(', ')}.`,
          details: { event: target.name, header: target.header }
        })
      );
      continue;
    }
    const outcomes: Record<string, string> = {};
    const notRejected: string[] = [];
    for (const p of probes) {
      const o = await sendSafe(p, c.change);
      outcomes[p.method] = describeOutcome(o);
      if (!rejected(o))
        notRejected.push(`\`${p.method}\` (${describeOutcome(o)})`);
    }
    out.push(
      eventsCheck(
        c.id,
        PARAM_DESCRIPTION,
        notRejected.length === 0 ? 'SUCCESS' : 'FAILURE',
        {
          details: { event: target.name, header: target.header, ...outcomes },
          errorMessage:
            notRejected.length === 0
              ? undefined
              : `Sent with ${c.what}, these were not rejected with HTTP 400 and ${HEADER_MISMATCH}: ${notRejected.join(', ')}.`
        }
      )
    );
  }
  return out;
}
