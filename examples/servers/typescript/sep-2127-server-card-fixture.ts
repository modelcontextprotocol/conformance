#!/usr/bin/env node

/**
 * Fixture for the SEP-2127 Server Card scenario (sep-2127-server-card).
 * Each prefix gives a different answer at <prefix>/mcp/server-card; the ones
 * that host a card also answer server/discover at <prefix>/mcp:
 *
 * - /good/mcp        — a correct card, served correctly, that agrees with
 *                      server/discover on every field the scenario compares.
 * - /html/mcp        — the card location answers 200 with an HTML page, no
 *                      CORS and no Cache-Control (a catch-all page, not a card).
 *                      Express still adds an ETag and answers If-None-Match.
 * - /contradict/mcp  — a valid card with the required CORS headers that
 *                      contradicts server/discover: transport, protocol
 *                      versions, version, reverse-DNS name, title, description.
 * - /cache/mcp, /cachepub/mcp, /cacheage/mcp, /cachemixed/mcp — a good card
 *                      with Cache-Control `max-age=600`, `public, max-age=600`,
 *                      `max-age=3600`, and `Public, Max-Age=3600, must-revalidate`.
 * - /none/mcp        — no card (404): the optional feature is not offered.
 * - /nomethod/mcp, /badrequest/mcp, /notacceptable/mcp, /gone/mcp — 405, 400,
 *                      406 and 410: also no card offered (an MCP handler that
 *                      owns the whole /mcp/ prefix answers 400 there).
 * - /originguard/mcp — no card; 403 to any request with a foreign Origin, as a
 *                      DNS-rebinding guard on the whole prefix does, else 404.
 * - /origin403/mcp   — a good card, but 403 to a GET with a foreign Origin.
 * - /corswithorigin/mcp — a good card whose GET sends CORS only with an Origin.
 * - /redirect/mcp    — 302 to /good/mcp/server-card on the same origin, with
 *                      CORS on the redirect and its own preflight.
 * - /redirectnocors/mcp — the same redirect with no CORS and no preflight.
 * - /xredirect/mcp   — 302 to the /good card on the other loopback name.
 * - /auth/mcp, /forbidden/mcp, /proxyauth/mcp, /ratelimit/mcp, /broken/mcp —
 *                      401, 403, 407, 429 and 500: unexpected statuses.
 *
 * Run: PORT=3000 npx tsx sep-2127-server-card-fixture.ts
 */

import express from 'express';

const app = express();
app.use(express.json());

const SERVER_INFO = {
  good: {
    name: 'com.example/good-server',
    version: '1.0.0',
    title: 'Good Server',
    description: 'A card that agrees with its server'
  },
  html: { name: 'sep-2127-html', version: '1.0.0' },
  contradict: {
    name: 'com.example/live-server',
    version: '2.0.0',
    title: 'Live Server',
    description: 'What the server says about itself'
  },
  cache: {
    name: 'com.example/cache-server',
    version: '1.0.0',
    title: 'Cache Server',
    description: 'A card served with other caching directives'
  },
  none: { name: 'sep-2127-none', version: '1.0.0' }
} as const;

const CACHE_VARIANTS = {
  cache: 'max-age=600',
  cachepub: 'public, max-age=600',
  cacheage: 'max-age=3600',
  cachemixed: 'Public, Max-Age=3600, must-revalidate'
} as const;

const CORS_VARIANTS = {
  origin403: 'rejectForeign',
  corswithorigin: 'withOrigin'
} as const;

const DISCOVER: [string, object][] = [
  ...Object.entries(SERVER_INFO),
  ...[...Object.keys(CACHE_VARIANTS), ...Object.keys(CORS_VARIANTS)].map(
    (p): [string, object] => [p, SERVER_INFO.cache]
  )
];
for (const [prefix, serverInfo] of DISCOVER) {
  app.post(`/${prefix}/mcp`, (req, res) => {
    const id = req.body?.id ?? null;
    if (req.body?.method !== 'server/discover') {
      res.status(404).json({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' }
      });
      return;
    }
    res.json({
      jsonrpc: '2.0',
      id,
      result: {
        supportedVersions: ['2026-07-28'],
        capabilities: {},
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'public',
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo }
      }
    });
  });
}

/**
 * CORS behaviour of the card GET: 'always' sends the headers on every response;
 * 'withOrigin' only when the request carries an Origin; 'rejectForeign' answers
 * 403 to a foreign Origin (and sends the headers otherwise).
 */
type CardCors = 'always' | 'withOrigin' | 'rejectForeign';
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/** Serve a card at /<prefix>/mcp/server-card with the CORS and caching headers the spec asks for. */
function serveCard(
  prefix: string,
  card: (origin: string) => object,
  {
    cacheControl = 'public, max-age=3600',
    cors = 'always'
  }: { cacheControl?: string; cors?: CardCors } = {}
) {
  const path = `/${prefix}/mcp/server-card`;
  const etag = `"sep-2127-${prefix}"`;
  app.options(path, (_req, res) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Headers': 'Content-Type, If-None-Match'
    });
    res.sendStatus(204);
  });
  app.get(path, (req, res) => {
    const requestOrigin = req.get('origin');
    if (
      cors === 'rejectForeign' &&
      requestOrigin &&
      !LOCAL_ORIGIN.test(requestOrigin)
    ) {
      res.sendStatus(403);
      return;
    }
    if (cors !== 'withOrigin' || requestOrigin) {
      res.set({
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'ETag'
      });
    }
    res.set({ 'Cache-Control': cacheControl, ETag: etag });
    if (req.get('if-none-match') === etag) {
      res.status(304).end();
      return;
    }
    const origin = `${req.protocol}://${req.get('host')}`;
    res
      .type('application/mcp-server-card+json')
      .send(JSON.stringify(card(origin)));
  });
}

const SCHEMA =
  'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

// A card that agrees with server/discover.
serveCard('good', (origin) => ({
  $schema: SCHEMA,
  ...SERVER_INFO.good,
  remotes: [
    {
      type: 'streamable-http',
      url: `${origin}/good/mcp`,
      supportedProtocolVersions: ['2026-07-28']
    }
  ]
}));

// Good cards served with other caching directives than the spec's example.
for (const [prefix, cacheControl] of Object.entries(CACHE_VARIANTS)) {
  serveCard(
    prefix,
    (origin) => ({
      $schema: SCHEMA,
      ...SERVER_INFO.cache,
      remotes: [
        {
          type: 'streamable-http',
          url: `${origin}/${prefix}/mcp`,
          supportedProtocolVersions: ['2026-07-28']
        }
      ]
    }),
    { cacheControl }
  );
}

// Good cards whose CORS depends on the request's Origin.
for (const [prefix, cors] of Object.entries(CORS_VARIANTS)) {
  serveCard(
    prefix,
    (origin) => ({
      $schema: SCHEMA,
      ...SERVER_INFO.cache,
      remotes: [
        {
          type: 'streamable-http',
          url: `${origin}/${prefix}/mcp`,
          supportedProtocolVersions: ['2026-07-28']
        }
      ]
    }),
    { cors }
  );
}

// A well-formed card, served correctly, that contradicts the live server.
serveCard('contradict', (origin) => ({
  $schema: SCHEMA,
  name: 'com.example/card-says-otherwise',
  version: '1.0.0',
  title: 'Card Title',
  description: 'A card that contradicts its server',
  remotes: [
    {
      type: 'sse',
      url: `${origin}/contradict/mcp`,
      supportedProtocolVersions: ['2025-03-26', '2026-07-28']
    }
  ]
}));

// A catch-all web page at the card location: no card, no CORS, no Cache-Control.
app.get('/html/mcp/server-card', (_req, res) => {
  res
    .type('text/html')
    .send('<!doctype html><title>Not a card</title><p>Welcome</p>');
});

// Other client errors at the card location: no card offered, like 404. A
// streamable HTTP handler mounted on the whole /mcp/ prefix answers this way.
app.get('/nomethod/mcp/server-card', (_req, res) => {
  res.status(405).set('Allow', 'POST').end();
});
app.get('/badrequest/mcp/server-card', (_req, res) => {
  res.sendStatus(400);
});
app.get('/notacceptable/mcp/server-card', (_req, res) => {
  res.sendStatus(406);
});
app.get('/gone/mcp/server-card', (_req, res) => {
  res.sendStatus(410);
});

// No card, behind a guard that rejects foreign Origins on the whole prefix.
app.get('/originguard/mcp/server-card', (req, res) => {
  const origin = req.get('origin');
  if (origin && !LOCAL_ORIGIN.test(origin)) {
    res.sendStatus(403);
    return;
  }
  res.sendStatus(404);
});

// Redirects to the /good card. /redirect sends CORS on the redirect and answers
// its own preflight, as a browser needs; /redirectnocors does neither; and
// /xredirect goes to another origin (the other loopback name).
app.options('/redirect/mcp/server-card', (_req, res) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET',
    'Access-Control-Allow-Headers': 'Content-Type, If-None-Match'
  });
  res.sendStatus(204);
});
app.get('/redirect/mcp/server-card', (_req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.redirect(302, '/good/mcp/server-card');
});
app.get('/redirectnocors/mcp/server-card', (_req, res) => {
  res.redirect(302, '/good/mcp/server-card');
});
app.get('/xredirect/mcp/server-card', (req, res) => {
  const [host, port = '80'] = (req.get('host') ?? 'localhost').split(':');
  const other = host === '127.0.0.1' ? 'localhost' : '127.0.0.1';
  res.redirect(302, `http://${other}:${port}/good/mcp/server-card`);
});

// Unexpected statuses at the card location: neither a card nor "no card", so
// they fail.
app.get('/auth/mcp/server-card', (_req, res) => {
  res.status(401).set('WWW-Authenticate', 'Bearer').end();
});
app.get('/forbidden/mcp/server-card', (_req, res) => {
  res.sendStatus(403);
});
app.get('/proxyauth/mcp/server-card', (_req, res) => {
  res.status(407).set('Proxy-Authenticate', 'Basic').end();
});
app.get('/ratelimit/mcp/server-card', (_req, res) => {
  res.status(429).set('Retry-After', '60').end();
});
app.get('/broken/mcp/server-card', (_req, res) => {
  res.sendStatus(500);
});

const PORT = parseInt(process.env.PORT || '3000', 10);
app.listen(PORT, () => {
  console.log(
    `SEP-2127 server card fixture running on http://localhost:${PORT}`
  );
});
