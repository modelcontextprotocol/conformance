import { testScenarioContext } from '../../mock-server/testing';
import { describe, test, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  runClientAgainstScenario,
  InlineClientRunner
} from './auth/test_helpers/testClient';
import { JsonSchemaRefDerefScenario } from './json-schema-ref-deref';
import { getScenario } from '../index';
import { sendStatelessRequest } from '../../connection/stateless';
// Stateless-lifecycle tests pin the first stateless release.
const STATELESS = '2026-07-28' as const;

/**
 * SEP-2106: implementations MUST NOT automatically dereference $ref values
 * that resolve to a network URI.
 *
 * Positive: a compliant client lists tools and never touches the canary URL.
 * Negative: a client that walks tool schemas and fetches network $refs must
 * produce a FAILURE for sep-2106-no-network-ref-deref.
 */

interface NetworkRef {
  /** The `$ref` string as written in the schema. */
  ref: string;
  /** Absolute http(s) URL it resolves to. */
  url: string;
}

function resolveUrl(ref: string, base?: string): URL | undefined {
  try {
    return new URL(ref, base);
  } catch {
    return undefined;
  }
}

/**
 * Recursively collect `$ref` values that resolve to network URIs, resolving
 * relative refs against the nearest enclosing `$id` (JSON Schema 2020-12
 * Section 8.2.1). Same-document `#...` refs are skipped.
 */
function collectNetworkRefs(
  node: unknown,
  baseUri?: string,
  out: NetworkRef[] = []
): NetworkRef[] {
  if (Array.isArray(node)) {
    for (const item of node) collectNetworkRefs(item, baseUri, out);
    return out;
  }
  if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    const base =
      typeof record.$id === 'string'
        ? (resolveUrl(record.$id, baseUri)?.href ?? baseUri)
        : baseUri;
    for (const [key, value] of Object.entries(record)) {
      if (key === '$ref' && typeof value === 'string') {
        if (value.startsWith('#')) continue;
        const url = resolveUrl(value, base);
        if (url?.protocol === 'http:' || url?.protocol === 'https:') {
          out.push({ ref: value, url: url.href });
        }
      } else {
        collectNetworkRefs(value, base, out);
      }
    }
  }
  return out;
}

async function compliantClient(serverUrl: string): Promise<void> {
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: {} }
  );
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl));
  await client.connect(transport);
  await client.listTools();
  await transport.close();
}

/**
 * Builds a client that lists tools and fetches every network `$ref` that
 * passes `shouldFetch`. This is exactly the behavior SEP-2106 forbids.
 */
function fetchingClient(
  name: string,
  shouldFetch: (ref: NetworkRef) => boolean = () => true
): (serverUrl: string) => Promise<void> {
  return async (serverUrl) => {
    const client = new Client({ name, version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(serverUrl));
    await client.connect(transport);
    const result = await client.listTools();
    for (const tool of result.tools ?? []) {
      for (const ref of collectNetworkRefs(tool.inputSchema)) {
        if (shouldFetch(ref)) await fetch(ref.url);
      }
    }
    await transport.close();
  };
}

const dereferencingClient = fetchingClient('deref-client');

/**
 * Naive guard: rejects literal http(s) `$ref` strings, but a relative `$ref`
 * under an http `$id` still reaches the network.
 */
const prefixFilteringClient = fetchingClient(
  'prefix-filter-client',
  ({ ref }) => !/^https?:/i.test(ref)
);

/**
 * SEP-2575 stateless client: probe `server/discover` first, then honor the
 * negotiated protocol version on subsequent requests. Regression client for
 * issue #397 — the scenario's hand-rolled `server/discover` advertises the
 * run's (stateless) version, so the pinned SDK transport must not reject that
 * version's MCP-Protocol-Version header on the follow-up tools/list.
 */
async function statelessClient(serverUrl: string): Promise<void> {
  const discover = await sendStatelessRequest(serverUrl, 'server/discover');
  const supportedVersions = (
    discover.body?.result as { supportedVersions?: string[] } | undefined
  )?.supportedVersions;
  if (!supportedVersions?.includes(STATELESS)) {
    throw new Error(
      `server/discover did not advertise ${STATELESS}: ` +
        JSON.stringify(supportedVersions)
    );
  }

  // Send MCP-Protocol-Version: <negotiated> — exactly what a client that
  // honors the negotiated version would do.
  const tools = await sendStatelessRequest(serverUrl, 'tools/list', undefined, {
    specVersion: STATELESS
  });
  if (tools.status !== 200 || tools.body?.result === undefined) {
    throw new Error(
      `tools/list with the negotiated version failed: HTTP ${tools.status} ` +
        JSON.stringify(tools.body ?? tools.text)
    );
  }
}

describe('json-schema-ref-no-deref (SEP-2106)', () => {
  test('scenario is registered', () => {
    expect(getScenario('json-schema-ref-no-deref')).toBeDefined();
  });

  test('compliant client passes: network $ref is not fetched', async () => {
    await runClientAgainstScenario(
      new InlineClientRunner(compliantClient),
      'json-schema-ref-no-deref'
    );
  });

  test('stateless client passes: negotiated version reaches tools/list (issue #397)', async () => {
    await runClientAgainstScenario(
      new InlineClientRunner(statelessClient),
      'json-schema-ref-no-deref',
      { specVersion: STATELESS }
    );
  });

  test('dereferencing client fails: canary fetch is detected', async () => {
    await runClientAgainstScenario(
      new InlineClientRunner(dereferencingClient),
      'json-schema-ref-no-deref',
      { expectedFailureSlugs: ['sep-2106-no-network-ref-deref'] }
    );
  });

  test('prefix-filtering client fails: relative $ref under http $id is detected', async () => {
    const scenario = new JsonSchemaRefDerefScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      await prefixFilteringClient(serverUrl);
      const check = scenario
        .getChecks()
        .find((c) => c.id === 'sep-2106-no-network-ref-deref');
      expect(check?.status).toBe('FAILURE');
      expect(check?.details?.canaryRequests).toEqual([
        expect.objectContaining({
          path: '/canary/relative-profile-schema.json'
        })
      ]);
    } finally {
      await scenario.stop();
    }
  });

  test('client that never lists tools fails: requirement cannot be evaluated', async () => {
    const scenario = new JsonSchemaRefDerefScenario();
    await scenario.start(testScenarioContext());
    try {
      const checks = scenario.getChecks();
      const check = checks.find(
        (c) => c.id === 'sep-2106-no-network-ref-deref'
      );
      expect(check?.status).toBe('FAILURE');
    } finally {
      await scenario.stop();
    }
  });
});
