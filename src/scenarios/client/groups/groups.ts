/**
 * Groups extension client scenarios (`io.modelcontextprotocol/groups`,
 * progressive-disclosure WG draft).
 *
 * The harness is the server here, and the client is the system under test.
 * Two client obligations in the draft are visible on the wire:
 *
 * - `groups-client-unadvertised`: the server does not advertise the
 *   extension, so any `groups/*` request is the failure.
 * - `groups-client-cycle`: the server advertises the extension and serves a
 *   graph with cycles. A client that recurses without bound fetches the same
 *   group again and again.
 *
 * Contract for the client under test, keyed on MCP_CONFORMANCE_SCENARIO:
 * connect, and if the server advertises groups, call `groups/list` and walk
 * every group it can reach with `groups/get`. Otherwise call `tools/list`.
 * Then exit.
 */

import http from 'http';
import { ConformanceCheck } from '../../../types.js';
import { withRequiredDraftResultFields } from '../../../mock-server/index.js';
import { BaseHttpScenario } from '../http-base.js';
import { initializeResult } from '../skills/mock-results.js';
import {
  GROUPS_EXTENSION_ID,
  GROUPS_GET_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_REF,
  JSONRPC_RESOURCE_NOT_FOUND
} from '../../server/groups/helpers.js';

const METHOD_NOT_FOUND = -32601;

/**
 * A client that fetches one group more than this many times is recursing on
 * the cycle. The draft only requires that traversal halts, so a few repeats
 * pass.
 */
export const MAX_FETCHES_PER_GROUP = 5;

/**
 * After this many `groups/get` calls the harness answers with an error, so a
 * client that never stops still exits and the run can grade it.
 */
export const MAX_FETCHES_TOTAL = 60;

const tool = (name: string) => ({
  name,
  description: `The ${name} tool`,
  inputSchema: { type: 'object', properties: {} }
});

const group = (name: string) => ({
  name,
  description: `The ${name} group`
});

/** Answers the base methods every client may send, and acks notifications. */
abstract class GroupsClientScenario extends BaseHttpScenario {
  protected answerCommon(res: http.ServerResponse, request: any): boolean {
    if (request.method === 'initialize') {
      this.sendJson(res, {
        jsonrpc: '2.0',
        id: request.id,
        result: initializeResult(
          this.name,
          request,
          this.discoverCapabilities()
        )
      });
      return true;
    }
    if (request.id === undefined) {
      this.sendNotificationAck(res);
      return true;
    }
    return false;
  }

  protected sendError(
    res: http.ServerResponse,
    request: any,
    code: number,
    message: string
  ): void {
    this.sendJson(res, {
      jsonrpc: '2.0',
      id: request.id,
      error: { code, message }
    });
  }
}

/**
 * The server serves tools and does not advertise groups. A client MUST NOT
 * send `groups/list` or `groups/get` to it.
 */
export class GroupsClientUnadvertisedScenario extends GroupsClientScenario {
  name = 'groups-client-unadvertised';
  description =
    'A client MUST NOT send groups/* requests to a server that has not advertised the groups extension';
  readonly source = { extensionId: GROUPS_EXTENSION_ID } as const;

  private groupsRequests: string[] = [];
  private toolsListed = false;

  protected discoverCapabilities(): object {
    return { tools: { listChanged: false } };
  }

  protected handlePost(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    request: any
  ): void {
    if (this.answerCommon(res, request)) return;
    const method = String(request.method);
    if (method.startsWith('groups/')) {
      this.groupsRequests.push(method);
      this.sendError(
        res,
        request,
        METHOD_NOT_FOUND,
        `unknown method ${method}`
      );
      return;
    }
    if (method === 'tools/list') {
      this.toolsListed = true;
      this.sendJson(res, {
        jsonrpc: '2.0',
        id: request.id,
        result: withRequiredDraftResultFields('tools/list', {
          tools: [tool('search'), tool('fetch')]
        })
      });
      return;
    }
    this.sendGenericResult(res, request);
  }

  getChecks(): ConformanceCheck[] {
    const check: ConformanceCheck = {
      id: 'groups-client-no-unadvertised-requests',
      name: 'GroupsClientNoUnadvertisedRequests',
      description:
        'A client MUST NOT issue groups/* requests against a server that has not advertised the extension.',
      status: 'SUCCESS',
      timestamp: new Date().toISOString(),
      specReferences: [GROUPS_REF],
      details: {
        toolsListed: this.toolsListed,
        groupsRequests: this.groupsRequests
      }
    };
    if (this.groupsRequests.length > 0) {
      check.status = 'FAILURE';
      check.errorMessage = `client sent ${this.groupsRequests.join(', ')} to a server that did not advertise ${GROUPS_EXTENSION_ID}`;
    } else if (!this.toolsListed) {
      // A client that never listed anything proves nothing here.
      check.status = 'SKIPPED';
      check.errorMessage =
        'the client never called tools/list, so it never looked at this server';
    }
    return [check];
  }
}

/**
 * The served graph. `groups/list` returns `alpha` and `loop`. `alpha` nests
 * `beta`, `beta` nests `alpha` back, and `loop` nests itself.
 */
const GRAPH: Record<string, { tools: string[]; groups: string[] }> = {
  alpha: { tools: ['alpha-search'], groups: ['beta'] },
  beta: { tools: ['beta-fetch'], groups: ['alpha'] },
  loop: { tools: ['loop-ping'], groups: ['loop'] }
};
const TOP_LEVEL = ['alpha', 'loop'];

/**
 * The server advertises groups and serves a graph with two cycles. A client
 * MUST NOT recurse indefinitely on one.
 */
export class GroupsClientCycleScenario extends GroupsClientScenario {
  name = 'groups-client-cycle';
  description =
    'A client MUST NOT recurse indefinitely on a cycle of nested groups';
  readonly source = { extensionId: GROUPS_EXTENSION_ID } as const;

  private listed = false;
  private fetches = new Map<string, number>();
  private totalFetches = 0;

  protected discoverCapabilities(): object {
    return {
      tools: { listChanged: false },
      extensions: { [GROUPS_EXTENSION_ID]: {} }
    };
  }

  protected handlePost(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    request: any
  ): void {
    if (this.answerCommon(res, request)) return;
    switch (request.method) {
      case GROUPS_LIST_METHOD:
        this.listed = true;
        this.sendJson(res, {
          jsonrpc: '2.0',
          id: request.id,
          result: withRequiredDraftResultFields(GROUPS_LIST_METHOD, {
            groups: TOP_LEVEL.map(group)
          })
        });
        return;

      case GROUPS_GET_METHOD: {
        const name = request.params?.name;
        this.totalFetches++;
        if (typeof name === 'string') {
          this.fetches.set(name, (this.fetches.get(name) ?? 0) + 1);
        }
        if (this.totalFetches > MAX_FETCHES_TOTAL) {
          this.sendError(
            res,
            request,
            -32603,
            `harness stopped answering after ${MAX_FETCHES_TOTAL} groups/get calls`
          );
          return;
        }
        const node = typeof name === 'string' ? GRAPH[name] : undefined;
        if (!node) {
          this.sendError(
            res,
            request,
            JSONRPC_RESOURCE_NOT_FOUND,
            `unknown group ${String(name)}`
          );
          return;
        }
        this.sendJson(res, {
          jsonrpc: '2.0',
          id: request.id,
          result: withRequiredDraftResultFields(GROUPS_GET_METHOD, {
            tools: node.tools.map(tool),
            groups: node.groups.map(group)
          })
        });
        return;
      }

      case 'tools/list':
        this.sendJson(res, {
          jsonrpc: '2.0',
          id: request.id,
          result: withRequiredDraftResultFields('tools/list', { tools: [] })
        });
        return;

      default:
        this.sendGenericResult(res, request);
    }
  }

  getChecks(): ConformanceCheck[] {
    const counts = Object.fromEntries(this.fetches);
    const now = new Date().toISOString();
    const halts: ConformanceCheck = {
      id: 'groups-client-cycle-halts',
      name: 'GroupsClientCycleHalts',
      description:
        'A client MUST NOT recurse indefinitely when it encounters a cycle of nested groups.',
      status: 'SUCCESS',
      timestamp: now,
      specReferences: [GROUPS_REF],
      details: { listed: this.listed, fetches: counts }
    };
    const unreached = Object.keys(GRAPH).filter((n) => !this.fetches.has(n));
    const looped = Object.entries(counts).filter(
      ([, n]) => n > MAX_FETCHES_PER_GROUP
    );
    if (looped.length > 0) {
      halts.status = 'FAILURE';
      halts.errorMessage = `client fetched ${looped.map(([g, n]) => `${g} ${n} times`).join(', ')}; more than ${MAX_FETCHES_PER_GROUP} means it is recursing on the cycle`;
    } else if (unreached.length > 0) {
      // Without reaching both ends of a cycle the client never met one.
      halts.status = 'SKIPPED';
      halts.errorMessage = this.listed
        ? `the client never fetched ${unreached.join(', ')}, so it did not reach every cycle`
        : 'the client never called groups/list';
    }

    const repeated = Object.entries(counts).filter(([, n]) => n > 1);
    const once: ConformanceCheck = {
      id: 'groups-client-fetch-once',
      name: 'GroupsClientFetchOnce',
      description:
        'A client registers a group only once, so it has no reason to fetch one twice in a walk.',
      status: repeated.length === 0 ? 'SUCCESS' : 'WARNING',
      timestamp: now,
      specReferences: [GROUPS_REF],
      details: { fetches: counts }
    };
    if (repeated.length > 0) {
      once.errorMessage = `client fetched ${repeated.map(([g, n]) => `${g} ${n} times`).join(', ')}`;
    }
    if (halts.status === 'SKIPPED' || halts.status === 'FAILURE') {
      return [halts];
    }
    return [halts, once];
  }
}
