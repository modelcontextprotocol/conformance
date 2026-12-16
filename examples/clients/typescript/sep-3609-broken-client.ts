#!/usr/bin/env node

/**
 * SEP-3609 negative test client.
 *
 * Speaks the sessionless 2026-07-28 wire (SEP-2575) and sends the standard
 * request headers (SEP-2243), so its requests are well formed in every way
 * but one.
 *
 * BUG: every POST is sent with `Content-Type: text/plain` instead of
 * `application/json`. The http-standard-headers scenario should emit FAILURE
 * for sep-3609-client-content-type against this client, and nothing else.
 */

import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { runAsCli } from './helpers/cliRunner';
import { statelessRequest } from './helpers/mcpSession';

// BUG: replaces the Content-Type of every request with text/plain
const textPlainFetch: FetchLike = (url, init) => {
  const headers = new Headers(init?.headers);
  headers.set('Content-Type', 'text/plain');
  return fetch(url, { ...init, headers });
};

export async function runClient(serverUrl: string): Promise<void> {
  await statelessRequest(serverUrl, 'server/discover', {}, textPlainFetch, {
    'Mcp-Method': 'server/discover'
  });

  const list = await statelessRequest(
    serverUrl,
    'tools/list',
    {},
    textPlainFetch,
    { 'Mcp-Method': 'tools/list' }
  );

  const tool = list?.tools?.[0];
  if (tool) {
    await statelessRequest(
      serverUrl,
      'tools/call',
      { name: tool.name, arguments: {} },
      textPlainFetch,
      { 'Mcp-Method': 'tools/call', 'Mcp-Name': tool.name }
    );
  }
}

runAsCli(runClient, import.meta.url, 'sep-3609-broken-client <server-url>');
