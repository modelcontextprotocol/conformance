/**
 * Events client, `x-mcp-header` subscription arguments
 * (modelcontextprotocol/conformance#636).
 *
 * The harness lists three poll-mode types beyond the two every scenario
 * serves, and passes the client an argument value for each in
 * `context.eventArguments`:
 *
 * - `conformance.region` annotates `region` as `Region`. Every poll the
 *   client sends for it carries `Mcp-Param-Region`.
 * - `conformance.badheader` annotates `zone` with a header name that is not
 *   an HTTP token, so the client leaves the type out and never polls it.
 * - `conformance.tenant` annotates `tenant` as `Tenant`. Its first poll is
 *   refused with `HeaderMismatch` and the listing then says `Tenant-Id`, as if
 *   the server's schema changed between the client's list and its poll. The
 *   client lists again and polls with `Mcp-Param-Tenant-Id`.
 *
 * `Mcp-Param-*` is a 2026-07-28 Streamable HTTP header, so on the legacy
 * lifecycle every row skips and the server refuses nothing.
 */

import http from 'http';
import { HEADER_MISMATCH } from '../../../spec-types/2026-07-28.js';
import { ConformanceCheck } from '../../../types.js';
import {
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD
} from '../../server/events/helpers.js';
import {
  EventsClientScenarioBase,
  clientUntestable,
  eventsCheck,
  graded
} from './helpers.js';

const REGION_TYPE = 'conformance.region';
const BAD_HEADER_TYPE = 'conformance.badheader';
const TENANT_TYPE = 'conformance.tenant';

const REGION = 'us-west1';
const TENANT = 'acme';

const SET_ID = 'sep-3415-client-mcp-param-set';
const SET_DESC =
  'Clients that use the Streamable HTTP transport MUST support the annotation. When `events/poll`, `events/stream`, `events/subscribe` (including each refresh) or `events/unsubscribe` is sent over that transport, the client MUST set an `Mcp-Param-{Name}` header for each annotated property that has a value in `params.arguments`, encoded as the transport describes.';
const EXCLUDE_ID = 'sep-3415-client-mcp-param-invalid-excluded';
const EXCLUDE_DESC =
  'A client MUST exclude an event type whose annotations violate them from the result of `events/list`, and SHOULD log a warning.';
const RETRY_ID = 'sep-3415-client-mcp-param-relist-on-mismatch';
const RETRY_DESC =
  'A client that receives this error SHOULD call `events/list` again and retry with the headers the current `inputSchema` calls for.';

function annotated(
  name: string,
  property: string,
  header: string,
  description: string
): object {
  return {
    name,
    description,
    delivery: ['poll'],
    inputSchema: {
      type: 'object',
      properties: { [property]: { type: 'string', 'x-mcp-header': header } }
    }
  };
}

export class EventsClientMcpParamScenario extends EventsClientScenarioBase {
  name = 'events-client-mcp-param';
  description =
    'Events client, x-mcp-header arguments: sets Mcp-Param headers, leaves out a type with an invalid annotation, and re-lists after HeaderMismatch.';
  protected durationMs = 4000;
  protected mode = 'poll' as const;

  /** When the first `conformance.tenant` poll was refused. */
  private mismatchAt: number | undefined;

  async start(ctx: Parameters<EventsClientScenarioBase['start']>[0]) {
    this.mismatchAt = undefined;
    const urls = await super.start(ctx);
    return {
      ...urls,
      context: {
        ...urls.context,
        eventArguments: {
          [REGION_TYPE]: { region: REGION },
          [BAD_HEADER_TYPE]: { zone: 'z1' },
          [TENANT_TYPE]: { tenant: TENANT }
        }
      }
    };
  }

  protected extraDescriptors(): object[] {
    return [
      annotated(
        REGION_TYPE,
        'region',
        'Region',
        'Routes on its region argument.'
      ),
      annotated(
        BAD_HEADER_TYPE,
        'zone',
        'Bad Zone',
        'Its annotation is not an HTTP token, so clients must leave it out.'
      ),
      annotated(
        TENANT_TYPE,
        'tenant',
        this.mismatchAt === undefined ? 'Tenant' : 'Tenant-Id',
        'Its header name changes after the first poll.'
      )
    ];
  }

  protected handleEvents(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    request: any
  ): boolean {
    if (request.method !== EVENTS_POLL_METHOD) return false;
    if (
      request.params?.name === TENANT_TYPE &&
      this.mismatchAt === undefined &&
      this.stateless()
    ) {
      this.mismatchAt = Date.now();
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'mcp-session-id': this.sessionId
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: HEADER_MISMATCH,
            message: 'Mcp-Param-Tenant-Id does not match params.arguments'
          }
        })
      );
      return true;
    }
    this.sendJson(res, {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        resultType: 'complete',
        events: [],
        cursor: null,
        hasMore: false,
        nextPollMs: 1000
      }
    });
    return true;
  }

  getChecks(): ConformanceCheck[] {
    if (!this.stateless()) {
      const reason =
        'The client used the legacy lifecycle; `Mcp-Param-*` is a 2026-07-28 Streamable HTTP header.';
      return [SET_ID, EXCLUDE_ID, RETRY_ID].map((id) =>
        eventsCheck(id, id, 'SKIPPED', { errorMessage: reason })
      );
    }
    return [this.setCheck(), this.excludeCheck(), this.retryCheck()];
  }

  private setCheck(): ConformanceCheck {
    const polls = this.requestsFor(EVENTS_POLL_METHOD, REGION_TYPE);
    if (polls.length === 0) {
      return clientUntestable(
        SET_ID,
        SET_DESC,
        `the client never polled ${REGION_TYPE}`,
        'FAILURE'
      );
    }
    const wrong = polls.filter(
      (r) => r.mcpParams['mcp-param-region'] !== REGION
    );
    return graded(
      SET_ID,
      SET_DESC,
      wrong.length === 0,
      'FAILURE',
      `${wrong.length} of ${polls.length} poll(s) for ${REGION_TYPE} did not carry \`Mcp-Param-Region: ${REGION}\`; the first sent ${JSON.stringify(wrong[0]?.mcpParams)}.`,
      { polls: polls.length }
    );
  }

  private excludeCheck(): ConformanceCheck {
    if (this.requestsFor(EVENTS_POLL_METHOD, REGION_TYPE).length === 0) {
      return clientUntestable(
        EXCLUDE_ID,
        EXCLUDE_DESC,
        `the client polled none of the listed types, so leaving out ${BAD_HEADER_TYPE} shows nothing`,
        'FAILURE'
      );
    }
    const touched = this.requests.filter(
      (r) => r.method.startsWith('events/') && r.params.name === BAD_HEADER_TYPE
    );
    return graded(
      EXCLUDE_ID,
      EXCLUDE_DESC,
      touched.length === 0,
      'FAILURE',
      `${BAD_HEADER_TYPE} annotates \`zone\` as "Bad Zone", which is not an HTTP token, and the client sent ${touched.length} request(s) for it: ${touched.map((r) => `\`${r.method}\``).join(', ')}.`
    );
  }

  private retryCheck(): ConformanceCheck {
    const at = this.mismatchAt;
    if (at === undefined) {
      return clientUntestable(
        RETRY_ID,
        RETRY_DESC,
        `the client never polled ${TENANT_TYPE}, so no \`HeaderMismatch\` was sent`,
        'WARNING'
      );
    }
    const relisted = this.requests.find(
      (r) => r.method === EVENTS_LIST_METHOD && r.at >= at
    );
    const retried = this.requestsFor(EVENTS_POLL_METHOD, TENANT_TYPE).filter(
      (r) => relisted !== undefined && r.at >= relisted.at
    );
    const ok = retried.some(
      (r) => r.mcpParams['mcp-param-tenant-id'] === TENANT
    );
    return graded(
      RETRY_ID,
      RETRY_DESC,
      ok,
      'WARNING',
      relisted === undefined
        ? `After \`HeaderMismatch\` on ${TENANT_TYPE}, the client did not call \`events/list\` again.`
        : `After \`HeaderMismatch\` and a new \`events/list\` naming \`Tenant-Id\`, the client sent ${retried.length} poll(s) for ${TENANT_TYPE}, none with \`Mcp-Param-Tenant-Id: ${TENANT}\`.`
    );
  }
}
