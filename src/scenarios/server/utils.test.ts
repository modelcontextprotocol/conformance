import { describe, expect, it } from 'vitest';
import type { Connection, RunContext } from '../../connection';
import { DRAFT_PROTOCOL_VERSION, type SpecVersion } from '../../types';
import { CompletionCompleteScenario } from './utils';

function completionContext(
  specVersion: SpecVersion,
  capabilities: Record<string, unknown>
): RunContext {
  const connection: Connection = {
    notifications: [],
    request: (async () => ({
      completion: { values: [] }
    })) as Connection['request'],
    discover: async () => ({ capabilities }),
    close: async () => {}
  };

  return {
    serverUrl: 'http://example.test/mcp',
    specVersion,
    connect: async () => connection
  };
}

describe.each([
  ['2025-06-18', 'initialize'],
  ['2025-11-25', 'initialize'],
  [DRAFT_PROTOCOL_VERSION, 'server/discover']
] as const)('CompletionCompleteScenario on %s', (specVersion, method) => {
  it(`passes when ${method} declares completions`, async () => {
    const checks = await new CompletionCompleteScenario().run(
      completionContext(specVersion, { completions: {} })
    );

    expect(checks).toMatchObject([
      { id: 'completion-complete', status: 'SUCCESS' }
    ]);
  });

  it(`fails when completion succeeds but ${method} omits completions`, async () => {
    const checks = await new CompletionCompleteScenario().run(
      completionContext(specVersion, {})
    );

    expect(checks).toMatchObject([
      {
        id: 'completion-complete',
        status: 'FAILURE',
        errorMessage: `Missing capabilities.completions in ${method}`
      }
    ]);
  });
});
