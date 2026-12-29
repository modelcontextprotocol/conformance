import { recoverCalls } from './helpers/callStatementRecovery.js';

// Deliberately mistake a failed lookup for permission to repeat the call.
export async function retryAfterFailedRead(serverUrl: string) {
  await recoverCalls(serverUrl, async (retry) => {
    await retry().catch(() => {});
  });
}
