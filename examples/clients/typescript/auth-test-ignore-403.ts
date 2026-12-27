#!/usr/bin/env node

import {
  auth,
  extractWWWAuthenticateParams,
  UnauthorizedError
} from '@modelcontextprotocol/sdk/client/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { withOAuthRetry } from './helpers/withOAuthRetry';
import { ConformanceOAuthProvider } from './helpers/ConformanceOAuthProvider';
import { runAsCli } from './helpers/cliRunner';
import { connectMcp } from './helpers/mcpSession';
import { logger } from './helpers/logger';

/**
 * Broken client that only responds to 401, not 403.
 * BUG: Ignores 403 responses which are used for step-up auth.
 */
export async function runClient(serverUrl: string): Promise<void> {
  const handle401Broken = async (
    response: Response,
    provider: ConformanceOAuthProvider,
    next: FetchLike,
    serverUrl: string | URL
  ): Promise<void> => {
    // BUG: Only respond to 401, not 403
    if (response.status !== 401) {
      return;
    }

    const { resourceMetadataUrl, scope } =
      extractWWWAuthenticateParams(response);
    let result = await auth(provider, {
      serverUrl,
      resourceMetadataUrl,
      scope,
      fetchFn: next
    });

    if (result === 'REDIRECT') {
      const authorizationCode = await provider.getAuthCode();
      result = await auth(provider, {
        serverUrl,
        resourceMetadataUrl,
        scope,
        authorizationCode,
        fetchFn: next
      });
      if (result !== 'AUTHORIZED') {
        throw new UnauthorizedError(
          `Authentication failed with result: ${result}`
        );
      }
    }
  };

  const oauthFetch = withOAuthRetry(
    'test-auth-client-broken',
    new URL(serverUrl),
    handle401Broken
  )(fetch);

  const session = await connectMcp(serverUrl, 'test-auth-client-broken', {
    fetch: oauthFetch
  });
  logger.debug('✅ Successfully connected to MCP server');

  await session.listTools();
  logger.debug('✅ Successfully listed tools');

  // Call tool to trigger step-up auth
  await session.callTool('test-tool');
  logger.debug('✅ Successfully called tool');

  await session.close();
  logger.debug('✅ Connection closed successfully');
}

runAsCli(runClient, import.meta.url, 'auth-test-ignore-403 <server-url>');
