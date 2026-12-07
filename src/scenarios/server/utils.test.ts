import { describe, expect, it } from 'vitest';
import type { Connection, RunContext } from '../../connection';
import { DRAFT_PROTOCOL_VERSION } from '../../types';
import { CompletionCompleteScenario } from './utils';

function completionContext(capabilities: Record<string, unknown>): RunContext {
  const connection: Connection = {
    notifications: [],
    request: (async () => ({
      completion: { values: ['test-value'] }
    })) as Connection['request'],
    discover: async () => ({ capabilities }),
    close: async () => {}
  };

  return {
    serverUrl: 'http://example.test/mcp',
    specVersion: DRAFT_PROTOCOL_VERSION,
    connect: async () => connection
  };
}

describe('CompletionCompleteScenario', () => {
  it('passes when the server advertises completions', async () => {
    const checks = await new CompletionCompleteScenario().run(
      completionContext({ completions: {} })
    );

    expect(checks).toMatchObject([
      { id: 'completion-complete', status: 'SUCCESS' }
    ]);
  });

  it('fails when completion succeeds without a capability declaration', async () => {
    const checks = await new CompletionCompleteScenario().run(
      completionContext({})
    );

    expect(checks).toMatchObject([
      { id: 'completion-complete', status: 'FAILURE' }
    ]);
    expect(checks[0]?.errorMessage).toContain('capabilities.completions');
  });
});
