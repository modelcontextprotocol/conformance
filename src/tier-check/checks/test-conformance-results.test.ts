import { describe, expect, it } from 'vitest';
import { expectedUnfrozenScenarios } from './test-conformance-results';
import {
  listActiveClientScenarios,
  listExtensionScenarios,
  listScenarios
} from '../../scenarios';

// The legs tier-check runs without a requirement set shell out to
// `server` (active suite) and `client --suite all`. What it then expects
// back has to be what those commands select, or every scenario they leave
// out is reported as failed.
describe('expectedUnfrozenScenarios', () => {
  it('server leg with no version expects the active suite at the latest release', () => {
    const expected = expectedUnfrozenScenarios('server');
    const active = listActiveClientScenarios();
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(active.length);
    expect(active).toEqual(expect.arrayContaining(expected));
    expect(expected).toContain('server-stateless');
    // Removed in 2026-07-28: a run with no version leaves these out.
    expect(expected).not.toContain('ping');
    expect(expected).not.toContain('server-initialize');
  });

  it('client leg with no version expects the latest release plus extensions', () => {
    const expected = expectedUnfrozenScenarios('client');
    expect(listScenarios()).toEqual(expect.arrayContaining(expected));
    expect(expected).toContain('tools_call');
    expect(expected).toEqual(expect.arrayContaining(listExtensionScenarios()));
    expect(expected).not.toContain('initialize');
    expect(expected).not.toContain('auth/2025-03-26-oauth-metadata-backcompat');
  });

  it('a named version expects the suite at that revision', () => {
    const server = expectedUnfrozenScenarios('server', '2025-11-25');
    expect(server).toContain('ping');
    expect(server).not.toContain('server-stateless');
    expect(listActiveClientScenarios()).toEqual(expect.arrayContaining(server));

    const client = expectedUnfrozenScenarios('client', '2025-11-25');
    expect(client).toContain('initialize');
    // Extensions are off the timeline, so a named version never selects them.
    for (const name of listExtensionScenarios()) {
      expect(client).not.toContain(name);
    }
  });
});
