#!/usr/bin/env node

/**
 * Broken client for client-request-timeout: it has no request timeout, so it
 * never cancels the hung call and only returns when the server gives up.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { statelessRequest, useStatelessLifecycle } from './helpers/mcpSession';
import { runAsCli } from './helpers/cliRunner';

export async function runClient(serverUrl: string): Promise<void> {
  if (useStatelessLifecycle()) {
    await statelessRequest(serverUrl, 'tools/call', {
      name: 'test_hung_tool',
      arguments: {}
    }).catch(() => {});
    return;
  }
  const client = new Client(
    { name: 'no-cancel-client', version: '1.0.0' },
    { capabilities: {} }
  );
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl));
  await client.connect(transport);
  // Timeout far beyond the scenario's deadline: the SDK never cancels.
  await client
    .callTool({ name: 'test_hung_tool', arguments: {} }, undefined, {
      timeout: 600_000
    })
    .catch(() => {});
  await transport.close();
}

runAsCli(runClient, import.meta.url, 'request-timeout-no-cancel <server-url>');
