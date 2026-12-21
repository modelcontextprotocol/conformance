import { vi } from 'vitest';
import { startCallbackServer } from './createCallbackServer';

/**
 * Stand in for the user's browser: capture each authorization request the
 * scenario prints and answer the callback with whatever `respond` returns.
 * The calling test file must mock createCallbackServer itself.
 */
export function mockBrowser(
  authorizationEndpointPrefix: string,
  respond: (authorizationRequest: string) => string | Promise<string>
) {
  const printed: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => {
    if (
      typeof msg === 'string' &&
      msg.startsWith(authorizationEndpointPrefix)
    ) {
      printed.push(msg);
    }
  });
  vi.mocked(startCallbackServer).mockImplementation(() => ({
    waitForCallback: vi.fn().mockImplementation(async () => {
      const authorizationRequest = printed[printed.length - 1];
      if (!authorizationRequest) {
        throw new Error('no authorization request was printed');
      }
      return respond(authorizationRequest);
    }),
    close: vi.fn()
  }));
}
