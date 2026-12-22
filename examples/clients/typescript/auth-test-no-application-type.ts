/**
 * Negative client for SEP-837: registers via DCR WITHOUT application_type.
 * Expected to trigger sep-837-application-type-present = FAILURE.
 */
import {
  withOAuthRetryWithProvider,
  handle401
} from './helpers/withOAuthRetry';
import { ConformanceOAuthProvider } from './helpers/ConformanceOAuthProvider';
import { runAsCli } from './helpers/cliRunner';
import { connectMcp } from './helpers/mcpSession';

export async function runClient(serverUrl: string): Promise<void> {
  const provider = new ConformanceOAuthProvider(
    'http://localhost:3000/callback',
    {
      client_name: 'auth-test-no-application-type',
      redirect_uris: ['http://localhost:3000/callback']
      // application_type intentionally omitted
    }
  );
  const oauthFetch = withOAuthRetryWithProvider(
    provider,
    new URL(serverUrl),
    handle401
  )(fetch);
  const session = await connectMcp(serverUrl, 'auth-test-no-application-type', {
    fetch: oauthFetch
  });
  await session.listTools();
  await session.close();
}

runAsCli(
  runClient,
  import.meta.url,
  'auth-test-no-application-type <server-url>'
);
