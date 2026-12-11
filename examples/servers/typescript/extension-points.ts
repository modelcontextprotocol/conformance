/** Server half of the SEP-3371 fixture (scenario `sep-3371-server-extension-points`). */
import { once } from 'events';
import type { Response } from 'express';
import {
  seeded,
  type ExtensionFixture,
  type Handler,
  type Payload
} from './extension-points-fixture.js';

export const EXTENSION_POINTS_TOOL = {
  name: 'test_extension_points',
  description: 'Returns the request _meta as the middleware left it',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
};

export function isExtensionPointsMessage({ method, params }: Payload): boolean {
  return method === 'tools/call'
    ? params?.name === EXTENSION_POINTS_TOOL.name
    : ['com.example/echo', 'com.example/event', 'com.example/report'].includes(
        method
      );
}

export async function handleExtensionPointsMessage(
  fixture: ExtensionFixture,
  message: Payload,
  res: Response
): Promise<void> {
  const { id, method } = message;
  if (id === undefined) {
    const event = fixture.notification(method, message.params);
    if (event) fixture.events.push(event);
    res.status(202).end();
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const write = (fields: Payload) =>
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', ...fields })}\n\n`);
  const notify = (name: string, fields: Payload) => {
    const params = fixture.notification(name, seeded(fields));
    if (params) write({ method: name, params });
  };
  const peer =
    message.params._meta['io.modelcontextprotocol/clientCapabilities'];

  const handler: Handler = async ({ params, signal }) => {
    const { text, _meta } = params;
    if (method === 'com.example/report') return fixture.takeReport();
    if (method === 'tools/call') {
      if (params.arguments?.text === 'ask' && !params.requestState)
        return seeded({ resultType: 'input_required', requestState: 'asked' });
      return seeded({
        content: [seeded({ type: 'text', text: JSON.stringify(_meta) })]
      });
    }
    if (text === 'fail')
      throw Object.assign(new Error('failed'), { code: 3371, data: { text } });
    if (text === 'stream') {
      for (const event of ['one', 'suppress', 'two'])
        notify('com.example/event', { text: event });
      notify('notifications/progress', {
        progressToken: _meta.progressToken,
        progress: 1
      });
    }
    if (text === 'hold') {
      notify('com.example/event', { text: 'held' });
      await once(signal!, 'abort');
      fixture.log.push('handler:hold');
    }
    return seeded({
      text,
      receivedText: text,
      receivedMeta: _meta,
      peerSettings: fixture.peerSettings(peer)
    });
  };

  const closed = new AbortController();
  res.on('close', () => closed.abort());
  try {
    const result = await fixture.request(
      { method, params: message.params, peer, signal: closed.signal },
      handler
    );
    write({ id, result: { resultType: 'complete', ...result } });
  } catch (e: any) {
    write({
      id,
      error: { code: e.code ?? -32603, message: e.message, data: e.data }
    });
  }
  res.end();
}
