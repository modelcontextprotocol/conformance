import { describe, expect, it, vi } from 'vitest';
import { DRAFT_PROTOCOL_VERSION, LATEST_SPEC_VERSION } from '../types';
import { parseSdkSpec } from './checkout';
import { lookupBuiltinConfig, KNOWN_SDKS } from './known-sdks';
import { SdkConfigSchema, resolveConfigForSpec } from './config';
import { impliedSpecVersion } from './index';

describe('parseSdkSpec', () => {
  it('leaves ref undefined when omitted (resolved later via defaultRef/main)', () => {
    expect(parseSdkSpec('typescript-sdk')).toEqual({
      name: 'typescript-sdk'
    });
  });

  it('splits name@ref', () => {
    expect(parseSdkSpec('typescript-sdk@v1.29.0')).toEqual({
      name: 'typescript-sdk',
      ref: 'v1.29.0'
    });
  });

  it('handles owner/repo@ref', () => {
    expect(parseSdkSpec('someorg/some-sdk@abc123')).toEqual({
      name: 'someorg/some-sdk',
      ref: 'abc123'
    });
  });

  it('treats leading @ as part of the name', () => {
    expect(parseSdkSpec('@scope/pkg')).toEqual({
      name: '@scope/pkg'
    });
  });

  it('treats a trailing @ as no ref (falls through to defaultRef/main)', () => {
    expect(parseSdkSpec('typescript-sdk@')).toEqual({ name: 'typescript-sdk' });
  });
});

describe('SdkConfigSchema', () => {
  it('accepts a minimal client-only config', () => {
    const cfg = SdkConfigSchema.parse({
      client: { command: 'tsx fixture.ts' }
    });
    expect(cfg.client?.command).toBe('tsx fixture.ts');
    expect(cfg.server).toBeUndefined();
  });

  it('accepts an optional specVersion default', () => {
    const cfg = SdkConfigSchema.parse({
      client: { command: 'tsx fixture.ts' },
      specVersion: '2025-11-25'
    });
    expect(cfg.specVersion).toBe('2025-11-25');
  });

  it('rejects server config without a url', () => {
    expect(() =>
      SdkConfigSchema.parse({ server: { command: 'tsx server.ts' } })
    ).toThrow();
  });
});

describe('lookupBuiltinConfig', () => {
  it('finds an SDK by bare name', () => {
    expect(lookupBuiltinConfig('typescript-sdk')?.client?.command).toBeTruthy();
  });

  it('strips owner/ prefix and path segments', () => {
    expect(lookupBuiltinConfig('modelcontextprotocol/typescript-sdk')).toBe(
      KNOWN_SDKS['typescript-sdk']
    );
    expect(lookupBuiltinConfig('/some/path/to/go-sdk')).toBe(
      KNOWN_SDKS['go-sdk']
    );
  });

  it('returns null for unknown SDKs', () => {
    expect(lookupBuiltinConfig('kotlin-sdk')).toBeNull();
  });

  it('exposes python-sdk-v1 with repo + defaultRef + specVersion and both commands', () => {
    const py = lookupBuiltinConfig('python-sdk-v1');
    expect(py?.repo).toBe('python-sdk');
    expect(py?.defaultRef).toBe('v1.x');
    expect(py?.specVersion).toBe('2025-11-25');
    expect(py?.client?.command).toContain('client.py');
    expect(py?.server?.command).toContain('mcp-everything-server');
    expect(py?.server?.url).toBe('http://localhost:3000/mcp');
  });

  it('exposes the typescript-sdk-v1 alias with repo + defaultRef', () => {
    const v1 = lookupBuiltinConfig('typescript-sdk-v1');
    expect(v1?.repo).toBe('typescript-sdk');
    expect(v1?.defaultRef).toBe('v1.x');
  });

  it('typescript-sdk-v1 defaults to the latest dated spec version', () => {
    expect(lookupBuiltinConfig('typescript-sdk-v1')?.specVersion).toBe(
      '2025-11-25'
    );
  });

  it('bare typescript-sdk (v2) has no defaultRef or specVersion default', () => {
    expect(lookupBuiltinConfig('typescript-sdk')?.defaultRef).toBeUndefined();
    expect(lookupBuiltinConfig('typescript-sdk')?.specVersion).toBeUndefined();
  });

  it('go-sdk exposes both fixtures from conformance/ and a baseline', () => {
    const go = lookupBuiltinConfig('go-sdk');
    expect(go?.build).toContain('./conformance/everything-server');
    expect(go?.build).toContain('./conformance/everything-client');
    expect(go?.client?.command).toBe('./.conformance-client');
    expect(go?.server?.url).toBe('http://localhost:3000');
    expect(go?.expectedFailures).toBe('conformance/baseline.yml');
  });

  it('exposes python-sdk (main) with both commands and no ref/spec pin', () => {
    const py = lookupBuiltinConfig('python-sdk');
    expect(py?.repo).toBeUndefined();
    expect(py?.defaultRef).toBeUndefined();
    expect(py?.specVersion).toBeUndefined();
    expect(py?.client?.command).toContain('client.py');
    expect(py?.server?.command).toContain('mcp-everything-server');
    expect(py?.server?.url).toBe('http://localhost:3000/mcp');
  });

  it('exposes csharp-sdk with dotnet fixtures and the scenario-argv bridge', () => {
    const cs = lookupBuiltinConfig('csharp-sdk');
    expect(cs?.build).toContain('ModelContextProtocol.ConformanceClient');
    expect(cs?.build).toContain('ModelContextProtocol.ConformanceServer');
    // The C# client takes the scenario as argv[0]; the command bridges the
    // MCP_CONFORMANCE_SCENARIO env var into it.
    expect(cs?.client?.command).toContain('$MCP_CONFORMANCE_SCENARIO');
    expect(cs?.server?.url).toBe('http://localhost:3000');
  });

  it('exposes rust-sdk with the mcp-conformance fixture bins', () => {
    const rs = lookupBuiltinConfig('rust-sdk');
    expect(rs?.build).toBe('cargo build -p mcp-conformance');
    expect(rs?.client?.command).toBe('./target/debug/conformance-client');
    expect(rs?.server?.command).toContain('conformance-server');
    expect(rs?.server?.url).toBe('http://localhost:3000/mcp');
  });

  it('exposes ruby-sdk with the conformance/ fixtures and a baseline', () => {
    const rb = lookupBuiltinConfig('ruby-sdk');
    expect(rb?.build).toBe('bundle install');
    expect(rb?.client?.command).toBe('bundle exec ruby conformance/client.rb');
    expect(rb?.server?.command).toBe(
      'PORT=3000 bundle exec rake conformance:server'
    );
    expect(rb?.server?.url).toBe('http://localhost:3000/mcp');
    expect(rb?.expectedFailures).toBe('conformance/expected_failures.yml');
    // One dual-era server serves every revision, so no per-spec overrides.
    expect(rb?.specOverrides).toBeUndefined();
  });

  it('exposes swift-sdk with the SwiftPM everything fixtures', () => {
    const sw = lookupBuiltinConfig('swift-sdk');
    expect(sw?.build).toContain('mcp-everything-client');
    expect(sw?.build).toContain('mcp-everything-server');
    // SwiftPM writes to a per-triple dir but keeps a .build/debug symlink to
    // it, so these paths stay portable across host architectures.
    expect(sw?.client?.command).toBe('./.build/debug/mcp-everything-client');
    // The server defaults to 3001; --port pins it to the 3000 convention.
    expect(sw?.server?.command).toContain('--port 3000');
    expect(sw?.server?.url).toBe('http://localhost:3000/mcp');
  });

  it('every built-in entry validates against SdkConfigSchema', () => {
    for (const [name, cfg] of Object.entries(KNOWN_SDKS)) {
      expect(() => SdkConfigSchema.parse(cfg), name).not.toThrow();
    }
  });
});

describe('resolveConfigForSpec', () => {
  it("rejects a 'draft' or typo'd specOverrides key at schema level", () => {
    const bad = {
      server: { command: 'x', url: 'http://localhost:3000' },
      specOverrides: { draft: { server: { command: 'y' } } }
    };
    expect(() => SdkConfigSchema.parse(bad)).toThrow(
      /not a dated spec version/
    );
    const typo = { ...bad, specOverrides: { '2026-7-28': {} } };
    expect(() => SdkConfigSchema.parse(typo)).toThrow(
      /not a dated spec version/
    );
  });

  it("resolves a 'draft' run through the draft's wire version", () => {
    // The draft currently shares 2026-07-28's wire string, so a draft run
    // reuses that revision's invocation rather than matching nothing.
    const resolved = resolveConfigForSpec(KNOWN_SDKS['go-sdk'], 'draft');
    expect(resolved.server?.command).toBe(
      resolveConfigForSpec(KNOWN_SDKS['go-sdk'], DRAFT_PROTOCOL_VERSION).server
        ?.command
    );
  });

  it("falls back to the latest release's overlay when the draft's wire version has no entry", async () => {
    // Once the spec repo gives the draft its own marker, the draft's wire
    // string is no longer a dated specOverrides key. Simulate that by
    // re-evaluating the modules against a vendored draft schema that
    // declares one.
    vi.resetModules();
    vi.doMock('../spec-types/draft', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../spec-types/draft')>()),
      LATEST_PROTOCOL_VERSION: 'DRAFT-2099-v1'
    }));
    try {
      const types = await import('../types');
      const config = await import('./config');
      expect(types.DRAFT_PROTOCOL_VERSION).toBe('DRAFT-2099-v1');

      const go = KNOWN_SDKS['go-sdk'];
      const resolved = config.resolveConfigForSpec(go, 'draft');
      expect(resolved.server?.command).toBe(
        go.specOverrides?.[LATEST_SPEC_VERSION]?.server?.command
      );
      expect(resolved.server?.command).not.toBe(go.server?.command);
    } finally {
      vi.doUnmock('../spec-types/draft');
      vi.resetModules();
    }
  });

  // A run that names no version targets the latest release, so it gets that
  // release's invocation: before, go-sdk and csharp-sdk were started for the
  // stateful era and failed every 2026-07-28 scenario of a default run.
  it('a run with no version gets the latest release invocation', () => {
    expect(impliedSpecVersion('server')).toBe(LATEST_SPEC_VERSION);
    expect(impliedSpecVersion('client')).toBe(LATEST_SPEC_VERSION);

    const go = resolveConfigForSpec(
      KNOWN_SDKS['go-sdk'],
      impliedSpecVersion('server')
    );
    expect(go.server?.command).not.toContain('-stateless=false');
    const csharp = resolveConfigForSpec(
      KNOWN_SDKS['csharp-sdk'],
      impliedSpecVersion('server')
    );
    expect(csharp.server?.url).toBe('http://localhost:3000/stateless');
  });

  it('a single scenario with no version gets the invocation for the revision it runs at', () => {
    // Removed in 2026-07-28: runs at 2025-11-25, so the stateful server.
    expect(impliedSpecVersion('server', { scenario: 'ping' })).toBe(
      '2025-11-25'
    );
    expect(impliedSpecVersion('client', { scenario: 'initialize' })).toBe(
      '2025-11-25'
    );
    const go = resolveConfigForSpec(
      KNOWN_SDKS['go-sdk'],
      impliedSpecVersion('server', { scenario: 'ping' })
    );
    expect(go.server?.command).toContain('-stateless=false');

    expect(impliedSpecVersion('server', { scenario: 'server-stateless' })).toBe(
      LATEST_SPEC_VERSION
    );
    // The registries are per mode; an unknown name falls back to the latest.
    expect(impliedSpecVersion('client', { scenario: 'ping' })).toBe(
      LATEST_SPEC_VERSION
    );
  });

  it('a named suite with no version follows the client/server command', () => {
    expect(impliedSpecVersion('client', { suite: 'auth' })).toBe(
      LATEST_SPEC_VERSION
    );
    expect(impliedSpecVersion('server', { suite: 'all' })).toBe(
      LATEST_SPEC_VERSION
    );
    // The backcompat pair lives at 2025-03-26 only, so the suite runs there.
    expect(impliedSpecVersion('client', { suite: 'backcompat' })).toBe(
      '2025-03-26'
    );
    // Empty today, and an unknown suite is the child command's error.
    expect(impliedSpecVersion('server', { suite: 'draft' })).toBe(
      LATEST_SPEC_VERSION
    );
    expect(impliedSpecVersion('client', { suite: 'nope' })).toBe(
      LATEST_SPEC_VERSION
    );
  });

  it('returns the base config when no spec version is given', () => {
    const go = KNOWN_SDKS['go-sdk'];
    expect(resolveConfigForSpec(go, undefined)).toBe(go);
  });

  it('returns the base config for a version with no override', () => {
    const go = KNOWN_SDKS['go-sdk'];
    expect(resolveConfigForSpec(go, '2025-11-25')).toBe(go);
  });

  it('swaps the whole server command for go-sdk at 2026-07-28', () => {
    const resolved = resolveConfigForSpec(KNOWN_SDKS['go-sdk'], '2026-07-28');
    expect(resolved.server?.command).toBe(
      './.conformance-server -http=localhost:3000'
    );
    // untouched fields carry through
    expect(resolved.server?.url).toBe('http://localhost:3000');
    expect(resolved.client?.command).toBe('./.conformance-client');
    expect(resolved.expectedFailures).toBe('conformance/baseline.yml');
  });

  it('merges a partial server override (csharp url) over the base command', () => {
    const resolved = resolveConfigForSpec(
      KNOWN_SDKS['csharp-sdk'],
      '2026-07-28'
    );
    expect(resolved.server?.url).toBe('http://localhost:3000/stateless');
    expect(resolved.server?.command).toContain(
      'ModelContextProtocol.ConformanceServer.dll'
    );
  });

  it('swaps the expected-failures baseline for python-sdk at 2026-07-28', () => {
    const resolved = resolveConfigForSpec(
      KNOWN_SDKS['python-sdk'],
      '2026-07-28'
    );
    expect(resolved.expectedFailures).toBe(
      '.github/actions/conformance/expected-failures.2026-07-28.yml'
    );
    expect(resolved.server?.command).toContain('mcp-everything-server');
  });

  it('runs rust-sdk with the same default server at every revision', () => {
    // Mirrors rust-sdk's own CI, which starts one un-flagged server and runs
    // both the 2025-11-25 and 2026-07-28 legs against it. A STATELESS=1
    // override here forced the 2026 leg onto a mode that CI never exercises
    // and that fails its SEP-2575 input-required scenarios.
    for (const rev of ['2025-11-25', '2026-07-28']) {
      const resolved = resolveConfigForSpec(KNOWN_SDKS['rust-sdk'], rev);
      expect(resolved.server?.command).toBe(
        'PORT=3000 ./target/debug/conformance-server'
      );
    }
  });

  it('does not mutate the base entry', () => {
    const go = KNOWN_SDKS['go-sdk'];
    const before = JSON.stringify(go);
    resolveConfigForSpec(go, '2026-07-28');
    expect(JSON.stringify(go)).toBe(before);
  });
});
