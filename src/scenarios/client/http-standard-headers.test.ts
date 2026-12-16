import { testScenarioContext } from '../../mock-server/testing';
import { describe, it, expect } from 'vitest';
import { HttpStandardHeadersScenario } from './http-standard-headers';
import { runClient as sep3609BrokenClient } from '../../../examples/clients/typescript/sep-3609-broken-client';
import {
  DATED_SPEC_VERSIONS,
  DRAFT_SPEC_VERSION,
  type ConformanceCheck,
  type SpecVersion
} from '../../types';

/**
 * Negative test for SEP-2243 standard-header checks: a client that omits
 * Mcp-Method on a POST must produce a FAILURE row, and one that includes it
 * must produce SUCCESS. Pins the check id so coverage is tracked.
 */
describe('HttpStandardHeadersScenario (SEP-2243) — negative', () => {
  async function postInitialize(
    serverUrl: string,
    extraHeaders: Record<string, string>
  ): Promise<void> {
    await fetch(serverUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...extraHeaders
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2026-07-28',
          clientInfo: { name: 'neg-test', version: '0' },
          capabilities: {}
        }
      })
    });
  }

  // The coarse check id is emitted once per method/name case, so we narrow to
  // the initialize Mcp-Method emission via its (case-specific) name.
  const COARSE_ID = 'sep-2243-client-includes-standard-headers';
  const INIT_METHOD_NAME = 'ClientMcpMethodHeader_initialize';

  it('FAILs the initialize Mcp-Method emission when Mcp-Method is missing', async () => {
    const scenario = new HttpStandardHeadersScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      await postInitialize(serverUrl, {}); // no Mcp-Method header
      const checks = scenario.getChecks();
      const check = checks.find(
        (c) => c.id === COARSE_ID && c.name === INIT_METHOD_NAME
      );
      expect(check?.status).toBe('FAILURE');
    } finally {
      await scenario.stop();
    }
  });

  it('SUCCEEDs the initialize Mcp-Method emission when Mcp-Method matches', async () => {
    const scenario = new HttpStandardHeadersScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      await postInitialize(serverUrl, { 'Mcp-Method': 'initialize' });
      const checks = scenario.getChecks();
      const check = checks.find(
        (c) => c.id === COARSE_ID && c.name === INIT_METHOD_NAME
      );
      expect(check?.status).toBe('SUCCESS');
    } finally {
      await scenario.stop();
    }
  });

  it('getChecks() is idempotent', async () => {
    const scenario = new HttpStandardHeadersScenario();
    const { serverUrl } = await scenario.start(testScenarioContext());
    try {
      await postInitialize(serverUrl, { 'Mcp-Method': 'initialize' });
      const first = scenario.getChecks();
      const second = scenario.getChecks();
      expect(second.length).toBe(first.length);
    } finally {
      await scenario.stop();
    }
  });
});

/**
 * SEP-3609: every POST a client sends uses Content-Type: application/json,
 * ignoring parameters. The check is one row over the whole run and exists
 * only at the draft.
 */
describe('HttpStandardHeadersScenario (SEP-3609) — client Content-Type', () => {
  const CHECK_ID = 'sep-3609-client-content-type';

  async function runScenario(
    specVersion: SpecVersion,
    client: (serverUrl: string) => Promise<void>
  ): Promise<ConformanceCheck[]> {
    const scenario = new HttpStandardHeadersScenario();
    const { serverUrl } = await scenario.start(
      testScenarioContext(specVersion)
    );
    try {
      await client(serverUrl);
      return scenario.getChecks();
    } finally {
      await scenario.stop();
    }
  }

  async function postToolsList(
    serverUrl: string,
    contentType: string
  ): Promise<void> {
    await fetch(serverUrl, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        Accept: 'application/json, text/event-stream',
        'Mcp-Method': 'tools/list'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
  }

  it('FAILs against the broken client, and fails nothing else', async () => {
    const checks = await runScenario(DRAFT_SPEC_VERSION, sep3609BrokenClient);

    const check = checks.find((c) => c.id === CHECK_ID);
    expect(check?.status).toBe('FAILURE');
    expect(check?.errorMessage).toContain('text/plain');
    expect(check?.details).toMatchObject({
      postCount: 3,
      offendingContentTypes: ['text/plain', 'text/plain', 'text/plain']
    });
    expect(check?.details?.untestable).toBeUndefined();

    // The fixture's only defect is the Content-Type, so its requests were
    // served and no other check failed.
    const failed = checks.filter(
      (c) => c.status === 'FAILURE' || c.status === 'WARNING'
    );
    expect(failed.map((c) => c.id)).toEqual([CHECK_ID]);
  });

  it('SUCCEEDs when every POST is application/json, with or without parameters', async () => {
    const checks = await runScenario(DRAFT_SPEC_VERSION, async (serverUrl) => {
      await postToolsList(serverUrl, 'application/json');
      await postToolsList(serverUrl, 'application/json; charset=utf-8');
    });

    const emitted = checks.filter((c) => c.id === CHECK_ID);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].status).toBe('SUCCESS');
    expect(emitted[0].details).toMatchObject({ postCount: 2 });
  });

  it('FAILs when one POST among conformant ones uses another media type', async () => {
    const checks = await runScenario(DRAFT_SPEC_VERSION, async (serverUrl) => {
      await postToolsList(serverUrl, 'application/json');
      await postToolsList(serverUrl, 'text/plain; x=application/json');
    });

    const check = checks.find((c) => c.id === CHECK_ID);
    expect(check?.status).toBe('FAILURE');
    expect(check?.details).toMatchObject({
      postCount: 2,
      offendingContentTypes: ['text/plain; x=application/json']
    });
  });

  it('FAILs as not testable when the client sends no POST', async () => {
    const checks = await runScenario(DRAFT_SPEC_VERSION, async () => {});

    const check = checks.find((c) => c.id === CHECK_ID);
    expect(check?.status).toBe('FAILURE');
    expect(check?.details?.untestable).toBe(true);
  });

  it.each(DATED_SPEC_VERSIONS)(
    'is not emitted at %s, even against the broken client',
    async (specVersion) => {
      const checks = await runScenario(specVersion, sep3609BrokenClient);

      expect(checks.length).toBeGreaterThan(0);
      expect(checks.filter((c) => c.id.startsWith('sep-3609-'))).toEqual([]);
    }
  );
});
