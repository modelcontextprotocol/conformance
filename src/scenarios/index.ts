import {
  Scenario,
  ClientScenario,
  ClientScenarioForAuthorizationServer,
  ScenarioSource,
  SpecVersion,
  ScenarioSpecTag,
  DRAFT_SPEC_VERSION,
  DRAFT_PROTOCOL_VERSION,
  LATEST_SPEC_VERSION,
  SPEC_VERSION_TIMELINE
} from '../types';
import { InitializeScenario } from './client/initialize';
import { SkillsNoPrefetchScenario } from './client/skills/no-prefetch';
import { SkillsVerificationScenario } from './client/skills/verification';
import { ToolsCallScenario } from './client/tools_call';
import { ElicitationClientDefaultsScenario } from './client/elicitation-defaults';
import { SSERetryScenario } from './client/sse-retry';
import { RequestMetadataScenario } from './client/request-metadata';
import { MRTRClientScenario } from './client/mrtr-client';

// Import all new server test scenarios
import { ServerInitializeScenario } from './server/lifecycle';
import { SessionLifecycleScenario } from './server/session-lifecycle';
import { ServerStatelessScenario } from './server/stateless';

import {
  PingScenario,
  LoggingSetLevelScenario,
  CompletionCompleteScenario
} from './server/utils';

import {
  ToolsListScenario,
  ToolsCallSimpleTextScenario,
  ToolsCallImageScenario,
  ToolsCallMultipleContentTypesScenario,
  ToolsCallWithLoggingScenario,
  ToolsCallErrorScenario,
  ToolsCallWithProgressScenario,
  ToolsCallSamplingScenario,
  ToolsCallElicitationScenario,
  ToolsCallAudioScenario,
  ToolsCallEmbeddedResourceScenario
} from './server/tools';

import { JsonSchema2020_12Scenario } from './server/json-schema-2020-12';

import { ElicitationDefaultsScenario } from './server/elicitation-defaults';
import { ElicitationEnumsScenario } from './server/elicitation-enums';
import { ServerSSEPollingScenario } from './server/sse-polling';
import { ServerSSEMultipleStreamsScenario } from './server/sse-multiple-streams';

import {
  ResourcesListScenario,
  ResourcesReadTextScenario,
  ResourcesReadBinaryScenario,
  ResourcesTemplateReadScenario,
  ResourcesSubscribeScenario,
  ResourcesUnsubscribeScenario,
  ResourcesNotFoundErrorScenario
} from './server/resources';

import { EventsDiscoveryScenario } from './server/events/discovery';
import { EventsPollScenario } from './server/events/poll';
import { EventsPushScenario } from './server/events/push';
import { EventsWebhookScenario } from './server/events/webhook';
import { EventsWebhookDeliveryScenario } from './server/events/webhook-delivery';
import { EventsClientPollScenario } from './client/events/poll';
import { EventsClientPushScenario } from './client/events/push';
import { EventsClientWebhookScenario } from './client/events/webhook';
import { EventsClientNoExtensionScenario } from './client/events/no-extension';
import { EventsClientMcpParamScenario } from './client/events/mcp-param';
import { SkillsDirectoryReadScenario } from './server/skills/directory';
import { SkillsEnumerationScenario } from './server/skills/enumeration';
import { SkillsManifestScenario } from './server/skills/manifest';

import {
  PromptsListScenario,
  PromptsGetSimpleScenario,
  PromptsGetWithArgsScenario,
  PromptsGetEmbeddedResourceScenario,
  PromptsGetWithImageScenario
} from './server/prompts';

import { DNSRebindingProtectionScenario } from './server/dns-rebinding';
import { CachingScenario } from './server/caching';

// InputRequiredResult scenarios from (SEP-2322)
import {
  InputRequiredResultBasicElicitationScenario,
  InputRequiredResultBasicSamplingScenario,
  InputRequiredResultBasicListRootsScenario,
  InputRequiredResultRequestStateScenario,
  InputRequiredResultMultipleInputRequestsScenario,
  InputRequiredResultMultiRoundScenario,
  InputRequiredResultMissingInputResponseScenario,
  InputRequiredResultNonToolRequestScenario,
  InputRequiredResultResultTypeScenario,
  InputRequiredResultUnsupportedMethodsScenario,
  InputRequiredResultTamperedStateScenario,
  InputRequiredResultCapabilityCheckScenario,
  InputRequiredResultIgnoreExtraParamsScenario,
  InputRequiredResultValidateInputScenario
} from './server/input-required-result';

import { TasksLifecycleScenario } from './server/tasks/lifecycle';
import { TasksCapabilityNegotiationScenario } from './server/tasks/capability';
import { TasksWireFieldsScenario } from './server/tasks/wire-fields';
import { TasksRequestStateRemovalScenario } from './server/tasks/request-state';
import { TasksMRTRInputScenario } from './server/tasks/mrtr-input';
import { TasksRequestHeadersScenario } from './server/tasks/headers';
import { TasksDispatchScenario } from './server/tasks/dispatch';
import { TasksStatusNotificationsScenario } from './server/tasks/notifications';
import { TasksRequiredTaskErrorScenario } from './server/tasks/required-task-error';
import { TasksMrtrCompositionScenario } from './server/tasks/composition';

import {
  HttpHeaderValidationScenario,
  HttpCustomHeaderServerValidationScenario
} from './server/http-standard-headers';

import {
  authScenariosList,
  backcompatScenariosList,
  extensionScenariosList
} from './client/auth/index';
import { listMetadataScenarios } from './client/auth/discovery-metadata';
import { AuthorizationServerMetadataEndpointScenario } from './authorization-server/authorization-server-metadata';
import { AuthorizationCodeGrantScenario } from './authorization-server/authorization-code-grant';
import { DPoPAuthorizationServerScenario } from './authorization-server/dpop';

import { HttpStandardHeadersScenario } from './client/http-standard-headers';
import {
  HttpCustomHeadersScenario,
  HttpInvalidToolHeadersScenario
} from './client/http-custom-headers';
import { JsonSchemaRefDerefScenario } from './client/json-schema-ref-deref';
import { JsonSchema2020_12PreservationScenario } from './client/json-schema-2020-12-preservation';

// Pending client scenarios (not yet fully tested/implemented)
const pendingClientScenariosList: ClientScenario[] = [
  // JSON Schema 2020-12 (SEP-1613)
  // This test is pending until the SDK includes PR #1135 which preserves
  // $schema, $defs, and additionalProperties fields in tool schemas.
  new JsonSchema2020_12Scenario(),

  // On hold until server-side SSE improvements are made
  // https://github.com/modelcontextprotocol/typescript-sdk/pull/1129
  new ServerSSEPollingScenario(),

  // HTTP Standardization (SEP-2243)
  // Pending until the everything-server fully implements SEP-2243
  // header validation (case-insensitive names, whitespace trimming, -32020 error code)
  new HttpHeaderValidationScenario(),
  new HttpCustomHeaderServerValidationScenario(),

  // SEP-2663 Tasks extension. Pending because the everything-server
  // does not implement io.modelcontextprotocol/tasks; targeted runs
  // point at a SEP-2663-conformant fixture via
  // `npm start -- server --scenario tasks-* --url <fixture>`.
  new TasksLifecycleScenario(),
  new TasksCapabilityNegotiationScenario(),
  new TasksWireFieldsScenario(),
  new TasksRequestStateRemovalScenario(),
  new TasksMRTRInputScenario(),
  new TasksRequestHeadersScenario(),
  new TasksDispatchScenario(),
  new TasksStatusNotificationsScenario(),
  new TasksRequiredTaskErrorScenario(),
  new TasksMrtrCompositionScenario(),

  // SEP-2640 Skills extension. Pending because the everything-server does not
  // implement io.modelcontextprotocol/skills; targeted runs point at a
  // SEP-2640-conformant fixture via
  // `npm start -- server --scenario sep-2640-skills-* --url <fixture>`.
  new SkillsDirectoryReadScenario(),
  new SkillsEnumerationScenario(),
  new SkillsManifestScenario(),

  // MCP Events. Pending because the everything-server does not implement the
  // events capability; targeted runs point at an events-capable fixture via
  // `npm start -- server --scenario events-* --url <fixture>`. The suite
  // scores against SEP-3415 (modelcontextprotocol/modelcontextprotocol#3415);
  // see the header of src/seps/sep-3415.yaml.
  new EventsDiscoveryScenario(),
  new EventsPollScenario(),
  new EventsPushScenario(),
  new EventsWebhookScenario(),
  new EventsWebhookDeliveryScenario()
];

// All client scenarios
const allClientScenariosList: ClientScenario[] = [
  // Lifecycle scenarios
  new ServerInitializeScenario(),
  new SessionLifecycleScenario(),
  new ServerStatelessScenario(),

  // Utilities scenarios
  new LoggingSetLevelScenario(),
  new PingScenario(),
  new CompletionCompleteScenario(),

  // Tools scenarios
  new ToolsListScenario(),
  new ToolsCallSimpleTextScenario(),
  new ToolsCallImageScenario(),
  new ToolsCallAudioScenario(),
  new ToolsCallEmbeddedResourceScenario(),
  new ToolsCallMultipleContentTypesScenario(),
  new ToolsCallWithLoggingScenario(),
  new ToolsCallErrorScenario(),
  new ToolsCallWithProgressScenario(),
  new ToolsCallSamplingScenario(),
  new ToolsCallElicitationScenario(),

  // JSON Schema 2020-12 support (SEP-1613)
  new JsonSchema2020_12Scenario(),

  // Elicitation scenarios (SEP-1034)
  new ElicitationDefaultsScenario(),

  // SSE Polling scenarios (SEP-1699)
  new ServerSSEPollingScenario(),
  new ServerSSEMultipleStreamsScenario(),

  // Elicitation scenarios (SEP-1330) - pending
  new ElicitationEnumsScenario(),

  // Resources scenarios
  new ResourcesListScenario(),
  new ResourcesReadTextScenario(),
  new ResourcesReadBinaryScenario(),
  new ResourcesTemplateReadScenario(),
  new ResourcesSubscribeScenario(),
  new ResourcesUnsubscribeScenario(),

  // Resources error handling (SEP-2164)
  new ResourcesNotFoundErrorScenario(),

  // Skills extension (SEP-2640). Fixture-dependent (needs a SEP-2640 server);
  // each scenario SKIPs cleanly when the extension is not declared.
  new SkillsDirectoryReadScenario(),
  new SkillsEnumerationScenario(),
  new SkillsManifestScenario(),

  // MCP Events. Fixture-dependent (needs a server declaring the extension under
  // `capabilities.extensions`);
  // each scenario SKIPs cleanly when the capability is not declared.
  new EventsDiscoveryScenario(),
  new EventsPollScenario(),
  new EventsPushScenario(),
  new EventsWebhookScenario(),
  new EventsWebhookDeliveryScenario(),

  // Prompts scenarios
  new PromptsListScenario(),
  new PromptsGetSimpleScenario(),
  new PromptsGetWithArgsScenario(),
  new PromptsGetEmbeddedResourceScenario(),
  new PromptsGetWithImageScenario(),

  // Security scenarios
  new DNSRebindingProtectionScenario(),

  // Caching scenarios (SEP-2549)
  new CachingScenario(),
  // HTTP Standardization scenarios (SEP-2243)
  new HttpHeaderValidationScenario(),
  new HttpCustomHeaderServerValidationScenario(),

  // SEP-2663 Tasks extension. Pending against the everything-server;
  // targeted runs point at a SEP-2663-conformant fixture.
  new TasksLifecycleScenario(),
  new TasksCapabilityNegotiationScenario(),
  new TasksWireFieldsScenario(),
  new TasksRequestStateRemovalScenario(),
  new TasksMRTRInputScenario(),
  new TasksRequestHeadersScenario(),
  new TasksDispatchScenario(),
  new TasksStatusNotificationsScenario(),
  new TasksRequiredTaskErrorScenario(),
  new TasksMrtrCompositionScenario(),

  // InputRequiredResult scenarios (SEP-2322)
  new InputRequiredResultBasicElicitationScenario(),
  new InputRequiredResultBasicSamplingScenario(),
  new InputRequiredResultBasicListRootsScenario(),
  new InputRequiredResultRequestStateScenario(),
  new InputRequiredResultMultipleInputRequestsScenario(),
  new InputRequiredResultMultiRoundScenario(),
  new InputRequiredResultMissingInputResponseScenario(),
  new InputRequiredResultNonToolRequestScenario(),
  new InputRequiredResultResultTypeScenario(),
  new InputRequiredResultUnsupportedMethodsScenario(),
  new InputRequiredResultTamperedStateScenario(),
  new InputRequiredResultCapabilityCheckScenario(),
  new InputRequiredResultIgnoreExtraParamsScenario(),
  new InputRequiredResultValidateInputScenario()
];

// Scenarios that test requirements introduced in the in-progress draft spec
// (after the latest dated release). They run via `--suite draft` (or
// `--spec-version draft`) and are excluded from the default `active` suite
// until the draft is published as a dated release and they are retagged to
// it. Empty whenever no scenario targets an unreleased requirement.
const draftClientScenariosList: ClientScenario[] =
  allClientScenariosList.filter(
    (scenario) =>
      'introducedIn' in scenario.source &&
      scenario.source.introducedIn === DRAFT_SPEC_VERSION
  );

// Active client scenarios (excludes pending and draft)
const activeClientScenariosList: ClientScenario[] =
  allClientScenariosList.filter(
    (scenario) =>
      !pendingClientScenariosList.some(
        (pending) => pending.name === scenario.name
      ) &&
      !draftClientScenariosList.some((draft) => draft.name === scenario.name)
  );

// Client scenarios map - built from list
export const clientScenarios = new Map<string, ClientScenario>(
  allClientScenariosList.map((scenario) => [scenario.name, scenario])
);

// All client scenarios for authorization server
const allClientScenariosListForAuthorizationServer: ClientScenarioForAuthorizationServer[] =
  [
    // Authorization server scenarios
    new AuthorizationServerMetadataEndpointScenario(),
    new AuthorizationCodeGrantScenario(),
    new DPoPAuthorizationServerScenario()
  ];

// Client scenarios map for authorization server - built from list
export const clientScenariosForAuthorizationServer = new Map<
  string,
  ClientScenarioForAuthorizationServer
>(
  allClientScenariosListForAuthorizationServer.map((scenario) => [
    scenario.name,
    scenario
  ])
);

// All client test scenarios (core + backcompat + extensions)
const scenariosList: Scenario[] = [
  new InitializeScenario(),
  new ToolsCallScenario(),
  new ElicitationClientDefaultsScenario(),
  new SSERetryScenario(),
  new RequestMetadataScenario(),
  ...authScenariosList,
  ...backcompatScenariosList,
  ...extensionScenariosList,

  // MRTR client conformance (SEP-2322)
  new MRTRClientScenario(),

  // HTTP Standardization scenarios (SEP-2243)
  new HttpStandardHeadersScenario(),
  new HttpCustomHeadersScenario(),
  new HttpInvalidToolHeadersScenario(),

  // JSON Schema network $ref dereferencing (SEP-2106)
  new JsonSchemaRefDerefScenario(),

  // JSON Schema 2020-12 client-side keyword preservation (SEP-1613, SEP-2106)
  new JsonSchema2020_12PreservationScenario(),

  // SEP-2640 skills, client side. The harness is the server and grades what
  // the client requests, which is how the retrieval-policy MUSTs become
  // observable at all.
  new SkillsNoPrefetchScenario(),
  new SkillsVerificationScenario('digest'),
  new SkillsVerificationScenario('size'),
  new SkillsVerificationScenario('frontmatter'),

  // MCP Events, client side (#540). The harness is the events server and
  // grades what the client sends; see src/scenarios/client/events/helpers.ts
  // for the contract a client driver follows.
  new EventsClientPollScenario(),
  new EventsClientPushScenario(),
  new EventsClientWebhookScenario(),
  new EventsClientNoExtensionScenario(),
  new EventsClientMcpParamScenario()
];

// Core scenarios (tier 1 requirements)
const coreScenariosList: Scenario[] = [
  new InitializeScenario(),
  new ToolsCallScenario(),
  new ElicitationClientDefaultsScenario(),
  new SSERetryScenario(),
  ...authScenariosList
];

// Scenarios map - built from list
export const scenarios = new Map<string, Scenario>(
  scenariosList.map((scenario) => [scenario.name, scenario])
);

export function registerScenario(name: string, scenario: Scenario): void {
  scenarios.set(name, scenario);
}

export function getScenario(name: string): Scenario | undefined {
  return scenarios.get(name);
}

export function getClientScenario(name: string): ClientScenario | undefined {
  return clientScenarios.get(name);
}

export function getClientScenarioForAuthorizationServer(
  name: string
): ClientScenarioForAuthorizationServer | undefined {
  return clientScenariosForAuthorizationServer.get(name);
}

export function listScenarios(): string[] {
  return Array.from(scenarios.keys());
}

export function listClientScenarios(): string[] {
  return Array.from(clientScenarios.keys());
}

export function listActiveClientScenarios(): string[] {
  return activeClientScenariosList.map((scenario) => scenario.name);
}

export function listPendingClientScenarios(): string[] {
  return pendingClientScenariosList.map((scenario) => scenario.name);
}

export function listAuthScenarios(): string[] {
  return authScenariosList.map((scenario) => scenario.name);
}

export function listCoreScenarios(): string[] {
  return coreScenariosList.map((scenario) => scenario.name);
}

export function listExtensionScenarios(): string[] {
  return extensionScenariosList.map((scenario) => scenario.name);
}

export function listBackcompatScenarios(): string[] {
  return backcompatScenariosList.map((scenario) => scenario.name);
}

export function listClientScenariosForAuthorizationServer(): string[] {
  return Array.from(clientScenariosForAuthorizationServer.keys());
}

// All client-testing scenarios that target the in-progress draft spec,
// derived from the declared `source.introducedIn` rather than a
// hand-maintained list. Empty whenever no scenario targets an unreleased
// requirement.
const draftSpecScenariosList: Scenario[] = scenariosList.filter(
  (scenario) =>
    'introducedIn' in scenario.source &&
    scenario.source.introducedIn === DRAFT_SPEC_VERSION
);

export function listDraftScenarios(): string[] {
  return draftSpecScenariosList.map((scenario) => scenario.name);
}

export function listDraftClientScenarios(): string[] {
  return draftClientScenariosList.map((scenario) => scenario.name);
}

export { listMetadataScenarios };

/** Suites of the `client` command (scenarios that test a client). */
export const clientCommandSuites: Record<string, () => string[]> = {
  all: listScenarios,
  core: listCoreScenarios,
  extensions: listExtensionScenarios,
  backcompat: listBackcompatScenarios,
  auth: listAuthScenarios,
  metadata: listMetadataScenarios,
  draft: listDraftScenarios,
  'sep-835': () =>
    listAuthScenarios().filter((name) => name.startsWith('auth/scope-'))
};

/** Suites of the `server` command (scenarios that test a server). */
const serverCommandSuites: Record<string, () => string[]> = {
  all: listClientScenarios,
  active: listActiveClientScenarios,
  // 'core' is an alias for 'active' - tier 1 requirements
  core: listActiveClientScenarios,
  pending: listPendingClientScenarios,
  // Scenarios targeting requirements newer than the latest release; excluded
  // from 'active' until that draft is published as a dated release and they
  // are retagged to it.
  draft: listDraftClientScenarios
};

/** Scenario names of a suite of the `client` / `server` command, if it exists. */
export function listSuite(
  command: 'client' | 'server',
  suite: string
): string[] | undefined {
  const suites =
    command === 'client' ? clientCommandSuites : serverCommandSuites;
  return Object.prototype.hasOwnProperty.call(suites, suite)
    ? suites[suite]()
    : undefined;
}

// All valid spec versions, used by the CLI to validate --spec-version input.
// 'extension' is intentionally excluded — extension scenarios are off-timeline
// and selected via `--suite extensions`, not `--spec-version`.
export const ALL_SPEC_VERSIONS: readonly SpecVersion[] = SPEC_VERSION_TIMELINE;

export function resolveSpecVersion(value: string): SpecVersion {
  if (ALL_SPEC_VERSIONS.includes(value as SpecVersion)) {
    if (value === DRAFT_SPEC_VERSION) {
      // One line, stderr: people who passed `draft` to reach the 2026-07-28
      // stateless era should know it is a dated release now.
      console.error(
        `Note: --spec-version draft targets the unreleased revision after ${LATEST_SPEC_VERSION} ` +
          `(wire protocolVersion ${DRAFT_PROTOCOL_VERSION}). ${LATEST_SPEC_VERSION} is a released ` +
          `revision; pass --spec-version ${LATEST_SPEC_VERSION} (or nothing) to target it.`
      );
    }
    return value as SpecVersion;
  }
  console.error(`Unknown spec version: ${value}`);
  console.error(`Valid versions: ${ALL_SPEC_VERSIONS.join(', ')}`);
  process.exit(1);
}

function versionIndex(v: SpecVersion): number {
  return ALL_SPEC_VERSIONS.indexOf(v);
}

/**
 * Whether a suite run that names no spec version includes a scenario. Such a
 * run targets the latest release alone, so one invocation speaks one wire to
 * its target: it takes the scenarios that apply at the latest release, plus
 * extension scenarios (off the timeline; they run at the latest release's
 * wire). Scenarios removed before the latest release, and draft-only ones,
 * need an explicit `--spec-version`.
 */
export function isInDefaultRun(source: ScenarioSource): boolean {
  return (
    'extensionId' in source || matchesSpecVersion(source, LATEST_SPEC_VERSION)
  );
}

/**
 * The spec version one scenario runs at when no version is named: the latest
 * dated release if the scenario applies there, otherwise the newest revision
 * inside its applicability window (the draft for draft-only scenarios, the
 * last release before `removedIn` for removed ones). This is what an
 * explicit `--scenario <name>` without `--spec-version` uses, and the
 * `--spec-version` that brings back a scenario {@link isInDefaultRun} leaves
 * out of a suite run.
 */
export function defaultSpecVersionFor(source: ScenarioSource): SpecVersion {
  if ('extensionId' in source) return LATEST_SPEC_VERSION;
  if (matchesSpecVersion(source, LATEST_SPEC_VERSION)) {
    return LATEST_SPEC_VERSION;
  }
  const applicable = ALL_SPEC_VERSIONS.filter((v) =>
    matchesSpecVersion(source, v)
  );
  return applicable[applicable.length - 1] ?? LATEST_SPEC_VERSION;
}

/**
 * The spec version a scenario run uses: the one requested, or the scenario's
 * own default. A suite run without `--spec-version` only holds scenarios
 * whose default is the latest release, so the default differs from it only
 * for a single scenario named with `--scenario`; say which revision that run
 * uses, since no flag did.
 */
export function resolveRunSpecVersion(
  scenarioName: string,
  source: ScenarioSource,
  requested: SpecVersion | undefined
): SpecVersion {
  if (requested !== undefined) return requested;
  const version = defaultSpecVersionFor(source);
  if (!isInDefaultRun(source)) {
    console.error(
      `Note: scenario '${scenarioName}' does not apply at ${LATEST_SPEC_VERSION}; ` +
        `running it at ${version}. Pass --spec-version to choose the revision.`
    );
  }
  return version;
}

// Off-timeline sources (extensions etc.) are never selected by --spec-version.
export function matchesSpecVersion(
  source: ScenarioSource,
  version: SpecVersion
): boolean {
  if ('extensionId' in source) return false;
  return (
    versionIndex(source.introducedIn) <= versionIndex(version) &&
    (source.removedIn === undefined ||
      versionIndex(version) < versionIndex(source.removedIn))
  );
}

/**
 * Whether a scenario's applicability window covers `version`. Used by the
 * runner to skip explicitly-requested scenario/spec-version combinations
 * that contradict (e.g. a draft-only scenario at a dated spec version).
 */
export function isScenarioApplicableAt(
  source: ScenarioSource,
  version: SpecVersion
): boolean {
  return matchesSpecVersion(source, version);
}

/** What a suite run with no `--spec-version` does; see {@link planDefaultRun}. */
export interface DefaultRunPlan {
  scenarios: string[];
  /**
   * Set only when the run targets a revision other than the latest release:
   * the one revision the whole selection lives at.
   */
  specVersion?: SpecVersion;
  /** Selected scenarios outside the latest release, counted by revision. */
  outside: Map<SpecVersion, number>;
}

/**
 * Plan a suite run that names no spec version, so the target is driven on
 * one wire. Normally that is the latest release: the plan keeps what
 * {@link isInDefaultRun} accepts and counts the rest in `outside`. A suite
 * with nothing at the latest release whose scenarios all live at one other
 * revision (`backcompat`, `draft`) is as explicit as naming that revision,
 * so the plan runs it there. When such a suite spans several revisions the
 * plan is empty and the caller has to ask for a `--spec-version`.
 * `command` is the CLI command, which picks the registry the names are from.
 */
export function planDefaultRun(
  selected: string[],
  command: 'client' | 'server'
): DefaultRunPlan {
  const registry: ReadonlyMap<string, { source: ScenarioSource }> =
    command === 'client' ? scenarios : clientScenarios;
  const outside = new Map<SpecVersion, number>();
  const kept = selected.filter((name) => {
    const source = registry.get(name)?.source;
    if (!source || isInDefaultRun(source)) return true;
    const version = defaultSpecVersionFor(source);
    outside.set(version, (outside.get(version) ?? 0) + 1);
    return false;
  });
  if (kept.length === 0 && outside.size === 1) {
    const [specVersion] = outside.keys();
    return { scenarios: selected, specVersion, outside };
  }
  return { scenarios: kept, outside };
}

/**
 * {@link planDefaultRun} for the CLI: explains on one stderr line whatever
 * the plan did beyond running the suite as given, and throws when the suite
 * cannot be run without a `--spec-version`.
 */
export function selectForDefaultRun(
  selected: string[],
  command: 'client' | 'server',
  selection: string
): Pick<DefaultRunPlan, 'scenarios' | 'specVersion'> {
  const plan = planDefaultRun(selected, command);
  if (plan.outside.size === 0) return plan;
  const revisions = ALL_SPEC_VERSIONS.filter((v) => plan.outside.has(v));
  if (plan.specVersion) {
    console.error(
      `Note: no --spec-version given, and nothing in the ${selection} applies at ` +
        `${LATEST_SPEC_VERSION}; all ${selected.length} scenario(s) apply at ` +
        `${plan.specVersion}, so this run targets ${plan.specVersion}.`
    );
  } else if (plan.scenarios.length === 0) {
    throw new Error(
      `Nothing in the ${selection} applies at ${LATEST_SPEC_VERSION}, and its scenarios ` +
        `span more than one revision. Pass --spec-version ${revisions.join(' or ')}.`
    );
  } else {
    const where = revisions.map((v) => `${plan.outside.get(v)} at ${v}`);
    console.error(
      `Note: no --spec-version given, so this run targets ${LATEST_SPEC_VERSION} only. ` +
        `${selected.length - plan.scenarios.length} scenario(s) in the ${selection} do not ` +
        `apply there and were left out (${where.join(', ')}); pass --spec-version ` +
        `<revision> to run the suite at that revision instead.`
    );
  }
  return plan;
}

export function listScenariosForSpec(version: SpecVersion): string[] {
  return scenariosList
    .filter((s) => matchesSpecVersion(s.source, version))
    .map((s) => s.name);
}

export function listClientScenariosForSpec(version: SpecVersion): string[] {
  return allClientScenariosList
    .filter((s) => matchesSpecVersion(s.source, version))
    .map((s) => s.name);
}

export function listClientScenariosForAuthorizationServerForSpec(
  version: SpecVersion
): string[] {
  return allClientScenariosListForAuthorizationServer
    .filter((s) => matchesSpecVersion(s.source, version))
    .map((s) => s.name);
}

export function getScenarioSpecVersions(
  name: string
): ScenarioSpecTag[] | undefined {
  const s =
    scenarios.get(name) ??
    clientScenarios.get(name) ??
    clientScenariosForAuthorizationServer.get(name);
  if (!s) return undefined;
  if ('extensionId' in s.source) return ['extension'];
  const result: ScenarioSpecTag[] = [];
  for (const v of ALL_SPEC_VERSIONS) {
    if (matchesSpecVersion(s.source, v)) result.push(v);
  }
  return result;
}

export type { SpecVersion, ScenarioSpecTag };
