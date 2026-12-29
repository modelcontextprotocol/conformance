export type TokenAuthMethod =
  | 'none'
  | 'client_secret_post'
  | 'client_secret_basic';

/**
 * Why {@link selectTokenAuthMethod} returned null. It only does so when a
 * client secret was supplied; a public client always gets 'none'.
 */
export const UNSUPPORTED_TOKEN_AUTH_METHODS_REASON =
  'A client secret was provided, but the authorization server advertises neither client_secret_basic nor client_secret_post, and the harness does not implement the other client authentication methods (client_secret_jwt / private_key_jwt / tls_client_auth)';

/**
 * Choose the token-endpoint client-authentication method from the AS's
 * advertised `token_endpoint_auth_methods_supported`. Returns null when the AS
 * only offers methods the harness does not implement yet
 * (client_secret_jwt / private_key_jwt / tls_client_auth).
 */
export function selectTokenAuthMethod(
  metadata: Record<string, any>,
  clientSecret: string | undefined
): TokenAuthMethod | null {
  // RFC 8414 §2: omitted token_endpoint_auth_methods_supported means
  // the default is "client_secret_basic".
  const authMethods: string[] =
    metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];

  // If the `clientSecret` option is not set, treat it as a public client.
  if (!clientSecret) {
    return 'none';
  }
  if (authMethods.includes('client_secret_basic')) {
    return 'client_secret_basic';
  }
  if (authMethods.includes('client_secret_post')) {
    return 'client_secret_post';
  }
  // If the only supported method is 'none' and the `clientSecret` option is set,
  // fall back to 'client_secret_basic'.
  if (authMethods.length === 1 && authMethods[0] === 'none') {
    console.warn(
      "WARN: `clientSecret` option is set but the authorization server only supports 'none' in token_endpoint_auth_methods_supported. " +
        "Falling back to 'client_secret_basic'."
    );
    return 'client_secret_basic';
  }
  return null;
}
