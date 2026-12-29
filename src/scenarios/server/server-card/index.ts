/**
 * SEP-2127 MCP Server Cards — hosted card scenario.
 *
 * SEP-2127 is an Extensions Track SEP: its normative text lives in
 * modelcontextprotocol/ext-server-card (docs/discovery.md, README, schema.json),
 * not under docs/specification/draft/. The SEP says implementers "should follow
 * the current, versioned extension specification rather than this historical
 * snapshot", so this scenario is pinned to ext-server-card@28db12c9 (the current
 * v1 schema, which adds Remote.extensionsInfo, ext-server-card#55).
 *
 * Hosting a card is a MAY ("MCP Servers MAY host their Server Card at
 * `GET <streamable-http-url>/server-card`"). Whether a card is hosted is decided
 * on a plain GET without an Origin header, so a server that guards its whole
 * prefix against foreign Origins (as dns-rebinding.ts expects of localhost
 * servers) is not failed for the probe itself. Same-origin redirects are
 * followed (up to 3). A 2xx is a hosted card and the checks run against it: a
 * 200 HTML page fails sep-2127-card-schema-valid instead of skipping. 400, 404,
 * 405, 406 and 410 mean no card is offered, so every check is SKIPPED (a
 * streamable HTTP handler that owns the whole /mcp/ prefix answers 400 there).
 * Every other status fails sep-2127-card-schema-valid (conformance#605:
 * "unexpected status codes should fail"), as do a redirect to another origin
 * and no answer at all.
 *
 * Plain HTTP (GET with and without If-None-Match, and a CORS preflight) goes
 * through undici beside the MCP connection, as dns-rebinding.ts does. The
 * consistency checks compare the card with `server/discover`.
 */

import { request } from 'undici';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { default as addFormats } from 'ajv-formats';
import type {
  ClientScenario,
  ConformanceCheck,
  SpecReference
} from '../../../types';
import type { RunContext } from '../../../connection';
import { untestableCheck } from '../../untestable';
import serverCardSchema from './server-card.schema.json';

const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
/** Any browser origin the server does not know; CORS for cards must allow it. */
const PROBE_ORIGIN = 'https://conformance-client.example';
/** Statuses that mean no card is offered at the location. */
const NO_CARD = new Set([400, 404, 405, 406, 410]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

const PIN = '28db12c9b4a379489d46e49bf1bd4a991f05c9b7';
const DISCOVERY = `https://github.com/modelcontextprotocol/ext-server-card/blob/${PIN}/docs/discovery.md`;
const REF_SEP: SpecReference = {
  id: 'SEP-2127',
  url: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2127'
};
const REF_LOCATION: SpecReference = {
  id: 'Server-Card-Hosted-Location',
  url: `${DISCOVERY}#hosted-server-card-location`
};
const REF_SCHEMA: SpecReference = {
  id: 'Server-Card-Schema-v1',
  url: `https://github.com/modelcontextprotocol/ext-server-card/blob/${PIN}/schema.json`
};
const REF_CORS: SpecReference = {
  id: 'Server-Card-CORS',
  url: `${DISCOVERY}#cors-requirements`
};
const REF_CACHING: SpecReference = {
  id: 'Server-Card-Caching',
  url: `${DISCOVERY}#caching`
};
const REF_CONSISTENCY: SpecReference = {
  id: 'Server-Card-Consistency',
  url: `${DISCOVERY}#consistency-with-runtime-behavior`
};

/** SemVer 2.0.0 (semver.org, "Is there a suggested regular expression"). */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
/** A reverse-DNS server name, `namespace/name`. */
const REVERSE_DNS_NAME = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `<streamable-http-url>/server-card`: the path gains one segment; query and fragment are dropped. */
function serverCardUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/server-card`;
  u.search = '';
  u.hash = '';
  return u.href;
}

/** Two endpoint URLs name the same endpoint: same origin, path (ignoring a trailing slash) and query. */
function sameEndpoint(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false;
  try {
    const norm = (v: string) => {
      const u = new URL(v);
      return `${u.origin}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    };
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

/**
 * A readable cause for a failed request. undici's connection errors can carry an
 * empty message (an AggregateError over the IPv6 and IPv4 attempts), so fall
 * back to the error code and the inner errors.
 */
function errorText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const code = (e as { code?: unknown }).code;
  const errors = (e as { errors?: unknown }).errors;
  const inner = Array.isArray(errors)
    ? errors.map((x) => (x instanceof Error ? x.message : String(x)))
    : [];
  const parts = [
    e.message,
    typeof code === 'string' ? code : '',
    inner.length ? `(${inner.join('; ')})` : ''
  ].filter(Boolean);
  return parts.length ? parts.join(' ') : e.name;
}

function header(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v.join(', ') : v;
}

/** Comma-separated header tokens, lower-cased. */
function tokens(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

function check(
  id: string,
  name: string,
  description: string,
  ok: boolean,
  severity: 'FAILURE' | 'WARNING',
  specReferences: SpecReference[],
  errorMessage: string,
  details?: Json
): ConformanceCheck {
  return {
    id,
    name,
    description,
    status: ok ? 'SUCCESS' : severity,
    timestamp: new Date().toISOString(),
    specReferences,
    ...(ok ? {} : { errorMessage }),
    ...(details ? { details } : {})
  };
}

function skipped(
  id: string,
  name: string,
  description: string,
  reason: string,
  specReferences: SpecReference[]
): ConformanceCheck {
  return {
    id,
    name,
    description,
    status: 'SKIPPED',
    timestamp: new Date().toISOString(),
    specReferences,
    details: { reason }
  };
}

/** Every check this scenario emits: [id, name, description, severity, refs]. */
const CHECKS = [
  [
    'sep-2127-card-schema-valid',
    'ServerCardSchemaValid',
    'The hosted Server Card is a JSON object that validates against the v1 Server Card schema',
    'FAILURE',
    [REF_SCHEMA, REF_SEP]
  ],
  [
    'sep-2127-version-semver',
    'ServerCardVersionSemver',
    "The card's version follows semantic versioning",
    'WARNING',
    [REF_SCHEMA]
  ],
  [
    'sep-2127-card-media-type',
    'ServerCardMediaType',
    `The card is served as ${SERVER_CARD_MEDIA_TYPE} when that type is requested`,
    'WARNING',
    [REF_LOCATION]
  ],
  [
    'sep-2127-cors-allow-origin',
    'ServerCardCorsAllowOrigin',
    'The card response carries Access-Control-Allow-Origin: *',
    'FAILURE',
    [REF_CORS]
  ],
  [
    'sep-2127-cors-expose-headers',
    'ServerCardCorsExposeHeaders',
    'The card response exposes ETag (Access-Control-Expose-Headers)',
    'FAILURE',
    [REF_CORS]
  ],
  [
    'sep-2127-cors-preflight',
    'ServerCardCorsPreflight',
    'A CORS preflight for the card succeeds with Access-Control-Allow-Origin (* or the request origin)',
    'FAILURE',
    [REF_CORS]
  ],
  [
    'sep-2127-cors-allow-methods',
    'ServerCardCorsAllowMethods',
    'The preflight response allows GET (Access-Control-Allow-Methods)',
    'FAILURE',
    [REF_CORS]
  ],
  [
    'sep-2127-cors-allow-headers',
    'ServerCardCorsAllowHeaders',
    'The preflight response allows Content-Type and If-None-Match (Access-Control-Allow-Headers)',
    'FAILURE',
    [REF_CORS]
  ],
  [
    'sep-2127-cache-control',
    'ServerCardCacheControl',
    'The card response carries Cache-Control: public, max-age=3600',
    'WARNING',
    [REF_CACHING]
  ],
  [
    'sep-2127-etag',
    'ServerCardETag',
    'The card response carries an ETag',
    'WARNING',
    [REF_CACHING]
  ],
  [
    'sep-2127-if-none-match',
    'ServerCardIfNoneMatch',
    'A request with If-None-Match set to that ETag gets 304 Not Modified',
    'WARNING',
    [REF_CACHING]
  ],
  [
    'sep-2127-consistent-transport',
    'ServerCardConsistentTransport',
    "The card's remote for this endpoint declares streamable-http",
    'WARNING',
    [REF_CONSISTENCY]
  ],
  [
    'sep-2127-consistent-protocol-version',
    'ServerCardConsistentProtocolVersion',
    "The card's supportedProtocolVersions do not contradict server/discover's supportedVersions",
    'WARNING',
    [REF_CONSISTENCY]
  ],
  [
    'sep-2127-consistent-version',
    'ServerCardConsistentVersion',
    "The card's version does not contradict serverInfo.version",
    'WARNING',
    [REF_CONSISTENCY]
  ],
  [
    'sep-2127-consistent-name',
    'ServerCardConsistentName',
    "The card's name does not contradict a reverse-DNS serverInfo.name",
    'WARNING',
    [REF_CONSISTENCY]
  ],
  [
    'sep-2127-consistent-title',
    'ServerCardConsistentTitle',
    "The card's title does not contradict serverInfo.title",
    'WARNING',
    [REF_CONSISTENCY]
  ],
  [
    'sep-2127-consistent-description',
    'ServerCardConsistentDescription',
    "The card's description does not contradict the server's description",
    'WARNING',
    [REF_CONSISTENCY]
  ]
] as const satisfies ReadonlyArray<
  readonly [string, string, string, 'FAILURE' | 'WARNING', SpecReference[]]
>;

type CheckId = (typeof CHECKS)[number][0];
const META = Object.fromEntries(
  CHECKS.map(([id, name, description, severity, refs]) => [
    id,
    { name, description, severity, refs }
  ])
) as unknown as Record<
  CheckId,
  {
    name: string;
    description: string;
    severity: 'FAILURE' | 'WARNING';
    refs: SpecReference[];
  }
>;

let validateCard:
  | (((card: unknown) => boolean) & { errors?: unknown })
  | undefined;
function cardValidator() {
  if (!validateCard) {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    ajv.addSchema(serverCardSchema, 'server-card-v1');
    validateCard = ajv.getSchema(
      'server-card-v1#/$defs/ServerCard'
    ) as typeof validateCard;
  }
  return validateCard!;
}

export class ServerCardScenario implements ClientScenario {
  name = 'sep-2127-server-card';
  readonly source = {
    extensionId: 'io.modelcontextprotocol/server-card'
  } as const;
  description = `SEP-2127 MCP Server Cards: the card a server hosts at its reserved location, and whether it agrees with the live server.

**Optional feature:** servers MAY host a Server Card at \`GET <streamable-http-url>/server-card\`. A 2xx response there is a hosted card and is graded (same-origin redirects are followed); 400, 404, 405, 406 or 410 means the server does not offer one, and every check is SKIPPED. Any other status, or a redirect to another origin, fails \`sep-2127-card-schema-valid\`.

**Server Implementation Requirements (for servers that host a card), from ext-server-card@28db12c9:**
- MUST: the card validates against the v1 Server Card schema (\`$schema\`, \`name\`, \`version\`, \`description\`)
- MUST: CORS for browser clients — \`Access-Control-Allow-Origin: *\` and \`Access-Control-Expose-Headers: ETag\` on the card response; a preflight that succeeds and allows \`GET\` and the \`Content-Type\` and \`If-None-Match\` headers
- SHOULD: served as \`${SERVER_CARD_MEDIA_TYPE}\`; \`version\` is semver; caching headers (graded against the spec's example \`Cache-Control: public, max-age=3600\`); an \`ETag\`, and \`304 Not Modified\` for a matching \`If-None-Match\`
- SHOULD NOT: the card contradicts the live server (\`server/discover\`): the transport of the remote for this endpoint, \`supportedProtocolVersions\`, and \`serverInfo\` \`version\`, \`name\` (when reverse-DNS), \`title\` and \`description\``;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];
    const add = (
      id: CheckId,
      ok: boolean,
      errorMessage: string,
      details?: Json
    ) => {
      const m = META[id];
      checks.push(
        check(
          id,
          m.name,
          m.description,
          ok,
          m.severity,
          m.refs,
          errorMessage,
          details
        )
      );
    };
    const skip = (id: CheckId, reason: string) => {
      const m = META[id];
      checks.push(skipped(id, m.name, m.description, reason, m.refs));
    };
    const untestable = (id: CheckId, reason: string) => {
      const m = META[id];
      checks.push(
        untestableCheck(id, m.name, m.description, reason, m.refs, m.severity)
      );
    };

    const requestedUrl = serverCardUrl(ctx.serverUrl);
    const fail = (reason: string, details?: Json) => {
      add('sep-2127-card-schema-valid', false, reason, details);
      for (const [id] of CHECKS.slice(1)) untestable(id, reason);
      return checks;
    };

    // === The card, requested the way the spec asks clients to request it ===
    // A plain GET (no Origin) decides whether a card is hosted; same-origin
    // redirects are followed. The CORS checks send their own GET with Origin.
    let res: Awaited<ReturnType<typeof request>>;
    let bodyText: string;
    let cardUrl = requestedUrl;
    try {
      for (let hops = 0; ; hops++) {
        res = await request(cardUrl, {
          method: 'GET',
          headers: { accept: SERVER_CARD_MEDIA_TYPE }
        });
        bodyText = await res.body.text();
        const location = header(res.headers, 'location');
        if (!REDIRECTS.has(res.statusCode) || !location) break;
        const next = new URL(location, cardUrl);
        if (next.origin !== new URL(requestedUrl).origin) {
          return fail(
            `GET ${cardUrl} redirects to another origin (${next.href}); redirects to another origin are not followed, so the card is graded only where this server hosts it.`,
            { statusCode: res.statusCode, location: next.href }
          );
        }
        if (hops === MAX_REDIRECTS)
          return fail(
            `GET ${requestedUrl} redirected more than ${MAX_REDIRECTS} times.`
          );
        cardUrl = next.href;
      }
    } catch (e) {
      // The server did not answer at all, so whether it hosts a card is unknown.
      return fail(`GET ${cardUrl} failed: ${errorText(e)}`);
    }

    // Hosting a card is optional (MAY): these mean no card is offered here
    // (400 and 406 come from an MCP handler that owns the whole /mcp/ prefix).
    if (NO_CARD.has(res.statusCode)) {
      const reason = `No Server Card at ${cardUrl} (HTTP ${res.statusCode}); hosting a card is optional (MAY), so the checks do not apply.`;
      for (const [id] of CHECKS) skip(id, reason);
      return checks;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return fail(
        `GET ${cardUrl} answered HTTP ${res.statusCode}, which is neither a card (2xx) nor "no card" (${[...NO_CARD].join(', ')}).`,
        { statusCode: res.statusCode }
      );
    }

    // --- sep-2127-card-schema-valid (MUST) ---
    let card: Json | undefined;
    let parseError: string | undefined;
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (isObject(parsed)) card = parsed;
      else parseError = 'the body is JSON but not an object';
    } catch {
      parseError = `the body is not JSON (HTTP ${res.statusCode}, content-type ${header(res.headers, 'content-type') ?? 'none'})`;
    }
    if (!card) {
      add(
        'sep-2127-card-schema-valid',
        false,
        `No valid Server Card at ${cardUrl}: ${parseError}`,
        { statusCode: res.statusCode }
      );
    } else {
      const validate = cardValidator();
      const ok = validate(card);
      add(
        'sep-2127-card-schema-valid',
        ok,
        'The card does not validate against the v1 Server Card schema',
        ok ? undefined : { errors: validate.errors }
      );
    }

    // --- sep-2127-version-semver (SHOULD) ---
    if (!card || typeof card.version !== 'string') {
      untestable(
        'sep-2127-version-semver',
        'the card has no version string to check'
      );
    } else {
      add(
        'sep-2127-version-semver',
        SEMVER.test(card.version),
        `version ${JSON.stringify(card.version)} is not semantic versioning`
      );
    }

    // --- sep-2127-card-media-type (SHOULD) ---
    const contentType = (header(res.headers, 'content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    add(
      'sep-2127-card-media-type',
      contentType === SERVER_CARD_MEDIA_TYPE,
      `Served as ${JSON.stringify(contentType || 'no content-type')}, not ${SERVER_CARD_MEDIA_TYPE}`
    );

    // --- sep-2127-cors-allow-origin (MUST), sep-2127-cors-expose-headers (MUST): a browser's GET, with Origin ---
    // Graded where a browser fetches the card: the reserved location, following
    // the same redirects. Under Fetch every response in a CORS request, each
    // redirect included, needs Access-Control-Allow-Origin.
    const corsHops: {
      url: string;
      res: Awaited<ReturnType<typeof request>>;
    }[] = [];
    let corsError: string | undefined;
    try {
      let url = requestedUrl;
      for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
        const r = await request(url, {
          method: 'GET',
          headers: { accept: SERVER_CARD_MEDIA_TYPE, origin: PROBE_ORIGIN }
        });
        await r.body.dump();
        corsHops.push({ url, res: r });
        const location = header(r.headers, 'location');
        if (!REDIRECTS.has(r.statusCode) || !location) break;
        const next = new URL(location, url);
        if (next.origin !== new URL(requestedUrl).origin) break;
        url = next.href;
      }
    } catch (e) {
      corsError = `GET ${requestedUrl} with Origin failed: ${errorText(e)}`;
    }
    if (corsError || corsHops.length === 0) {
      untestable('sep-2127-cors-allow-origin', corsError!);
      untestable('sep-2127-cors-expose-headers', corsError!);
    } else {
      const final = corsHops[corsHops.length - 1].res;
      const status =
        final.statusCode >= 200 && final.statusCode < 300
          ? undefined
          : `The GET with Origin answered HTTP ${final.statusCode}`;
      const missing = corsHops.find(
        (h) =>
          header(h.res.headers, 'access-control-allow-origin')?.trim() !== '*'
      );
      const acao = missing
        ? header(missing.res.headers, 'access-control-allow-origin')
        : '*';
      add(
        'sep-2127-cors-allow-origin',
        !status && !missing,
        status ??
          `Access-Control-Allow-Origin is ${JSON.stringify(acao ?? null)}, not "*", on ${missing?.url}${corsHops.length > 1 ? ' (every response of the redirect chain needs it)' : ''}`
      );
      const expose = tokens(
        header(final.headers, 'access-control-expose-headers')
      );
      add(
        'sep-2127-cors-expose-headers',
        !status && (expose.includes('etag') || expose.includes('*')),
        status ??
          `Access-Control-Expose-Headers ${JSON.stringify(expose.join(', ') || null)} does not include ETag`
      );
    }

    // --- Preflight: a browser sending If-None-Match always preflights (it is not a CORS-safelisted header) ---
    // Sent to the reserved location only. A browser that follows a redirect
    // also preflights the target; that second preflight is not graded here.
    let pre: Awaited<ReturnType<typeof request>> | undefined;
    let preError: string | undefined;
    try {
      pre = await request(requestedUrl, {
        method: 'OPTIONS',
        headers: {
          origin: PROBE_ORIGIN,
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'content-type, if-none-match'
        }
      });
      await pre.body.dump();
    } catch (e) {
      preError = `OPTIONS ${requestedUrl} failed: ${errorText(e)}`;
    }
    if (!pre) {
      untestable('sep-2127-cors-preflight', preError!);
      untestable('sep-2127-cors-allow-methods', preError!);
      untestable('sep-2127-cors-allow-headers', preError!);
    } else {
      const preOrigin = header(
        pre.headers,
        'access-control-allow-origin'
      )?.trim();
      const preOk =
        pre.statusCode >= 200 &&
        pre.statusCode < 300 &&
        (preOrigin === '*' || preOrigin === PROBE_ORIGIN);
      add(
        'sep-2127-cors-preflight',
        preOk,
        `Preflight answered HTTP ${pre.statusCode} with Access-Control-Allow-Origin ${JSON.stringify(preOrigin ?? null)}`
      );
      const methods = tokens(
        header(pre.headers, 'access-control-allow-methods')
      );
      add(
        'sep-2127-cors-allow-methods',
        methods.includes('get') || methods.includes('*'),
        `Preflight Access-Control-Allow-Methods ${JSON.stringify(methods.join(', ') || null)} does not include GET`
      );
      const allowHeaders = tokens(
        header(pre.headers, 'access-control-allow-headers')
      );
      const missing = ['content-type', 'if-none-match'].filter(
        (h) => !allowHeaders.includes(h) && !allowHeaders.includes('*')
      );
      add(
        'sep-2127-cors-allow-headers',
        missing.length === 0,
        `Preflight Access-Control-Allow-Headers ${JSON.stringify(allowHeaders.join(', ') || null)} does not include ${missing.join(' and ')}`
      );
    }

    // --- sep-2127-cache-control, sep-2127-etag, sep-2127-if-none-match (SHOULD) ---
    // The spec's sentence is "SHOULD include caching headers"; the value
    // `public, max-age=3600` is the code block under it. Graded as that exact
    // pair per conformance#605 ("both public and max-age=3600 should be
    // graded"); the message says it is the spec's example.
    const cacheControl = header(res.headers, 'cache-control') ?? '';
    const directives = cacheControl.split(',').map((d) =>
      d
        .trim()
        .toLowerCase()
        .replace(/\s*=\s*/, '=')
    );
    add(
      'sep-2127-cache-control',
      directives.includes('public') && directives.includes('max-age=3600'),
      `${cacheControl.trim() ? `Cache-Control is "${cacheControl.trim()}"` : 'The card response has no Cache-Control header'}; the spec shows \`Cache-Control: public, max-age=3600\` in a code block under "Server Card hosts SHOULD include caching headers"`,
      { cacheControl: cacheControl.trim() || null }
    );
    const etag = header(res.headers, 'etag');
    add('sep-2127-etag', Boolean(etag), 'The card response has no ETag');
    if (!etag) {
      untestable(
        'sep-2127-if-none-match',
        'the card response has no ETag to revalidate'
      );
    } else {
      try {
        // Revalidated where the card is served (after same-origin redirects).
        const again = await request(cardUrl, {
          method: 'GET',
          headers: { accept: SERVER_CARD_MEDIA_TYPE, 'if-none-match': etag }
        });
        await again.body.dump();
        add(
          'sep-2127-if-none-match',
          again.statusCode === 304,
          `If-None-Match ${etag} answered HTTP ${again.statusCode}, not 304`
        );
      } catch (e) {
        untestable(
          'sep-2127-if-none-match',
          `the revalidation GET failed: ${errorText(e)}`
        );
      }
    }

    // === Consistency with runtime behavior: the card vs server/discover ===
    const consistency: CheckId[] = [
      'sep-2127-consistent-transport',
      'sep-2127-consistent-protocol-version',
      'sep-2127-consistent-version',
      'sep-2127-consistent-name',
      'sep-2127-consistent-title',
      'sep-2127-consistent-description'
    ];
    if (!card) {
      for (const id of consistency)
        untestable(id, 'there is no card object to compare with the server');
      return checks;
    }

    let discovered: Json;
    try {
      const conn = await ctx.connect();
      try {
        discovered = await conn.discover();
      } finally {
        await conn.close();
      }
    } catch (e) {
      const reason = `server/discover failed: ${errorText(e)}`;
      for (const id of consistency) untestable(id, reason);
      return checks;
    }
    const meta = isObject(discovered._meta) ? discovered._meta : {};
    const serverInfo: Json = isObject(
      meta['io.modelcontextprotocol/serverInfo']
    )
      ? meta['io.modelcontextprotocol/serverInfo']
      : isObject(discovered.serverInfo)
        ? discovered.serverInfo
        : {};
    const supportedVersions = Array.isArray(discovered.supportedVersions)
      ? discovered.supportedVersions.filter(
          (v): v is string => typeof v === 'string'
        )
      : undefined;

    // --- sep-2127-consistent-transport ---
    // The first remotes[] entry for this URL is compared; a card listing two
    // transports at one URL is judged on the first.
    const remote = Array.isArray(card.remotes)
      ? card.remotes
          .filter(isObject)
          .find((r) => sameEndpoint(r.url, ctx.serverUrl))
      : undefined;
    if (!remote) {
      skip(
        'sep-2127-consistent-transport',
        `The card declares no remote for ${ctx.serverUrl}`
      );
    } else {
      add(
        'sep-2127-consistent-transport',
        remote.type === 'streamable-http',
        `The card's remote for this endpoint says type ${JSON.stringify(remote.type)}; it answered server/discover over Streamable HTTP`
      );
    }

    // --- sep-2127-consistent-protocol-version ---
    const listed =
      remote && Array.isArray(remote.supportedProtocolVersions)
        ? remote.supportedProtocolVersions.filter(
            (v): v is string => typeof v === 'string'
          )
        : undefined;
    if (!listed) {
      skip(
        'sep-2127-consistent-protocol-version',
        "The card's remote for this endpoint lists no supportedProtocolVersions"
      );
    } else if (!supportedVersions) {
      untestable(
        'sep-2127-consistent-protocol-version',
        'server/discover returned no supportedVersions'
      );
    } else {
      const extra = listed.filter((v) => !supportedVersions.includes(v));
      add(
        'sep-2127-consistent-protocol-version',
        extra.length === 0,
        `The card lists ${extra.join(', ')}, which server/discover does not (server: ${supportedVersions.join(', ')})`,
        { card: listed, server: supportedVersions }
      );
    }

    // --- sep-2127-consistent-version / -title / -description ---
    const compare = (
      id: CheckId,
      field: 'version' | 'title' | 'description'
    ) => {
      const mine = card![field];
      const theirs = serverInfo[field];
      if (typeof mine !== 'string' || typeof theirs !== 'string') {
        skip(
          id,
          `The card or serverInfo sets no ${field}, so there is nothing to contradict`
        );
      } else {
        add(
          id,
          mine === theirs,
          `The card's ${field} ${JSON.stringify(mine)} contradicts serverInfo.${field} ${JSON.stringify(theirs)}`
        );
      }
    };
    compare('sep-2127-consistent-version', 'version');

    // --- sep-2127-consistent-name: only a reverse-DNS serverInfo.name can contradict the card's ---
    if (
      typeof serverInfo.name !== 'string' ||
      !REVERSE_DNS_NAME.test(serverInfo.name)
    ) {
      skip(
        'sep-2127-consistent-name',
        'serverInfo.name is not reverse-DNS, so it cannot contradict the card name'
      );
    } else {
      add(
        'sep-2127-consistent-name',
        serverInfo.name === card.name,
        `The card's name ${JSON.stringify(card.name)} contradicts serverInfo.name ${JSON.stringify(serverInfo.name)}`
      );
    }
    compare('sep-2127-consistent-title', 'title');
    compare('sep-2127-consistent-description', 'description');

    return checks;
  }
}
