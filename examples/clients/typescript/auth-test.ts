#!/usr/bin/env node

import { withOAuthRetry, handle401 } from './helpers/withOAuthRetry';
import { runAsCli } from './helpers/cliRunner';
import { connectMcp } from './helpers/mcpSession';
import { logger } from './helpers/logger';

/**
 * Fixed client metadata URL for CIMD conformance tests.
 * When server supports client_id_metadata_document_supported, this URL
 * will be used as the client_id instead of doing dynamic registration.
 */
const CIMD_CLIENT_METADATA_URL =
  'https://conformance-test.local/client-metadata.json';

/**
 * Well-behaved auth client that follows all OAuth protocols correctly.
 */
export async function runClient(serverUrl: string): Promise<void> {
  const oauthFetch = withOAuthRetry(
    'test-auth-client',
    new URL(serverUrl),
    handle401,
    CIMD_CLIENT_METADATA_URL
  )(fetch);

  const session = await connectMcp(serverUrl, 'test-auth-client', {
    fetch: oauthFetch
  });
  logger.debug('✅ Successfully connected to MCP server');

  await session.listTools();
  logger.debug('✅ Successfully listed tools');

  await session.callTool('test-tool');
  logger.debug('✅ Successfully called tool');

  await session.close();
  logger.debug('✅ Connection closed successfully');
}

runAsCli(runClient, import.meta.url, 'auth-test <server-url>');
