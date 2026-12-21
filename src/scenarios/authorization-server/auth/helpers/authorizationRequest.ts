/**
 * Authorization request plumbing for authorization server scenarios: building
 * the request, and waiting for the authorization server to redirect the user
 * agent back to the redirect_uri.
 */
import { randomBytes } from 'crypto';
import { AuthorizationServerOptions } from '../../../../schemas';
import { startCallbackServer } from './createCallbackServer';

export const REDIRECT_URI_ORIGIN = 'http://127.0.0.1';
export const REDIRECT_URI_PATH = '/callback';

/** An authorization request together with state parameter. */
export interface AuthorizationRequest {
  url: string;
  state: string;
}

export interface PkceParams {
  code_challenge?: string;
  code_challenge_method?: string;
}

export function redirectUri(options: AuthorizationServerOptions): string {
  return `${REDIRECT_URI_ORIGIN}:${options.port}${REDIRECT_URI_PATH}`;
}

/** Build an authorization request with state parameter. */
export function buildAuthorizationRequest(
  metadata: Record<string, any>,
  options: AuthorizationServerOptions,
  pkceParams: PkceParams
): AuthorizationRequest {
  const state = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: options.clientId ?? '',
    state,
    redirect_uri: redirectUri(options),
    ...pkceParams
  });
  if (options.resource) {
    params.set('resource', options.resource);
  }
  return {
    url: `${metadata.authorization_endpoint}?${params.toString()}`,
    state
  };
}

/**
 * Have the user open the authorization request in a browser, then wait for
 * the authorization server to redirect the user agent back to the
 * redirect_uri. Resolves with the full URL of the request that arrived there.
 */
export async function waitForAuthorizationResponse(
  authorizationRequest: AuthorizationRequest,
  options: AuthorizationServerOptions,
  note?: string
): Promise<string> {
  const callback = startCallbackServer(options.port);
  try {
    console.log(
      `Ensure ${redirectUri(options)} is registered as a redirect URI for client '${options.clientId}'.`
    );
    console.log(
      'Access the following URL in your browser and complete the authentication process.' +
        (note ? ` ${note}` : '')
    );
    console.log(authorizationRequest.url);
    console.log('');
    console.log('Waiting up to 5 minutes for the authorization callback...');

    return await callback.waitForCallback(300_000);
  } finally {
    callback.close();
  }
}
