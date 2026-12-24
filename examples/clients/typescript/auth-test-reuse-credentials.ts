/**
 * Negative client for SEP-2352: uses a single provider with no issuer keying,
 * so when PRM authorization_servers changes it presents the previous AS's
 * client_id at the new AS. Expected to trigger
 * sep-2352-no-reuse-on-as-change / sep-2352-reregister-on-as-change FAILURE.
 */
import { withOAuthRetry, handle401 } from './helpers/withOAuthRetry';
import { runAsCli } from './helpers/cliRunner';
import { connectMcp } from './helpers/mcpSession';

export async function runClient(serverUrl: string): Promise<void> {
  const oauthFetch = withOAuthRetry(
    'auth-test-reuse-credentials',
    new URL(serverUrl),
    handle401
  )(fetch);
  const session = await connectMcp(serverUrl, 'auth-test-reuse-credentials', {
    fetch: oauthFetch
  });
  await session.listTools();
  await session.callTool('test-tool');
  await session.close();
}

runAsCli(
  runClient,
  import.meta.url,
  'auth-test-reuse-credentials <server-url>'
);
