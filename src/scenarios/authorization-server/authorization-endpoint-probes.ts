/**
 * Negative checks of the authorization endpoint that need no login and no
 * browser: each sends a request and reads the response without following
 * redirects. They run inside the `authorization-code-grant` scenario.
 *
 * A control request, valid in every way, goes first. If the server refuses
 * it, the client or the redirect URI is not registered, or the probes are
 * blocked, so a refusal of a probe would say nothing about the requirement.
 * Many servers also answer an anonymous request with a login page; then how
 * the server treats the request cannot be seen. In both cases the checks
 * report "not testable" (#248) and do not read as a pass.
 *
 * Policy for every check: it passes only when the requirement is seen to hold,
 * and fails only when it is seen to be violated. Anything else, such as a
 * login page, a refusal whose reason is not visible, a server error or a
 * timeout, is "not testable": red, with the reason, and never a pass.
 *
 * Scope of `pkce-downgrade`: it shows downgrade protection, not that PKCE is
 * enforced for a public client. OAuth 2.1 4.1.2.1 says an authorization server
 * MUST reject a request without a code_challenge from a public client, but the
 * tester does not say what kind of client it is, and that is not inferred from
 * a missing secret or the authentication method. So a code that is issued to
 * such a request and then cannot be redeemed with a verifier passes, with a
 * note in its details that public-client enforcement was not checked.
 */
import { request } from 'undici';
import { createHash, randomBytes } from 'crypto';
import { ConformanceCheck, CheckStatus, SpecReference } from '../../types';
import { AuthorizationServerOptions } from '../../schemas';
import { SpecReferences } from './auth/spec-references';
import { untestableCheck } from '../untestable';

const TIMEOUT_MS = 10_000;

type Probe =
  /** A redirect to the probed redirect URI that carries an authorization code. */
  | { kind: 'code'; location: string }
  /** A redirect to the probed redirect URI that carries an error. */
  | {
      kind: 'error-redirect';
      location: string;
      error: string | null;
      state: string[];
    }
  /** A redirect to the probed redirect URI with neither a code nor an error. */
  | { kind: 'redirect'; location: string }
  /** A redirect somewhere else, such as a login page. */
  | { kind: 'elsewhere'; location: string }
  /** A 4xx answer shown directly, with the OAuth error code if the body has one. */
  | { kind: 'refused'; status: number; error: string | null }
  /** A 2xx answer, such as a login page or a consent page. */
  | { kind: 'page'; status: number }
  | { kind: 'server-error'; status: number }
  | { kind: 'unreachable'; message: string };

type AuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

/** What happened when a code issued to a request without a challenge was redeemed with a verifier. */
type Redemption =
  | { kind: 'issued' }
  | { kind: 'refused'; status: number; error: string | null }
  | { kind: 'not-tried'; reason: string }
  | { kind: 'unexpected'; message: string };

function check(
  id: string,
  name: string,
  description: string,
  status: CheckStatus,
  specReferences: SpecReference[],
  errorMessage?: string,
  details?: Record<string, unknown>
): ConformanceCheck {
  return {
    id,
    name,
    description,
    status,
    timestamp: new Date().toISOString(),
    specReferences,
    ...(errorMessage ? { errorMessage } : {}),
    ...(details ? { details } : {})
  };
}

function describeProbe(probe: Probe): string {
  switch (probe.kind) {
    case 'code':
      return `a redirect with an authorization code (${probe.location})`;
    case 'error-redirect':
      return `a redirect to the redirect URI with error=${probe.error ?? '(none)'} (${probe.location})`;
    case 'redirect':
      return `a redirect to the redirect URI with neither a code nor an error (${probe.location})`;
    case 'elsewhere':
      return `a redirect to ${probe.location}, probably a login page`;
    case 'refused':
      return `HTTP ${probe.status}${probe.error ? ` ${probe.error}` : ''}`;
    case 'page':
      return `HTTP ${probe.status}, probably a login or consent page`;
    case 'server-error':
      return `HTTP ${probe.status}`;
    case 'unreachable':
      return `no answer (${probe.message})`;
  }
}

async function probeAuthorizationEndpoint(
  endpoint: string,
  params: URLSearchParams,
  redirectUri: string
): Promise<Probe> {
  try {
    // The endpoint may already have a query (RFC 6749 3.1): keep it.
    const url = new URL(endpoint);
    for (const [key, value] of params) url.searchParams.set(key, value);
    const response = await request(url.toString(), {
      method: 'GET',
      headersTimeout: TIMEOUT_MS,
      bodyTimeout: TIMEOUT_MS
    });
    const status = response.statusCode;
    const text = await response.body.text();

    if (status >= 300 && status < 400) {
      const header = response.headers.location;
      const raw = Array.isArray(header) ? header[0] : header;
      if (!raw) {
        return { kind: 'elsewhere', location: '(no Location header)' };
      }
      let location: URL;
      try {
        location = new URL(raw, endpoint);
      } catch {
        return { kind: 'elsewhere', location: raw };
      }
      const target = new URL(redirectUri);
      if (
        location.origin !== target.origin ||
        location.pathname !== target.pathname
      ) {
        return { kind: 'elsewhere', location: location.href };
      }
      if (location.searchParams.has('code')) {
        return { kind: 'code', location: location.href };
      }
      if (location.searchParams.has('error')) {
        return {
          kind: 'error-redirect',
          location: location.href,
          error: location.searchParams.get('error'),
          state: location.searchParams.getAll('state')
        };
      }
      return { kind: 'redirect', location: location.href };
    }
    if (status >= 400 && status < 500) {
      let error: string | null = null;
      try {
        const body = JSON.parse(text);
        if (typeof body?.error === 'string') error = body.error;
      } catch {
        // An HTML error page has no machine-readable code.
      }
      return { kind: 'refused', status, error };
    }
    if (status >= 500) {
      return { kind: 'server-error', status };
    }
    return { kind: 'page', status };
  } catch (error) {
    return {
      kind: 'unreachable',
      message: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * RFC 9700 2.1.1: when the authorization request had no code_challenge, the
 * server must not accept a code_verifier at the token endpoint. Redeem the
 * code with a verifier and see.
 */
async function redeemWithVerifier(
  metadata: Record<string, any>,
  options: AuthorizationServerOptions,
  authMethod: AuthMethod | null,
  redirectUri: string,
  code: string
): Promise<Redemption> {
  const tokenEndpoint = metadata?.token_endpoint;
  if (typeof tokenEndpoint !== 'string') {
    return { kind: 'not-tried', reason: 'the metadata has no token_endpoint' };
  }
  if (authMethod === null) {
    return {
      kind: 'not-tried',
      reason: 'no supported client authentication method for the token endpoint'
    };
  }
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: randomBytes(32).toString('base64url')
  });
  if (options.resource) {
    params.set('resource', options.resource);
  }
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded'
  };
  if (authMethod === 'none') {
    params.set('client_id', options.clientId!);
  } else if (authMethod === 'client_secret_post') {
    params.set('client_id', options.clientId!);
    params.set('client_secret', options.clientSecret!);
  } else {
    // RFC 6749 2.3.1: form-urlencode each component before base64.
    headers.authorization = `Basic ${Buffer.from(
      `${encodeURIComponent(options.clientId!)}:${encodeURIComponent(options.clientSecret!)}`
    ).toString('base64')}`;
  }
  try {
    const response = await request(tokenEndpoint, {
      method: 'POST',
      headers,
      body: params.toString(),
      headersTimeout: TIMEOUT_MS,
      bodyTimeout: TIMEOUT_MS
    });
    const text = await response.body.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: nothing to read an error code from.
    }
    // Any token in the body means the code was redeemed, whatever the status:
    // a 400 that also carries an access_token is not a refusal.
    if (
      ['access_token', 'refresh_token', 'id_token'].some(
        (key) => typeof body?.[key] === 'string'
      )
    ) {
      return { kind: 'issued' };
    }
    if (response.statusCode >= 400 && response.statusCode < 500) {
      return {
        kind: 'refused',
        status: response.statusCode,
        error: typeof body?.error === 'string' ? body.error : null
      };
    }
    return {
      kind: 'unexpected',
      message: `HTTP ${response.statusCode} from the token endpoint`
    };
  } catch (error) {
    return {
      kind: 'unexpected',
      message: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * An authorization request that is valid in every way: the registered client
 * and redirect URI, a state, and a PKCE challenge. The probes change one
 * thing at a time, so what the server does about it is what the probe shows.
 */
function validParams(
  options: AuthorizationServerOptions,
  redirectUri: string,
  state: string
): URLSearchParams {
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: options.clientId ?? '',
    state,
    redirect_uri: redirectUri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256'
  });
  if (options.resource) {
    params.set('resource', options.resource);
  }
  return params;
}

function newState(): string {
  return randomBytes(16).toString('base64url');
}

const PKCE_REFS = [
  SpecReferences.RFC_7636_AUTHORIZATION_REQUEST_ERROR,
  SpecReferences.RFC_9700_PKCE
];
const STATE_REFS = [SpecReferences.RFC_6749_AUTHORIZATION_ERROR_RESPONSE];
const REDIRECT_REFS = [
  SpecReferences.RFC_9700_REDIRECT_URI_MATCHING,
  SpecReferences.RFC_6749_AUTHORIZATION_ERROR_RESPONSE
];

const PKCE_DOWNGRADE = {
  id: 'pkce-downgrade',
  name: 'PKCEDowngrade',
  description:
    'Authorization request without a code_challenge gets an invalid_request error redirect, or the code it gets cannot be redeemed with a code_verifier (downgrade protection; whether a public client is rejected is not checked)'
};
const ERROR_REDIRECT_STATE = {
  id: 'error-redirect-state',
  name: 'ErrorRedirectState',
  description:
    'Error redirect to the redirect URI carries the state of the request'
};
const REDIRECT_URI_EXACT = {
  id: 'redirect-uri-exact',
  name: 'RedirectURIExact',
  description:
    'Authorization request with a redirect URI that only starts with the registered one is not redirected to it'
};

/**
 * Sends the probes and returns the checks `pkce-downgrade`,
 * `error-redirect-state` and `redirect-uri-exact`.
 */
export async function runAuthorizationEndpointProbes(
  metadata: Record<string, any>,
  options: AuthorizationServerOptions,
  redirectUri: string,
  authMethod: AuthMethod | null = null
): Promise<ConformanceCheck[]> {
  const endpoint = metadata?.authorization_endpoint;
  if (typeof endpoint !== 'string' || !options.clientId) {
    return [];
  }

  // The control: valid in every way. If the server refuses it, the client or
  // the redirect URI is not registered, or the probes are blocked.
  const control = await probeAuthorizationEndpoint(
    endpoint,
    validParams(options, redirectUri, newState()),
    redirectUri
  );
  const controlRefused = [
    'refused',
    'error-redirect',
    'redirect',
    'server-error',
    'unreachable'
  ].includes(control.kind);
  if (controlRefused) {
    const reason = `the control request, a valid authorization request for client '${options.clientId}' and redirect URI ${redirectUri}, got ${describeProbe(control)}; is the client registered with that redirect URI?`;
    return [
      untestableCheck(
        PKCE_DOWNGRADE.id,
        PKCE_DOWNGRADE.name,
        PKCE_DOWNGRADE.description,
        reason,
        PKCE_REFS
      ),
      untestableCheck(
        ERROR_REDIRECT_STATE.id,
        ERROR_REDIRECT_STATE.name,
        ERROR_REDIRECT_STATE.description,
        reason,
        STATE_REFS
      ),
      untestableCheck(
        REDIRECT_URI_EXACT.id,
        REDIRECT_URI_EXACT.name,
        REDIRECT_URI_EXACT.description,
        reason,
        REDIRECT_REFS
      )
    ];
  }

  // Authorization request with no code_challenge (and so no method).
  const downgradeState = newState();
  const downgradeParams = validParams(options, redirectUri, downgradeState);
  downgradeParams.delete('code_challenge');
  downgradeParams.delete('code_challenge_method');
  const downgrade = await probeAuthorizationEndpoint(
    endpoint,
    downgradeParams,
    redirectUri
  );
  // A server may issue a code to a request without a challenge (a client that
  // does not use PKCE); it must then refuse any code_verifier.
  let redemption: Redemption | undefined;
  if (downgrade.kind === 'code') {
    const code = new URL(downgrade.location).searchParams.get('code') ?? '';
    redemption = await redeemWithVerifier(
      metadata,
      options,
      authMethod,
      redirectUri,
      code
    );
  }

  // An error the server can only report by redirecting: a response type it
  // does not support. The client and the redirect URI are valid, so
  // RFC 6749 4.1.2.1 has the server redirect with the error and the state.
  const unsupportedState = newState();
  const unsupportedParams = validParams(options, redirectUri, unsupportedState);
  unsupportedParams.set('response_type', 'conformance-unsupported');
  const unsupported = await probeAuthorizationEndpoint(
    endpoint,
    unsupportedParams,
    redirectUri
  );

  // A redirect URI that is not the registered one but starts with it, in the
  // same request as the unsupported response_type above. With a valid client
  // and redirect URI the server redirects that error, so the registered URI is
  // the baseline: if it gets an error redirect and a near-match does not, the
  // difference is the redirect URI. A page tells nothing, so it is not used.
  // Only path variants are tried: a query, host or port variant needs more
  // care (a native app's loopback redirect may use any port, RFC 8252 7.3).
  const near = [`${redirectUri}/extra`, `${redirectUri}x`];
  const nearProbes: { uri: string; probe: Probe }[] = [];
  for (const uri of near) {
    const nearParams = validParams(options, uri, newState());
    nearParams.set('response_type', 'conformance-unsupported');
    nearProbes.push({
      uri,
      probe: await probeAuthorizationEndpoint(endpoint, nearParams, uri)
    });
  }

  return [
    pkceDowngradeCheck(downgrade, redemption),
    errorRedirectStateCheck([
      { sent: downgradeState, probe: downgrade, label: 'no code_challenge' },
      {
        sent: unsupportedState,
        probe: unsupported,
        label: 'unsupported response_type'
      }
    ]),
    redirectUriExactCheck(unsupported, nearProbes)
  ];
}

function pkceDowngradeCheck(
  probe: Probe,
  redemption?: Redemption
): ConformanceCheck {
  const { id, name, description } = PKCE_DOWNGRADE;
  const refs = PKCE_REFS;
  const details = {
    response: describeProbe(probe),
    redemption,
    // A code was issued: OAuth 2.1 4.1.2.1 requires a public client's request
    // to be rejected, which is not established here.
    ...(probe.kind === 'code'
      ? {
          notChecked:
            'public-client enforcement: OAuth 2.1 4.1.2.1 requires rejecting a request without a code_challenge from a public client, and the tester does not say whether the client is public'
        }
      : {})
  };
  const untestable = (reason: string) =>
    untestableCheck(id, name, description, reason, refs);

  if (probe.kind === 'code' && redemption) {
    return redemptionCheck(redemption, details);
  }

  switch (probe.kind) {
    case 'error-redirect':
      return probe.error === 'invalid_request'
        ? check(id, name, description, 'SUCCESS', refs, undefined, details)
        : check(
            id,
            name,
            description,
            'FAILURE',
            refs,
            `Refused with error=${probe.error ?? '(none)'}; RFC 7636 4.4.1 requires invalid_request`,
            details
          );
    case 'refused':
      // The control request was not refused, so a 400 is about the missing
      // code_challenge. Other statuses (401, 403, 404, 429) are a gate or a
      // rate limit in front of the server, not its answer to the request,
      // whatever the body says.
      if (probe.status !== 400) {
        return untestable(
          `the request without a code_challenge got HTTP ${probe.status}, which does not show how the server treats it`
        );
      }
      // The reason must be seen: a 400 with an HTML page or a body with no
      // error says nothing about invalid_request.
      if (probe.error === null) {
        return untestable(
          `the request without a code_challenge got HTTP ${probe.status} with no OAuth error code in the body, so it cannot be told what the refusal was`
        );
      }
      // A direct 400 does refuse the request, but RFC 7636 4.4.1 requires the
      // authorization error response, and with a valid client and redirect URI
      // RFC 6749 4.1.2.1 delivers that by redirecting to the redirect URI.
      return check(
        id,
        name,
        description,
        'FAILURE',
        refs,
        probe.error === 'invalid_request'
          ? `The request without a code_challenge was answered directly with HTTP ${probe.status} invalid_request; RFC 7636 4.4.1 requires the authorization error response, which RFC 6749 4.1.2.1 delivers by redirecting to the redirect URI with error=invalid_request`
          : `Refused with HTTP ${probe.status} ${probe.error}; RFC 7636 4.4.1 requires an error redirect with error=invalid_request`,
        details
      );
    case 'code':
    case 'redirect':
      return check(
        id,
        name,
        description,
        'FAILURE',
        refs,
        `A request without a code_challenge got ${describeProbe(probe)}; RFC 9700 2.1.1 allows a code_verifier only when a code_challenge was sent`,
        details
      );
    case 'elsewhere':
    case 'page':
      return untestable(
        `the server answered the request without a code_challenge with ${describeProbe(probe)}, so how it treats that request cannot be seen without a login`
      );
    default:
      return untestable(
        `the request without a code_challenge got ${describeProbe(probe)}, which does not show how the server treats it`
      );
  }
}

function redemptionCheck(
  redemption: Redemption,
  details: Record<string, unknown>
): ConformanceCheck {
  const { id, name, description } = PKCE_DOWNGRADE;
  const refs = PKCE_REFS;
  switch (redemption.kind) {
    case 'issued':
      return check(
        id,
        name,
        description,
        'FAILURE',
        refs,
        'A code issued to a request without a code_challenge was redeemed with a code_verifier and got an access token; RFC 9700 2.1.1 requires the server to refuse a code_verifier when no code_challenge was sent',
        details
      );
    case 'refused':
      // Only invalid_grant (RFC 7636 4.6) or invalid_request show that the
      // verifier was refused. A 401, a 429, invalid_client or a body with no
      // error could have any other cause.
      return redemption.status === 400 &&
        (redemption.error === 'invalid_grant' ||
          redemption.error === 'invalid_request')
        ? check(id, name, description, 'SUCCESS', refs, undefined, details)
        : untestableCheck(
            id,
            name,
            description,
            `the token request with a code_verifier was refused with HTTP ${redemption.status}${redemption.error ? ` ${redemption.error}` : ''}, which does not show that the verifier was the reason`,
            refs
          );
    case 'not-tried':
      return untestableCheck(
        id,
        name,
        description,
        `a code was issued to a request without a code_challenge, but redeeming it with a code_verifier was not tried: ${redemption.reason}`,
        refs
      );
    case 'unexpected':
      return untestableCheck(
        id,
        name,
        description,
        `redeeming the code with a code_verifier got an unexpected answer (${redemption.message}), so it cannot be told whether the verifier was refused`,
        refs
      );
  }
}

function errorRedirectStateCheck(
  probes: { sent: string; probe: Probe; label: string }[]
): ConformanceCheck {
  const { id, name, description } = ERROR_REDIRECT_STATE;
  const refs = STATE_REFS;

  const seen: string[] = [];
  const wrong: string[] = [];
  for (const { sent, probe, label } of probes) {
    if (probe.kind !== 'error-redirect') continue;
    seen.push(label);
    if (probe.state.length !== 1 || probe.state[0] !== sent) {
      wrong.push(
        `${label}: error=${probe.error ?? '(none)'}, state ${probe.state.length === 0 ? 'missing' : `${probe.state.join(',')}`}`
      );
    }
  }
  const details = {
    responses: probes.map(({ label, probe }) => ({
      request: label,
      response: describeProbe(probe)
    }))
  };

  if (wrong.length > 0) {
    return check(
      id,
      name,
      description,
      'FAILURE',
      refs,
      `The error redirect did not carry the request's state exactly once (RFC 6749 4.1.2.1): ${wrong.join('; ')}`,
      details
    );
  }
  if (seen.length === 0) {
    return untestableCheck(
      id,
      name,
      description,
      'no probe produced an error redirect to the redirect URI, probably because the server asks for a login first',
      refs
    );
  }
  return check(id, name, description, 'SUCCESS', refs, undefined, details);
}

function redirectUriExactCheck(
  baseline: Probe,
  probes: { uri: string; probe: Probe }[]
): ConformanceCheck {
  const { id, name, description } = REDIRECT_URI_EXACT;
  const refs = REDIRECT_REFS;
  const details = {
    baseline: describeProbe(baseline),
    responses: probes.map(({ uri, probe }) => ({
      redirect_uri: uri,
      response: describeProbe(probe)
    }))
  };

  // The server redirected to a redirect URI that is not registered.
  const accepted = probes.filter(({ probe }) =>
    ['code', 'error-redirect', 'redirect'].includes(probe.kind)
  );
  if (accepted.length > 0) {
    return check(
      id,
      name,
      description,
      'FAILURE',
      refs,
      `The server redirected to a redirect URI that is not an exact match of the registered one: ${accepted.map(({ uri, probe }) => `${uri}: ${describeProbe(probe)}`).join('; ')} (RFC 9700 2.1; RFC 6749 4.1.2.1 forbids redirecting to an invalid URI)`,
      details
    );
  }
  const unexpected = probes.filter(({ probe }) =>
    ['server-error', 'unreachable'].includes(probe.kind)
  );
  if (unexpected.length > 0) {
    return untestableCheck(
      id,
      name,
      description,
      `a near-match redirect URI got an unexpected answer (${unexpected.map(({ uri, probe }) => `${uri}: ${describeProbe(probe)}`).join('; ')}), so it cannot be told whether the server accepts it`,
      refs
    );
  }
  // A refusal says something about the redirect URI only if the same request
  // with the registered URI was answered with an error redirect. Otherwise the
  // server may refuse the request for another reason (or show a page, or ask
  // for a login), and a 400 for a near-match proves nothing.
  if (baseline.kind !== 'error-redirect') {
    return untestableCheck(
      id,
      name,
      description,
      `the same request with the registered redirect URI got ${describeProbe(baseline)} and not an error redirect, so a refusal of a near-match redirect URI cannot be told apart from a refusal of the request for another reason`,
      refs
    );
  }
  const refused = probes.filter(
    ({ probe }) => probe.kind === 'refused' && probe.status === 400
  );
  if (refused.length === probes.length) {
    return check(id, name, description, 'SUCCESS', refs, undefined, details);
  }
  return untestableCheck(
    id,
    name,
    description,
    'the server did not answer every near-match redirect URI with a 400 and did not redirect to any of them (a page, a login, or another status), so how it matches the redirect URI cannot be seen',
    refs
  );
}
