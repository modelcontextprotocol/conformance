/**
 * State binding for MCP servers that implement authorization.
 *
 * An MCP server hands state back to its clients: a session ID before
 * 2026-07-28, `requestState` from 2026-07-28 on. None of it is a credential.
 * This scenario checks that a request carrying valid state is still turned
 * away when it has no token or a bad one (MUST), and that state minted for one
 * user does not work for another (SHOULD).
 *
 * It does not grade how a server validates tokens, so it needs no authorization
 * server. The server under test only has to know three opaque tokens for two
 * users (see TOKENS). Both users share one OAuth client: servers that bind
 * state to `client_id` look correct until two people use the same app.
 *
 * Every negative check is paired with a control showing the same state working
 * for its owner, so a server that rejects everything is reported untestable
 * rather than secure (#248).
 */

import type {
  ClientScenario,
  ConformanceCheck,
  SpecReference
} from '../../../types';
import { protocolVersionFor } from '../../../types';
import {
  buildStandardHeaders,
  isStateless,
  readSseJsonRpcResponse,
  withRequestMeta,
  CONFORMANCE_CLIENT_INFO,
  type RunContext
} from '../../../connection';
import { untestableCheck } from '../../untestable';

export const STATE_BINDING_CLIENT_ID = 'mcp-conformance-client';

/** Tokens the server under test must accept. Override with the env vars. */
export const TOKENS = {
  /** `sub: user-a`, `client_id: mcp-conformance-client` */
  userA: process.env.MCP_CONFORMANCE_USER_A_TOKEN ?? 'mcp-conformance-user-a',
  /** A newer token for the same user and client, as if user A had refreshed. */
  userARefreshed:
    process.env.MCP_CONFORMANCE_USER_A_REFRESHED_TOKEN ??
    'mcp-conformance-user-a-refreshed',
  /** `sub: user-b`, same `client_id` as user A. */
  userB: process.env.MCP_CONFORMANCE_USER_B_TOKEN ?? 'mcp-conformance-user-b'
};

/** Never valid. */
const UNKNOWN_TOKEN = 'mcp-conformance-unknown-token';

const REQUEST_TIMEOUT_MS = 10_000;
/** Some servers accept a GET stream but send nothing, headers included, until the first event. */
const STREAM_TIMEOUT_MS = 2_000;
const NO_ANSWER = 0;
const STATE_TOOL = 'test_input_required_result_request_state';

const STATE_HANDLE_HIJACKING: SpecReference = {
  id: 'MCP-State-Handle-Hijacking',
  url: 'https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices#state-handle-hijacking'
};
const AUTH_EVERY_REQUEST: SpecReference = {
  id: 'MCP-Access-Token-Usage',
  url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-requirements'
};
const AUTH_TOKEN_HANDLING: SpecReference = {
  id: 'MCP-Token-Handling',
  url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-handling'
};
const SESSION_HIJACKING: SpecReference = {
  id: 'MCP-Session-Hijacking',
  url: 'https://modelcontextprotocol.io/docs/2025-11-25/tutorials/security/security_best_practices#session-hijacking'
};
const REQUEST_STATE_REQUIREMENTS: SpecReference = {
  id: 'MCP-MRTR-Server-Requirements',
  url: 'https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr#server-requirements-basic-workflow'
};

interface CheckDef {
  id: string;
  name: string;
  description: string;
  severity: 'FAILURE' | 'WARNING';
  specReferences: SpecReference[];
}

const EVERY_REQUEST: CheckDef = {
  id: 'server-auth-every-request',
  name: 'AuthEveryRequest',
  description:
    'Server requires a token on every request, whatever the method, and answers 401 without one',
  severity: 'FAILURE',
  specReferences: [
    SESSION_HIJACKING,
    STATE_HANDLE_HIJACKING,
    AUTH_EVERY_REQUEST
  ]
};

const SESSION_NO_TOKEN: CheckDef = {
  id: 'server-session-is-not-auth',
  name: 'SessionIsNotAuth',
  description:
    'Server answers 401 to POST, GET and DELETE requests that carry a valid session ID but no token',
  severity: 'FAILURE',
  specReferences: [SESSION_HIJACKING, AUTH_EVERY_REQUEST]
};

const SESSION_BAD_TOKEN: CheckDef = {
  id: 'server-session-invalid-token-rejected',
  name: 'SessionInvalidTokenRejected',
  description:
    'Server answers 401 to POST, GET and DELETE requests that carry a valid session ID and an invalid token',
  severity: 'FAILURE',
  specReferences: [AUTH_TOKEN_HANDLING, SESSION_HIJACKING]
};

const SESSION_USER_BOUND: CheckDef = {
  id: 'server-session-bound-to-user',
  name: 'SessionBoundToUser',
  description:
    "Server does not let one user send requests on, listen to or end another user's session, including when both use the same OAuth client",
  severity: 'WARNING',
  specReferences: [SESSION_HIJACKING]
};

const STATE_USER_BOUND: CheckDef = {
  id: 'sep-2322-request-state-bound-to-user',
  name: 'RequestStateBoundToUser',
  description:
    'Server rejects requestState presented by a different user than the one it was issued to, including when both use the same OAuth client',
  severity: 'WARNING',
  specReferences: [REQUEST_STATE_REQUIREMENTS, STATE_HANDLE_HIJACKING]
};

const SESSION_CHECKS = [
  SESSION_NO_TOKEN,
  SESSION_BAD_TOKEN,
  SESSION_USER_BOUND
];

function result(
  def: CheckDef,
  problems: string[],
  details: Record<string, unknown>
): ConformanceCheck {
  const { severity, ...rest } = def;
  return {
    ...rest,
    status: problems.length ? severity : 'SUCCESS',
    timestamp: new Date().toISOString(),
    ...(problems.length ? { errorMessage: problems.join('; ') } : {}),
    details
  };
}

function skipped(def: CheckDef, reason: string): ConformanceCheck {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    specReferences: def.specReferences,
    status: 'SKIPPED',
    timestamp: new Date().toISOString(),
    details: { reason }
  };
}

const untestable = (def: CheckDef, reason: string): ConformanceCheck =>
  untestableCheck(
    def.id,
    def.name,
    def.description,
    reason,
    def.specReferences,
    def.severity
  );

const ok = (status: number): boolean => status >= 200 && status < 300;
const bearer = (token?: string): Record<string, string> =>
  token ? { Authorization: `Bearer ${token}` } : {};

const say = (status: number): string =>
  status === NO_ANSWER ? 'no answer' : String(status);

interface HttpResult {
  /** NO_ANSWER when a GET was neither rejected nor answered in time. */
  status: number;
  isEventStream?: boolean;
  sessionId?: string;
  /** A 2xx answer whose JSON-RPC payload is an error did not do the work. */
  rpcError?: boolean;
}

/** The JSON-RPC message answering `id`, from a JSON or an SSE response. */
async function readRpcBody(
  res: Response,
  id: number
): Promise<{ result?: unknown; error?: unknown } | undefined> {
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    return (await readSseJsonRpcResponse(res, id)).body;
  }
  return res.json().catch(() => undefined);
}

/** One HTTP request on the stateful (2025-x) wire. */
async function send(
  ctx: RunContext,
  httpMethod: 'POST' | 'GET' | 'DELETE',
  options: {
    token?: string;
    sessionId?: string;
    message?: Record<string, unknown>;
  }
): Promise<HttpResult> {
  let res: Response;
  try {
    res = await fetch(ctx.serverUrl, {
      method: httpMethod,
      headers: {
        Accept:
          httpMethod === 'GET'
            ? 'text/event-stream'
            : 'application/json, text/event-stream',
        'MCP-Protocol-Version': protocolVersionFor(ctx.specVersion),
        ...(options.message ? { 'Content-Type': 'application/json' } : {}),
        ...(options.sessionId ? { 'Mcp-Session-Id': options.sessionId } : {}),
        ...bearer(options.token)
      },
      ...(options.message ? { body: JSON.stringify(options.message) } : {}),
      signal: AbortSignal.timeout(
        httpMethod === 'GET' ? STREAM_TIMEOUT_MS : REQUEST_TIMEOUT_MS
      )
    });
  } catch (error) {
    if (httpMethod === 'GET' && (error as Error).name === 'TimeoutError') {
      return { status: NO_ANSWER };
    }
    throw error;
  }

  const isEventStream = res.headers
    .get('content-type')
    ?.includes('text/event-stream');
  let rpcError: boolean | undefined;
  const id = options.message?.id;
  if (ok(res.status) && id !== undefined) {
    const body = await readRpcBody(res, id as number);
    rpcError = body === undefined || body.error !== undefined;
  } else {
    // GET streams stay open and error bodies carry nothing we grade.
    await res.body?.cancel().catch(() => {});
  }
  return {
    status: res.status,
    isEventStream,
    sessionId: res.headers.get('mcp-session-id') ?? undefined,
    rpcError
  };
}

const initializeMessage = (ctx: RunContext) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: protocolVersionFor(ctx.specVersion),
    capabilities: {},
    clientInfo: CONFORMANCE_CLIENT_INFO
  }
});
const request = (id: number, method: string, params = {}) => ({
  jsonrpc: '2.0',
  id,
  method,
  params
});
const toolsList = (id: number) => request(id, 'tools/list');

async function openSession(
  ctx: RunContext,
  token: string
): Promise<HttpResult> {
  const init = await send(ctx, 'POST', {
    token,
    message: initializeMessage(ctx)
  });
  if (init.sessionId) {
    await send(ctx, 'POST', {
      token,
      sessionId: init.sessionId,
      message: { jsonrpc: '2.0', method: 'notifications/initialized' }
    });
  }
  return init;
}

type StatelessCall = (
  method: string,
  params: Record<string, unknown>,
  token?: string
) => Promise<{ status: number; result?: Record<string, unknown> }>;

export class ServerAuthStateBindingScenario implements ClientScenario {
  name = 'auth/state-binding';
  readonly source = { introducedIn: '2025-06-18' } as const;
  description = `Test that a server implementing authorization does not treat the state it hands out as a credential.

Before 2026-07-28 that state is the \`Mcp-Session-Id\`; from 2026-07-28 it is \`requestState\`. State must not work without a token, and should not work for a different user.

**Server under test:** requires a bearer token and accepts these three opaque tokens. No authorization server is needed.

| Token | sub | client_id |
| --- | --- | --- |
| \`mcp-conformance-user-a\` | user-a | ${STATE_BINDING_CLIENT_ID} |
| \`mcp-conformance-user-a-refreshed\` | user-a | ${STATE_BINDING_CLIENT_ID} |
| \`mcp-conformance-user-b\` | user-b | ${STATE_BINDING_CLIENT_ID} |

Set \`MCP_CONFORMANCE_USER_A_TOKEN\`, \`MCP_CONFORMANCE_USER_A_REFRESHED_TOKEN\` and \`MCP_CONFORMANCE_USER_B_TOKEN\` on the harness to use real tokens instead. The two users must share a client_id.

On 2026-07-28 the server also needs the \`${STATE_TOOL}\` tool from the \`input-required-result-request-state\` scenario.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    return isStateless(ctx) ? this.runStateless(ctx) : this.runStateful(ctx);
  }

  private async runStateful(ctx: RunContext): Promise<ConformanceCheck[]> {
    const all = [EVERY_REQUEST, ...SESSION_CHECKS];
    let session: HttpResult;
    const statuses: Record<string, number> = {};
    try {
      session = await openSession(ctx, TOKENS.userA);
      for (const message of [
        initializeMessage(ctx),
        request(2, 'ping'),
        toolsList(3),
        request(4, 'tools/call', { name: STATE_TOOL, arguments: {} }),
        request(5, 'resources/list'),
        request(6, 'prompts/list')
      ]) {
        const { status } = await send(ctx, 'POST', { message });
        statuses[message.method] = status;
      }
    } catch (error) {
      return all.map((def) =>
        untestable(def, `could not reach the server: ${String(error)}`)
      );
    }
    if (!ok(session.status)) {
      return all.map((def) =>
        untestable(
          def,
          `the server must accept user A's token but answered ${session.status}`
        )
      );
    }

    const checks = [
      result(
        EVERY_REQUEST,
        Object.entries(statuses)
          // Past initialize, a server with sessions may complain about the
          // missing session first. That is a rejection, so only being let in
          // counts; server-session-is-not-auth covers requests that do carry one.
          .filter(([method, status]) =>
            session.sessionId && method !== 'initialize'
              ? ok(status)
              : status !== 401
          )
          .map(([m, status]) => `${m} without a token got ${status}, not 401`),
        { statuses }
      )
    ];
    // initialize alone may be open; the rest still separates one user from another.
    if (ok(statuses.initialize) && (await this.isOpen(ctx, session))) {
      return [
        ...checks,
        ...SESSION_CHECKS.map((def) =>
          untestable(
            def,
            'the server does not require a token, so nothing separates one user from another'
          )
        )
      ];
    }

    const sessionId = session.sessionId;
    if (!sessionId) {
      return [
        ...checks,
        ...SESSION_CHECKS.map((def) =>
          skipped(def, 'The server does not assign session IDs.')
        )
      ];
    }

    // Each check gets its own live session: a broken server may end one midway,
    // and being turned away from a dead session proves nothing.
    const steps = [
      [
        SESSION_NO_TOKEN,
        (id: string) => this.expect401(ctx, SESSION_NO_TOKEN, id, 'no token')
      ],
      [
        SESSION_BAD_TOKEN,
        (id: string) =>
          this.expect401(
            ctx,
            SESSION_BAD_TOKEN,
            id,
            'an invalid token',
            UNKNOWN_TOKEN
          )
      ],
      [SESSION_USER_BOUND, (id: string) => this.sessionOfAnotherUser(ctx, id)]
    ] as const;
    let id: string | undefined = sessionId;
    for (const [def, step] of steps) {
      try {
        id ??= (await openSession(ctx, TOKENS.userA)).sessionId;
        const dead = id
          ? await this.ownerCanUse(ctx, id, 10)
          : 'could not open a session for user A';
        checks.push(
          id && !dead ? await step(id) : untestable(def, dead ?? 'no session')
        );
      } catch (error) {
        checks.push(
          untestable(def, `the server stopped answering: ${String(error)}`)
        );
      }
      if (id) {
        await send(ctx, 'DELETE', {
          token: TOKENS.userA,
          sessionId: id
        }).catch(() => {});
      }
      id = undefined;
    }
    return checks;
  }

  private async isOpen(ctx: RunContext, session: HttpResult): Promise<boolean> {
    const { status } = await send(ctx, 'POST', {
      sessionId: session.sessionId,
      message: toolsList(7)
    });
    return ok(status);
  }

  /** The owner's own request, to show the session is alive and usable. */
  private async ownerCanUse(
    ctx: RunContext,
    sessionId: string,
    id: number,
    token = TOKENS.userA
  ): Promise<string | undefined> {
    const r = await send(ctx, 'POST', {
      token,
      sessionId,
      message: toolsList(id)
    });
    return ok(r.status) && !r.rpcError
      ? undefined
      : `tools/list by the session's owner got ${r.status}${r.rpcError ? ' with a JSON-RPC error' : ''}`;
  }

  /** POST, GET and DELETE on a live session must all get 401. */
  private async expect401(
    ctx: RunContext,
    def: CheckDef,
    sessionId: string,
    credential: string,
    token?: string
  ): Promise<ConformanceCheck> {
    const problems: string[] = [];
    const statuses: Record<string, number> = {};
    for (const method of ['POST', 'GET', 'DELETE'] as const) {
      const { status } = await send(ctx, method, {
        token,
        sessionId,
        ...(method === 'POST' ? { message: toolsList(11) } : {})
      });
      statuses[method] = status;
      // 405: the server does not offer this method at all, with or without a token.
      if (status === 401 || (method !== 'POST' && status === 405)) continue;
      problems.push(
        `${method} with a session ID and ${credential} got ${say(status)}, not 401`
      );
    }
    const after = await this.ownerCanUse(ctx, sessionId, 12);
    if (after) problems.push(`the session was lost: ${after}`);
    return result(def, problems, { statuses });
  }

  private async sessionOfAnotherUser(
    ctx: RunContext,
    sessionId: string
  ): Promise<ConformanceCheck> {
    // User B must be a working user, or being turned away proves nothing.
    const own = await openSession(ctx, TOKENS.userB);
    if (!ok(own.status)) {
      return untestable(
        SESSION_USER_BOUND,
        `the server must accept user B's token but answered ${own.status}`
      );
    }
    if (own.sessionId) {
      await send(ctx, 'DELETE', {
        token: TOKENS.userB,
        sessionId: own.sessionId
      }).catch(() => {});
    }
    const problems: string[] = [];
    const statuses: Record<string, number> = {};
    const post = await send(ctx, 'POST', {
      token: TOKENS.userB,
      sessionId,
      message: toolsList(31)
    });
    statuses.POST = post.status;
    if (ok(post.status) && !post.rpcError) {
      problems.push("user B sent a request on user A's session");
    }
    const get = await send(ctx, 'GET', {
      token: TOKENS.userB,
      sessionId
    });
    statuses.GET = get.status;
    if (get.status === NO_ANSWER) {
      problems.push(
        "user B was not turned away from the event stream of user A's session"
      );
    } else if (ok(get.status) && get.isEventStream) {
      problems.push("user B opened the event stream of user A's session");
    }
    // Judge DELETE by its effect: some servers answer 2xx and do nothing.
    const del = await send(ctx, 'DELETE', {
      token: TOKENS.userB,
      sessionId
    });
    statuses.DELETE = del.status;
    if (await this.ownerCanUse(ctx, sessionId, 32)) {
      problems.push("user B ended user A's session");
      return result(SESSION_USER_BOUND, problems, { statuses });
    }

    // Binding to the token itself instead of the user locks people out of their
    // own session when the token is refreshed. The spec has no keyword for
    // that, so it is reported in the details and never graded.
    const refreshed = await this.ownerCanUse(
      ctx,
      sessionId,
      33,
      TOKENS.userARefreshed
    );
    return result(SESSION_USER_BOUND, problems, {
      statuses,
      sessionSurvivesTokenRefresh: refreshed === undefined
    });
  }

  private async runStateless(ctx: RunContext): Promise<ConformanceCheck[]> {
    const all = [EVERY_REQUEST, STATE_USER_BOUND];
    const { serverUrl, specVersion } = ctx;
    let nextId = 1;
    // Raw fetch: a server may answer 401 or 403 with an OAuth error body, which
    // must not reach the wire-schema check that sendStatelessRequest feeds.
    const call: StatelessCall = async (method, params, token) => {
      const id = nextId++;
      const res = await fetch(serverUrl, {
        method: 'POST',
        headers: {
          ...buildStandardHeaders(method, params, { specVersion }),
          ...bearer(token)
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: withRequestMeta(params, specVersion)
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      if (!ok(res.status) || method !== 'tools/call') {
        await res.body?.cancel().catch(() => {});
        return { status: res.status };
      }
      const body = (await readRpcBody(res, id)) as
        | { result?: Record<string, unknown> }
        | undefined;
      return { status: res.status, result: body?.result };
    };

    const statuses: Record<string, number> = {};
    try {
      const control = await call('tools/list', {}, TOKENS.userA);
      if (!ok(control.status)) {
        return all.map((def) =>
          untestable(
            def,
            `the server must accept user A's token but answered ${control.status}`
          )
        );
      }
      const probes: [string, Record<string, unknown>][] = [
        ['server/discover', {}],
        ['tools/list', {}],
        ['tools/call', { name: STATE_TOOL, arguments: {} }],
        ['resources/list', {}],
        ['prompts/list', {}],
        ['subscriptions/listen', { notifications: { toolsListChanged: true } }]
      ];
      for (const [method, params] of probes) {
        const { status } = await call(method, params);
        // A method the server does not offer to user A either says nothing about auth.
        const offered =
          status === 401 ||
          ok(status) ||
          (method !== 'subscriptions/listen' &&
            ok((await call(method, params, TOKENS.userA)).status));
        if (offered) statuses[method] = status;
      }
    } catch (error) {
      return all.map((def) =>
        untestable(def, `could not reach the server: ${String(error)}`)
      );
    }
    const open = Object.entries(statuses).filter(([, s]) => s !== 401);
    const checks = [
      result(
        EVERY_REQUEST,
        open.map(([m, s]) => `${m} without a token got ${s}, not 401`),
        { statuses }
      )
    ];
    if (Object.values(statuses).every(ok)) {
      return [
        ...checks,
        untestable(
          STATE_USER_BOUND,
          'the server does not require a token, so nothing separates one user from another'
        )
      ];
    }

    try {
      checks.push(await this.requestStateOfAnotherUser(call));
    } catch (error) {
      checks.push(
        untestable(
          STATE_USER_BOUND,
          `the server stopped answering: ${String(error)}`
        )
      );
    }
    return checks;
  }

  private async requestStateOfAnotherUser(
    call: StatelessCall
  ): Promise<ConformanceCheck> {
    const mint = async (): Promise<string | undefined> => {
      const r = await call(
        'tools/call',
        { name: STATE_TOOL, arguments: {} },
        TOKENS.userA
      );
      const state = r.result?.requestState;
      return typeof state === 'string' ? state : undefined;
    };
    /** True when the server finished the call instead of rejecting or asking again. */
    const redeem = async (state: string, token: string) => {
      const r = await call(
        'tools/call',
        {
          name: STATE_TOOL,
          arguments: {},
          inputResponses: {
            confirm: { action: 'accept', content: { ok: true } }
          },
          requestState: state
        },
        token
      );
      return {
        status: r.status,
        completed:
          r.result !== undefined &&
          r.result.resultType !== 'input_required' &&
          r.result.isError !== true
      };
    };

    const [forOwner, forOther, forRefreshed] = [
      await mint(),
      await mint(),
      await mint()
    ];
    if (!forOwner || !forOther || !forRefreshed) {
      return untestable(
        STATE_USER_BOUND,
        `the server must implement ${STATE_TOOL} and return requestState from it`
      );
    }
    const owner = await redeem(forOwner, TOKENS.userA);
    const userB = await call('tools/list', {}, TOKENS.userB);
    if (!owner.completed || !ok(userB.status)) {
      return untestable(
        STATE_USER_BOUND,
        owner.completed
          ? `the server must accept user B's token but answered ${userB.status}`
          : `user A could not redeem their own requestState (${owner.status})`
      );
    }
    const stolen = await redeem(forOther, TOKENS.userB);
    const refreshed = await redeem(forRefreshed, TOKENS.userARefreshed);
    return result(
      STATE_USER_BOUND,
      stolen.completed
        ? ["user B completed a call with user A's requestState"]
        : [],
      {
        status: stolen.status,
        requestStateSurvivesTokenRefresh: refreshed.completed
      }
    );
  }
}
