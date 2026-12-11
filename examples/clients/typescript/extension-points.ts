/** Client half of the SEP-3371 fixture (scenario `sep-3371-client-extension-points`). */
import { EventSourceParserStream } from 'eventsource-parser/stream';
import {
  buildStandardHeaders,
  withRequestMeta
} from '../../../src/connection/stateless.js';
import { DRAFT_SPEC_VERSION } from '../../../src/types.js';
import {
  ExtensionFixture,
  seeded,
  type Call,
  type Handler,
  type Payload
} from '../../servers/typescript/extension-points-fixture.js';

export async function runClient(
  serverUrl: string,
  fixture = new ExtensionFixture()
): Promise<void> {
  let nextId = 1;
  let onHeld = () => {};

  const post = ({ method, params, signal }: Call, id?: number) =>
    fetch(serverUrl, {
      method: 'POST',
      headers: buildStandardHeaders(method, params, {
        specVersion: DRAFT_SPEC_VERSION
      }),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: withRequestMeta(
          {
            ...params,
            _meta: {
              ...params._meta,
              'io.modelcontextprotocol/clientCapabilities': {
                extensions: fixture.extensions
              }
            }
          },
          DRAFT_SPEC_VERSION
        )
      }),
      signal
    });

  const send: Handler = async (call) => {
    const response = await post(call, nextId++);
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
      return (await response.json()).result;
    }
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream())
      .getReader();
    for (;;) {
      const { value } = await reader.read();
      if (!value) throw new Error(`${call.method} ended without a response`);
      const { result, error, method, params } = JSON.parse(value.data);
      if (result) return result;
      if (error) throw Object.assign(new Error(error.message), error);
      const event = fixture.notification(method, params);
      if (event && method === 'com.example/event') {
        fixture.events.push(event);
        if (event.text === 'held') onHeld();
      }
    }
  };

  const { capabilities: peer } = await send({
    method: 'server/discover',
    params: {}
  });
  const request = (method: string, params: Payload, signal?: AbortSignal) =>
    fixture
      .request({ method, params: seeded(params), peer, signal }, send)
      .then<Payload, Payload>(
        (result) => ({ result }),
        ({ code, data }) => ({ error: { code, data } })
      );
  const callTool = (text: string, requestState?: string) =>
    request('tools/call', {
      name: 'test_extension_points',
      arguments: { text },
      requestState
    });

  const outcomes: Payload = {};
  for (const text of ['hello', 'rewrite', 'early', 'fail', 'stream']) {
    outcomes[text] = await request('com.example/echo', {
      text,
      _meta: { progressToken: text }
    });
  }

  outcomes.tool = await callTool('hello');
  const asked = await callTool('ask');
  await callTool('ask', asked.result?.requestState);

  for (const text of ['suppress', 'hello']) {
    const method = 'com.example/event';
    const params = fixture.notification(method, seeded({ text }));
    if (params) await post({ method, params });
  }

  const hold = new AbortController();
  onHeld = () =>
    void request('com.example/echo', { text: 'ack' }).then(() => hold.abort());
  await request('com.example/echo', { text: 'hold' }, hold.signal);

  await send({
    method: 'com.example/report',
    params: {
      outcomes,
      peerSettings: fixture.peerSettings(peer),
      ...fixture.takeReport()
    }
  });
}
