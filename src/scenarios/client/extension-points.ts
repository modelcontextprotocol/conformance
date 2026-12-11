/** SEP-3371 (SDK extension points), client role. The checks are in ../extension-points.ts. */
import { randomUUID } from 'crypto';
import { once } from 'events';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { setTimeout as sleep } from 'timers/promises';
import express, { type Request, type Response } from 'express';
import {
  validateStatelessRequest,
  withRequiredResultFields,
  type ScenarioContext
} from '../../mock-server';
import {
  DRAFT_SPEC_VERSION,
  protocolVersionFor,
  type ConformanceCheck,
  type Scenario,
  type ScenarioUrls,
  type SpecVersion
} from '../../types';
import { validateWireMessage } from '../../validation/wire-schema';
import {
  ECHO,
  ECHO_ERROR,
  EVENT,
  INNER,
  OUTER,
  REPORT,
  SHARED_CONTRACT,
  TOOL,
  asList,
  asPayload,
  asPayloads,
  extensionPointChecks,
  logged,
  missedLayers,
  seedMeta,
  trace,
  type Exchange,
  type Payload
} from '../extension-points';

function newRun() {
  return {
    declared: { nonce: randomUUID() },
    extensions: undefined as Payload | undefined,
    /** Request params as they arrived, by step. */
    requests: new Map<string, Payload>(),
    events: [] as Payload[],
    /** Settles when the `hold` request ends; unset while none is open. */
    holding: undefined as Promise<boolean> | undefined,
    deliveredWhileOpen: false,
    cancelled: false,
    report: {} as Payload
  };
}

export class ClientExtensionPointsScenario implements Scenario {
  name = 'sep-3371-client-extension-points';
  readonly source = { introducedIn: DRAFT_SPEC_VERSION } as const;
  description = `Test the SDK's client-side extension points (SEP-3371) with two synthetic extensions.

**Client Implementation Requirements:**

${SHARED_CONTRACT}

SDKs often consume \`notifications/progress\` and \`input_required\` results themselves, so every layer also appends \`<layer>:progress\` or \`<layer>:input_required\` to \`log\` when it sees one.

**Steps.** Call \`server/discover\`, then send the following. Params in steps 1 to 4 are seeded. Carry on after a step that fails.

1. \`com.example/echo\` requests with \`{"text": ...}\` set to \`hello\`, \`rewrite\`, \`early\`, \`fail\` and \`stream\`, asking for progress on \`stream\`. The result is \`{"text": string}\`. Store \`{"result": <result, including _meta>}\` or \`{"error": {"code": ..., "data": ...}}\` in \`outcomes[<text>]\`.
2. \`tools/call\` for \`${TOOL}\` with the arguments \`{"text": "hello"}\`, stored in \`outcomes["tool"]\`. Then again with \`{"text": "ask"}\`, retrying after its \`input_required\` result. If the SDK retries inside its middleware, turn that off and retry by hand, with seeded params.
3. \`com.example/event\` notifications with \`{"text": ...}\` set to \`suppress\` and \`hello\`.
4. \`com.example/echo\` with \`hold\`. If the event \`held\` reaches its handler while that request is open, send \`com.example/echo\` with \`ack\`, wait for its result, and then cancel \`hold\`.
5. A \`com.example/report\` request with \`{"outcomes": {...}, "log": [...], "events": [...], "peerSettings": <the server's settings for com.example/outer, as that extension reads them>}\`, once \`hold\` has ended and its layers have cleaned up (a short pause is fine). Wait for its empty result.`;

  private server?: Server;
  private run = newRun();

  /** @param waitMs How long `hold` stays open for the client to cancel it. */
  constructor(private readonly waitMs = 5000) {}

  async start({ specVersion }: ScenarioContext): Promise<ScenarioUrls> {
    this.run = newRun();
    // ctx.createServer() only answers with JSON, and this scenario needs streams.
    const app = express();
    app.post('/mcp', express.json(), (req, res) =>
      this.handle(req, res, specVersion)
    );
    app.all('/mcp', (_req, res) => res.status(405).end());
    this.server = app.listen(0);
    await once(this.server, 'listening');
    const { port } = this.server.address() as AddressInfo;
    return { serverUrl: `http://localhost:${port}/mcp` };
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  private async handle(
    req: Request,
    res: Response,
    specVersion: SpecVersion
  ): Promise<unknown> {
    const run = this.run;
    const body = asPayload(req.body) ?? {};
    validateWireMessage(specVersion, body, {
      origin: 'implementation',
      context: `client message '${body.method}'`
    });
    if (body.id === undefined) {
      if (body.method === EVENT) run.events.push(asPayload(body.params) ?? {});
      return res.status(202).end();
    }

    const validated = validateStatelessRequest(
      req,
      { tools: {}, extensions: { [OUTER]: run.declared, [INNER]: {} } },
      [protocolVersionFor(specVersion)]
    );
    if (validated.kind !== 'route') {
      return res.status(validated.status).json(validated.body);
    }
    const { id, method, params } = validated;
    run.extensions ??= asPayload(
      asPayload(
        asPayload(params._meta)?.['io.modelcontextprotocol/clientCapabilities']
      )?.extensions
    );

    const write = (fields: Payload) => {
      const message = { jsonrpc: '2.0', ...fields };
      validateWireMessage(specVersion, message, {
        origin: 'harness',
        context: `SSE event during '${method}'`,
        requestMethod: 'id' in fields ? method : undefined
      });
      if (!res.headersSent)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    };
    const respond = (result: Payload) => {
      write({ id, result: withRequiredResultFields(method, result) });
      res.end();
    };
    const notify = (name: string, fields: Payload) =>
      write({ method: name, params: { ...fields, _meta: seedMeta() } });

    switch (method) {
      case ECHO: {
        const text = String(params.text);
        run.requests.set(text.replace(/!+$/, ''), params);
        if (text === 'fail') {
          write({ id, error: ECHO_ERROR });
          return res.end();
        }
        if (text === 'stream') {
          // Spaced out, so an SDK that dispatches concurrently still sees them in order.
          for (const event of ['one', 'suppress', 'two']) {
            notify(EVENT, { text: event });
            await sleep(100);
          }
          const progressToken = asPayload(params._meta)?.progressToken;
          if (progressToken !== undefined) {
            notify('notifications/progress', { progressToken, progress: 1 });
            await sleep(100);
          }
        }
        if (text === 'ack' && run.holding) run.deliveredWhileOpen = true;
        if (text === 'hold') {
          run.holding = once(res, 'close', {
            signal: AbortSignal.timeout(this.waitMs)
          }).then(
            () => true,
            () => false
          );
          notify(EVENT, { text: 'held' });
          run.cancelled = await run.holding;
          run.holding = undefined;
          if (run.cancelled) return;
        }
        return respond({ text, _meta: seedMeta() });
      }
      case 'tools/list':
        return respond({
          tools: [
            {
              name: TOOL,
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' } }
              }
            }
          ]
        });
      case 'tools/call': {
        const ask = asPayload(params.arguments)?.text === 'ask';
        if (ask && params.requestState === undefined) {
          return respond({
            resultType: 'input_required',
            requestState: 'asked',
            _meta: seedMeta()
          });
        }
        run.requests.set(ask ? 'follow-up' : 'tool', params);
        return respond({
          content: [{ type: 'text', text: 'done', _meta: seedMeta() }],
          _meta: seedMeta()
        });
      }
      case REPORT:
        run.report = params;
        // Keep the client alive, so that its exit is not mistaken for a cancellation.
        await run.holding;
        return respond({});
      default:
        return res.status(404).json({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` }
        });
    }
  }

  getChecks(): ConformanceCheck[] {
    const { report, requests, ...run } = this.run;
    const log = asList(report.log);
    const exchange = (step: string): Exchange => {
      const outcome = asPayload(asPayload(report.outcomes)?.[step]);
      return {
        request: requests.get(step),
        result: asPayload(outcome?.result),
        error: asPayload(outcome?.error)
      };
    };

    return extensionPointChecks({
      extensions: run.extensions,
      peerSettings: { declared: run.declared, read: report.peerSettings },
      echo: {
        hello: exchange('hello'),
        rewrite: exchange('rewrite'),
        early: exchange('early'),
        fail: exchange('fail'),
        stream: exchange('stream')
      },
      tool: exchange('tool'),
      intermediateProblems: [
        missedLayers(
          'layers that saw input_required',
          logged(log, 'input_required')
        ),
        missedLayers(
          'follow-up request trace',
          trace(requests.get('follow-up'))
        )
      ],
      clientEvents: run.events,
      serverEvents: asPayloads(report.events).filter(
        ({ text }) => text !== 'held'
      ),
      progressLayers: logged(log, 'progress'),
      deliveredWhileOpen: run.deliveredWhileOpen,
      cancelled: run.cancelled,
      log
    });
  }
}
