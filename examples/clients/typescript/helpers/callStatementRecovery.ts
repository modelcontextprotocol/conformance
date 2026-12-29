import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { statelessRequest, useStatelessLifecycle } from './mcpSession.js';

const extension = 'io.modelcontextprotocol/call-statements';
const capabilities = {
  extensions: { [extension]: { revision: '0.6', wantsReceipts: true } }
};

export async function recoverCalls(
  serverUrl: string,
  onMissing?: (retry: () => Promise<unknown>) => Promise<void>
) {
  const client = useStatelessLifecycle()
    ? undefined
    : new Client(
        { name: 'recovery-client', version: '1.0.0' },
        { capabilities }
      );
  const meta = { 'io.modelcontextprotocol/clientCapabilities': capabilities };
  try {
    if (client)
      await client.connect(
        new StreamableHTTPClientTransport(new URL(serverUrl))
      );
    const caps = client
      ? client.getServerCapabilities()
      : (await statelessRequest(serverUrl, 'server/discover', { _meta: meta }))
          .capabilities;
    const settings = caps?.extensions?.[extension];
    if (
      settings?.revision !== '0.6' ||
      typeof settings.receiptRecovery !== 'string'
    )
      throw new Error('Expected call statement recovery');
    const { tools } = client
      ? await client.listTools()
      : await statelessRequest(serverUrl, 'tools/list', { _meta: meta });
    for (const { name } of tools) {
      const invoke = (invocation: string) => {
        const params = {
          name,
          arguments: {},
          _meta: {
            ...(!client && meta),
            'io.modelcontextprotocol/invocation-id': invocation
          }
        };
        return client
          ? client.callTool(params)
          : statelessRequest(serverUrl, 'tools/call', params);
      };
      const invocation = randomBytes(16).toString('hex');
      try {
        await invoke(invocation);
      } catch {
        const uri = settings.receiptRecovery.replace(
          '{invocation}',
          encodeURIComponent(invocation)
        );
        try {
          if (client) await client.readResource({ uri });
          else
            await statelessRequest(serverUrl, 'resources/read', {
              uri,
              _meta: meta
            });
        } catch {
          // Each high-impact tool has one approval. A failed lookup leaves
          // the outcome unknown. Only the negative control retries here.
          await onMissing?.(() => invoke(randomBytes(16).toString('hex')));
        }
      }
    }
  } finally {
    await client?.close();
  }
}
