import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import {
  listActiveClientScenarios,
  listClientScenariosForSpec
} from './scenarios';
import { LATEST_SPEC_VERSION } from './types';

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx/cli');

/** Run the CLI from source, as `npm start --` does. */
function cli(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    [tsx, path.join(here, 'index.ts'), ...args],
    { encoding: 'utf8', timeout: 60_000 }
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr
  };
}

const notes = (stderr: string) =>
  stderr.split('\n').filter((line) => line.startsWith('Note:'));

// Nothing listens on port 1, so every scenario fails at once: the run is only
// here to show which scenarios the command selected.
describe('server run with no --spec-version', () => {
  const server = ['server', '--url', 'http://127.0.0.1:1/mcp'];
  const active = listActiveClientScenarios();
  const atLatest = new Set(listClientScenariosForSpec(LATEST_SPEC_VERSION));
  const kept = active.filter((name) => atLatest.has(name));

  it('runs the active suite at the latest release only and notes what it left out', () => {
    const { status, stdout, stderr } = cli(...server);
    expect(kept.length).toBeLessThan(active.length);
    expect(stdout).toContain(`Running active suite (${kept.length} scenarios)`);
    expect(stdout).toContain('=== Running scenario: server-stateless ===');
    // Removed in 2026-07-28, so not part of a run that targets it.
    expect(stdout).not.toContain('=== Running scenario: ping ===');
    expect(stdout).not.toContain('=== Running scenario: server-initialize ===');
    expect(notes(stderr)).toEqual([
      `Note: no --spec-version given, so this run targets ${LATEST_SPEC_VERSION} only. ` +
        `${active.length - kept.length} scenario(s) in the active suite do not apply there ` +
        `and were left out (${active.length - kept.length} at 2025-11-25); ` +
        'pass --spec-version <revision> to run the suite at that revision instead.'
    ]);
    expect(status).toBe(1);
  });

  it('runs the removed scenarios when their revision is named', () => {
    const { stdout, stderr } = cli(...server, '--spec-version', '2025-11-25');
    expect(stdout).toContain('=== Running scenario: ping ===');
    expect(stdout).not.toContain('=== Running scenario: server-stateless ===');
    expect(notes(stderr)).toEqual([]);
  });
});

// The backcompat pair exists only at 2025-03-26. Naming that suite cannot mix
// wires, so it runs at its own revision instead of selecting nothing and
// exiting 0.
describe('client suite that lives at one other revision', () => {
  const client = [
    'client',
    '--command',
    'node --version',
    '--suite',
    'backcompat'
  ];

  it('runs at that revision with no --spec-version, and says so', () => {
    const { stdout, stderr } = cli(...client);
    expect(stdout).toContain('Running backcompat suite (2 scenarios)');
    expect(stdout).not.toContain('skipped');
    expect(notes(stderr)).toEqual([
      'Note: no --spec-version given, and nothing in the backcompat suite applies at ' +
        `${LATEST_SPEC_VERSION}; all 2 scenario(s) apply at 2025-03-26, so this run targets 2025-03-26.`
    ]);
  });

  it('runs the same scenarios when the revision is named', () => {
    const { stdout, stderr } = cli(...client, '--spec-version', '2025-03-26');
    expect(stdout).toContain('Running backcompat suite (2 scenarios)');
    expect(notes(stderr)).toEqual([]);
  });
});

describe('help', () => {
  it.each(['client', 'server'])(
    '%s says what omitting --spec-version does',
    (command) => {
      const { stdout } = cli(command, '--help');
      expect(stdout.replace(/\s+/g, ' ')).toContain(
        `Without it a suite run targets the latest release (${LATEST_SPEC_VERSION}) only: ` +
          "the suite's scenarios that apply there, plus extension scenarios"
      );
    }
  );
});
