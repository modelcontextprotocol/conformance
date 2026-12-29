/** SEP-3371 (SDK extension points), server role. The checks are in ../extension-points.ts. */
import { randomUUID } from 'crypto';
import { setTimeout as sleep } from 'timers/promises';
import {
  buildStandardHeaders,
  sendStatelessRequest,
  withRequestMeta,
  type RunContext
} from '../../connection';
import {
  DRAFT_SPEC_VERSION,
  type ClientScenario,
  type ConformanceCheck
} from '../../types';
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
  differs,
  extensionPointChecks,
  logged,
  missedLayers,
  seedMeta,
  trace,
  type Payload
} from '../extension-points';

/** The request the tool saw, rebuilt from the `_meta` it returns as JSON text. */
function toolRequest(result: Payload | undefined): Payload | undefined {
  try {
    return { _meta: JSON.parse(String(asPayloads(result?.content)[0].text)) };
  } catch {
    return undefined;
  }
}

export class ServerExtensionPointsScenario implements ClientScenario {
  name = 'sep-3371-server-extension-points';
  readonly source = { introducedIn: DRAFT_SPEC_VERSION } as const;
  description = `Test the SDK's server-side extension points (SEP-3371) with two synthetic extensions.

**Server Implementation Requirements:**

${SHARED_CONTRACT}
- answers a \`tools/call\` that has the argument \`"text": "gate"\` with an \`input_required\` result that has only a \`requestState\`, without calling downstream

**\`com.example/echo\`** is a request handled by \`com.example/outer\`. It takes \`{"text": string}\` and returns the seeded result \`{"text": <text>, "receivedMeta": <the request's _meta>, "receivedText": <text>, "peerSettings": <the client's settings for com.example/outer>}\`. For these values of \`text\`, it first does the following:
- \`fail\`: fails with the JSON-RPC error \`${JSON.stringify(ECHO_ERROR)}\`
- \`stream\`: sends seeded \`com.example/event\` notifications with the \`text\` \`one\`, \`suppress\` and \`two\`, then a seeded \`notifications/progress\` with the request's \`progressToken\` (if the progress helper takes no \`_meta\`, use the generic notification API or seed it from an extra middleware that sees it first)
- \`hold\`: sends a seeded \`com.example/event\` with the \`text\` \`held\` and waits until the request is cancelled. It then appends \`handler:hold\` to \`log\`, from the cleanup mechanism if cancellation unwinds the handler

**\`com.example/report\`** is a request handled by \`com.example/inner\`. It returns \`{"log": [...], "events": [...]}\` and empties both lists.

**\`${TOOL}\`** is a tool that takes \`{"text": string}\`. It returns a seeded result with one seeded text block, whose text is the request's \`_meta\` as JSON. If \`text\` is \`ask\` and the request has no \`requestState\`, it instead returns a seeded \`input_required\` result with a \`requestState\` that the server will accept on the retry.`;

  /** @param waitMs How long `hold` stays open, and how long the server then has to react. */
  constructor(private readonly waitMs = 2000) {}

  async run({
    serverUrl,
    specVersion
  }: RunContext): Promise<ConformanceCheck[]> {
    const declared = { nonce: randomUUID() };
    const withCapabilities = (params: Payload): Payload => ({
      ...params,
      _meta: {
        'io.modelcontextprotocol/clientCapabilities': {
          extensions: { [OUTER]: declared, [INNER]: {} }
        },
        ...asPayload(params._meta)
      }
    });

    const send = async (
      method: string,
      params: Payload = {},
      timeoutMs?: number
    ) => {
      const response = await sendStatelessRequest(
        serverUrl,
        method,
        withCapabilities(params),
        {
          specVersion,
          timeoutMs
        }
      ).catch((error) => ({
        body: { result: undefined, error: { message: String(error) } },
        events: []
      }));
      return {
        result: asPayload(response.body?.result),
        error: asPayload(response.body?.error),
        notified: (name: string) =>
          asPayloads(
            asPayloads(response.events)
              .filter((message) => message.method === name)
              .map((message) => message.params)
          )
      };
    };

    const echo = async (text: string, timeoutMs?: number) => {
      const response = await send(
        ECHO,
        { text, _meta: { ...seedMeta(), progressToken: text } },
        timeoutMs
      );
      const { receivedText, receivedMeta } = response.result ?? {};
      const request = receivedText
        ? { text: receivedText, _meta: receivedMeta }
        : undefined;
      return { ...response, request };
    };

    const callTool = async (text: string, extra?: Payload) => {
      const { result } = await send('tools/call', {
        name: TOOL,
        arguments: { text },
        _meta: seedMeta(),
        ...extra
      });
      return { request: toolRequest(result), result };
    };

    // A notification that is refused shows up as missing from the report.
    const notify = (text: string) =>
      fetch(serverUrl, {
        method: 'POST',
        headers: buildStandardHeaders(EVENT, undefined, { specVersion }),
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: EVENT,
          params: withRequestMeta(
            withCapabilities({ text, _meta: seedMeta() }),
            specVersion
          )
        }),
        signal: AbortSignal.timeout(this.waitMs)
      })
        .then((response) => response.text())
        .catch(() => {});

    const discover = await send('server/discover');
    await send(REPORT); // Discard anything left by an earlier run.

    const echoes = {
      hello: await echo('hello'),
      rewrite: await echo('rewrite'),
      early: await echo('early'),
      fail: await echo('fail'),
      stream: await echo('stream')
    };
    const tool = await callTool('hello');
    const gated = await callTool('gate');
    const asked = await callTool('ask');
    const requestState = asked.result?.requestState;
    const retried =
      typeof requestState === 'string'
        ? await callTool('ask', { requestState })
        : undefined;
    await notify('suppress');
    await notify('hello');
    // The timeout closes the response stream, which cancels the request.
    const hold = await echo('hold', this.waitMs);

    // Notifications and cancellation have no response to wait for, so poll.
    const log: unknown[] = [];
    const clientEvents: Payload[] = [];
    const deadline = Date.now() + this.waitMs;
    while (Date.now() < deadline) {
      const { result } = await send(REPORT);
      if (!result) break;
      log.push(...asList(result.log));
      clientEvents.push(...asPayloads(result.events));
      const settled =
        clientEvents.some(({ text }) => text === 'hello') &&
        log.includes('handler:hold') &&
        !missedLayers('hold', logged(log, 'hold'));
      if (settled) break;
      await sleep(50);
    }

    const [progress] = echoes.stream.notified('notifications/progress');
    return extensionPointChecks({
      extensions: asPayload(
        asPayload(discover.result?.capabilities)?.extensions
      ),
      peerSettings: { declared, read: echoes.hello.result?.peerSettings },
      echo: echoes,
      tool,
      intermediateProblems: [
        differs(
          'resultType from outer-2',
          gated.result?.resultType,
          'input_required'
        ),
        differs(
          'resultType from the tool',
          asked.result?.resultType,
          'input_required'
        ),
        missedLayers('input_required result trace', trace(asked.result)),
        missedLayers('follow-up request trace', trace(retried?.request))
      ],
      clientEvents,
      serverEvents: echoes.stream.notified(EVENT),
      progressLayers: trace(progress),
      progress,
      deliveredWhileOpen:
        hold.notified(EVENT).length > 0 && !hold.result && !hold.error,
      cancelled: log.includes('handler:hold'),
      log
    });
  }
}
