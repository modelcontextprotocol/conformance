import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  listScenarios,
  listScenariosForSpec,
  listClientScenariosForSpec,
  listDraftScenarios,
  listDraftClientScenarios,
  listActiveClientScenarios,
  listExtensionScenarios,
  getScenario,
  getScenarioSpecVersions,
  matchesSpecVersion,
  resolveSpecVersion,
  defaultSpecVersionFor,
  isInDefaultRun,
  selectForDefaultRun,
  resolveRunSpecVersion,
  planDefaultRun,
  listBackcompatScenarios,
  ALL_SPEC_VERSIONS,
  scenarios,
  clientScenarios
} from './index';
import {
  DATED_SPEC_VERSIONS,
  DRAFT_SPEC_VERSION,
  LATEST_SPEC_VERSION,
  type ScenarioSource
} from '../types';
import { listRequirementRevisions } from '../requirements';

describe('specVersions helpers', () => {
  // The ScenarioSource union (introducedIn XOR extensionId) is enforced by the
  // type system; no runtime invariant test is needed.

  it('listScenariosForSpec returns scenarios whose range covers that version', () => {
    const selected = listScenariosForSpec('2025-06-18');
    expect(selected.length).toBeGreaterThan(0);
    for (const name of selected) {
      const tags = getScenarioSpecVersions(name);
      expect(tags).toContain('2025-06-18');
    }
  });

  it('scenarios with removedIn do not appear in versions at or after the cutoff', () => {
    for (const v of ALL_SPEC_VERSIONS) {
      const selected = new Set(listScenariosForSpec(v));
      const vIdx = ALL_SPEC_VERSIONS.indexOf(v);
      for (const name of listScenarios()) {
        const src = scenarios.get(name)!.source;
        if ('extensionId' in src || src.removedIn === undefined) continue;
        if (vIdx >= ALL_SPEC_VERSIONS.indexOf(src.removedIn)) {
          expect(
            selected.has(name),
            `scenario "${name}" (removedIn ${src.removedIn}) should not appear in --spec-version ${v}`
          ).toBe(false);
        }
      }
    }
  });

  it('2025-11-25 includes scenarios carried forward from 2025-06-18', () => {
    const base = listScenariosForSpec('2025-06-18');
    const current = listScenariosForSpec('2025-11-25');
    const currentSet = new Set(current);
    const overlap = base.filter((s) => currentSet.has(s));
    expect(overlap.length).toBeGreaterThan(0);
    expect(current.length).toBeGreaterThan(overlap.length);
  });

  it('2026-07-28 drops the stateful-lifecycle scenarios and adds its own', () => {
    const previous = new Set(listScenariosForSpec('2025-11-25'));
    const current = new Set(listScenariosForSpec('2026-07-28'));
    // removedIn: '2026-07-28'
    expect(previous.has('initialize')).toBe(true);
    expect(current.has('initialize')).toBe(false);
    // introducedIn: '2026-07-28'
    expect(previous.has('request-metadata')).toBe(false);
    expect(current.has('request-metadata')).toBe(true);
    expect(current.has('auth/iss-supported')).toBe(true);
    // carried forward
    expect(current.has('tools_call')).toBe(true);
  });

  it('selects the SEP-2350 server scenario starting with 2026-07-28', () => {
    const scenario = 'sep-2350-server-scope-challenge';
    expect(listClientScenariosForSpec('2025-11-25')).not.toContain(scenario);
    expect(listClientScenariosForSpec('2026-07-28')).toContain(scenario);
    expect(listClientScenariosForSpec(DRAFT_SPEC_VERSION)).toContain(scenario);
  });

  it('every scenario in latest but not in draft is explicitly removedIn: draft', () => {
    const latest = new Set(listScenariosForSpec(LATEST_SPEC_VERSION));
    const draft = new Set(listScenariosForSpec(DRAFT_SPEC_VERSION));
    for (const name of latest) {
      if (!draft.has(name)) {
        const s = getScenario(name)!;
        expect(
          'removedIn' in s.source && s.source.removedIn,
          `"${name}" is in ${LATEST_SPEC_VERSION} but not in draft without removedIn`
        ).toBe(DRAFT_SPEC_VERSION);
      }
    }
    for (const name of listDraftScenarios()) {
      expect(draft.has(name)).toBe(true);
    }
  });

  it('LATEST_SPEC_VERSION has a frozen requirement set', () => {
    // tier-check defaults to the latest requirement set; promoting a new
    // dated revision without freezing its requirements would leave that
    // default pointing at the previous release.
    expect(listRequirementRevisions()).toContain(LATEST_SPEC_VERSION);
  });

  it('draft-introduced scenarios are not matched by any dated spec version', () => {
    for (const name of listDraftScenarios()) {
      for (const dated of DATED_SPEC_VERSIONS) {
        const selected = new Set(listScenariosForSpec(dated));
        expect(
          selected.has(name),
          `draft scenario "${name}" should not appear in --spec-version ${dated}`
        ).toBe(false);
      }
    }
  });

  it("resolveSpecVersion accepts 'draft' and dated versions", () => {
    expect(resolveSpecVersion('draft')).toBe(DRAFT_SPEC_VERSION);
    expect(resolveSpecVersion('2026-07-28')).toBe('2026-07-28');
    expect(resolveSpecVersion(LATEST_SPEC_VERSION)).toBe(LATEST_SPEC_VERSION);
  });

  describe('defaultSpecVersionFor', () => {
    it('uses the latest release for scenarios that apply there', () => {
      expect(defaultSpecVersionFor({ introducedIn: '2025-06-18' })).toBe(
        LATEST_SPEC_VERSION
      );
      expect(defaultSpecVersionFor({ introducedIn: LATEST_SPEC_VERSION })).toBe(
        LATEST_SPEC_VERSION
      );
    });
    it('uses the draft for draft-only scenarios', () => {
      expect(defaultSpecVersionFor({ introducedIn: DRAFT_SPEC_VERSION })).toBe(
        DRAFT_SPEC_VERSION
      );
    });
    it('uses the last release before removedIn for removed scenarios', () => {
      expect(
        defaultSpecVersionFor({
          introducedIn: '2025-06-18',
          removedIn: '2026-07-28'
        })
      ).toBe('2025-11-25');
      expect(
        defaultSpecVersionFor({
          introducedIn: '2025-03-26',
          removedIn: '2025-06-18'
        })
      ).toBe('2025-03-26');
    });
    it('uses the latest release for extensions', () => {
      expect(
        defaultSpecVersionFor({ extensionId: 'io.modelcontextprotocol/tasks' })
      ).toBe(LATEST_SPEC_VERSION);
    });
  });

  describe('matchesSpecVersion (per-check gating)', () => {
    const src = { introducedIn: '2025-11-25' } as const;
    it.each(['2025-11-25', '2026-07-28', DRAFT_SPEC_VERSION] as const)(
      'includes %s',
      (v) => expect(matchesSpecVersion(src, v)).toBe(true)
    );
    it.each(['2025-03-26', '2025-06-18'] as const)('excludes %s', (v) =>
      expect(matchesSpecVersion(src, v)).toBe(false)
    );
  });

  it('extension-tagged scenarios are not selected by any --spec-version', () => {
    for (const version of ALL_SPEC_VERSIONS) {
      const selected = new Set(listScenariosForSpec(version));
      for (const name of listExtensionScenarios()) {
        expect(
          selected.has(name),
          `extension scenario "${name}" was selected by --spec-version ${version}`
        ).toBe(false);
      }
    }
  });
});

describe('a run with no --spec-version', () => {
  const stderr = () => vi.spyOn(console, 'error').mockImplementation(() => {});
  afterEach(() => vi.restoreAllMocks());

  it('includes what applies at the latest release, and extensions', () => {
    expect(isInDefaultRun({ introducedIn: '2025-06-18' })).toBe(true);
    expect(isInDefaultRun({ introducedIn: LATEST_SPEC_VERSION })).toBe(true);
    expect(
      isInDefaultRun({ extensionId: 'io.modelcontextprotocol/tasks' })
    ).toBe(true);
  });

  it('leaves out removed and draft-only scenarios', () => {
    expect(
      isInDefaultRun({ introducedIn: '2025-06-18', removedIn: '2026-07-28' })
    ).toBe(false);
    expect(
      isInDefaultRun({ introducedIn: '2025-03-26', removedIn: '2025-06-18' })
    ).toBe(false);
    expect(isInDefaultRun({ introducedIn: DRAFT_SPEC_VERSION })).toBe(false);
  });

  // The point of the default: one invocation, one wire. Everything a default
  // run keeps resolves to the latest release when no version is named.
  it('puts every kept scenario on the latest release', () => {
    const runs: [string[], ReadonlyMap<string, { source: ScenarioSource }>][] =
      [
        [planDefaultRun(listScenarios(), 'client').scenarios, scenarios],
        [
          planDefaultRun(listActiveClientScenarios(), 'server').scenarios,
          clientScenarios
        ]
      ];
    for (const [names, registry] of runs) {
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        expect(defaultSpecVersionFor(registry.get(name)!.source), name).toBe(
          LATEST_SPEC_VERSION
        );
      }
    }
  });

  it('narrows a client suite and says what it left out', () => {
    const error = stderr();
    const all = listScenarios();
    const run = selectForDefaultRun(all, 'client', 'all suite');

    expect(run.specVersion).toBeUndefined();
    expect(run.scenarios).toContain('tools_call');
    expect(run.scenarios).not.toContain('initialize');
    for (const name of listBackcompatScenarios()) {
      expect(run.scenarios).not.toContain(name);
    }
    // Extension scenarios stay: they are off the timeline, not removed.
    expect(run.scenarios).toEqual(
      expect.arrayContaining(listExtensionScenarios())
    );

    expect(error).toHaveBeenCalledTimes(1);
    const note = error.mock.calls[0][0] as string;
    expect(note).not.toContain('\n');
    expect(note).toContain(
      `no --spec-version given, so this run targets ${LATEST_SPEC_VERSION} only`
    );
    expect(note).toContain(
      `${all.length - run.scenarios.length} scenario(s) in the all suite`
    );
    expect(note).toMatch(/\(2 at 2025-03-26, \d+ at 2025-11-25\)/);
    expect(note).toContain('pass --spec-version <revision>');
  });

  it('narrows the server active suite to the latest release', () => {
    const error = stderr();
    const active = listActiveClientScenarios();
    const run = selectForDefaultRun(active, 'server', 'active suite');
    const atLatest = new Set(listClientScenariosForSpec(LATEST_SPEC_VERSION));

    expect(run.specVersion).toBeUndefined();
    expect(run.scenarios).toEqual(active.filter((name) => atLatest.has(name)));
    expect(run.scenarios).toContain('server-stateless');
    expect(run.scenarios).not.toContain('ping');
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain(
      `(${active.length - run.scenarios.length} at 2025-11-25)`
    );
  });

  // Naming a suite that lives at one other revision is as explicit as naming
  // that revision, and it cannot mix wires: run it there instead of running
  // nothing and reporting success.
  it('runs a suite that lives at one other revision at that revision', () => {
    const error = stderr();
    const backcompat = listBackcompatScenarios();
    expect(backcompat.length).toBe(2);
    expect(
      selectForDefaultRun(backcompat, 'client', 'backcompat suite')
    ).toMatchObject({ scenarios: backcompat, specVersion: '2025-03-26' });
    expect(error).toHaveBeenCalledTimes(1);
    const note = error.mock.calls[0][0] as string;
    expect(note).not.toContain('\n');
    expect(note).toContain('nothing in the backcompat suite applies at');
    expect(note).toContain('so this run targets 2025-03-26');
  });

  it('refuses a suite with nothing at the latest release that spans revisions', () => {
    const error = stderr();
    const mixed = ['initialize', ...listBackcompatScenarios()];
    const plan = planDefaultRun(mixed, 'client');
    expect(plan.scenarios).toEqual([]);
    expect(plan.specVersion).toBeUndefined();
    expect(() => selectForDefaultRun(mixed, 'client', 'mixed suite')).toThrow(
      /Nothing in the mixed suite applies at .* Pass --spec-version 2025-03-26 or 2025-11-25\./
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('says nothing when nothing is left out, or the suite is empty', () => {
    const error = stderr();
    const names = planDefaultRun(listScenarios(), 'client').scenarios;
    expect(selectForDefaultRun(names, 'client', 'all suite').scenarios).toEqual(
      names
    );
    const empty = selectForDefaultRun([], 'client', 'draft suite');
    expect(empty.scenarios).toEqual([]);
    expect(empty.specVersion).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });

  describe('resolveRunSpecVersion', () => {
    it('uses the requested version as is', () => {
      const error = stderr();
      expect(
        resolveRunSpecVersion(
          'ping',
          { introducedIn: '2025-06-18' },
          '2025-06-18'
        )
      ).toBe('2025-06-18');
      expect(error).not.toHaveBeenCalled();
    });

    it('runs a scenario of the latest release there, silently', () => {
      const error = stderr();
      expect(
        resolveRunSpecVersion(
          'tools-list',
          { introducedIn: '2025-06-18' },
          undefined
        )
      ).toBe(LATEST_SPEC_VERSION);
      expect(error).not.toHaveBeenCalled();
    });

    it('runs a single removed scenario at its last revision and says so', () => {
      const error = stderr();
      expect(
        resolveRunSpecVersion(
          'ping',
          { introducedIn: '2025-06-18', removedIn: '2026-07-28' },
          undefined
        )
      ).toBe('2025-11-25');
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toContain(
        `scenario 'ping' does not apply at ${LATEST_SPEC_VERSION}; running it at 2025-11-25`
      );
      expect(error.mock.calls[0][0]).toContain('--spec-version');
    });
  });
});

describe('draft suite membership', () => {
  it('every scenario introduced in the draft spec is selected by its draft suite', () => {
    const draftClientTesting = new Set(listDraftScenarios());
    for (const [name, scenario] of scenarios) {
      if (
        'introducedIn' in scenario.source &&
        scenario.source.introducedIn === DRAFT_SPEC_VERSION
      ) {
        expect(
          draftClientTesting.has(name),
          `client-testing scenario "${name}" should be in the draft suite`
        ).toBe(true);
      }
    }

    const draftServerTesting = new Set(listDraftClientScenarios());
    for (const [name, scenario] of clientScenarios) {
      if (
        'introducedIn' in scenario.source &&
        scenario.source.introducedIn === DRAFT_SPEC_VERSION
      ) {
        expect(
          draftServerTesting.has(name),
          `server-testing scenario "${name}" should be in the draft suite`
        ).toBe(true);
      }
    }
  });

  it('scenarios that shipped in 2026-07-28 are in the default suites, not draft', () => {
    const draft = new Set(listDraftScenarios());
    expect(draft.has('request-metadata')).toBe(false);
    expect(draft.has('http-standard-headers')).toBe(false);
    expect(draft.has('sep-2322-client-request-state')).toBe(false);

    const active = new Set(listActiveClientScenarios());
    expect(active.has('server-stateless')).toBe(true);
    expect(active.has('caching')).toBe(true);
    expect(active.has('input-required-result-basic-elicitation')).toBe(true);
  });

  it('draft server-testing scenarios are excluded from the active suite', () => {
    const active = new Set(listActiveClientScenarios());
    for (const name of listDraftClientScenarios()) {
      expect(
        active.has(name),
        `draft scenario "${name}" should not be in the active suite`
      ).toBe(false);
    }
  });
});
