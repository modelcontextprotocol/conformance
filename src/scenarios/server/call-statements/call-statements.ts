/**
 * Call statements extension (`io.modelcontextprotocol/call-statements`,
 * agents-ig PR 31, revision 0.6): one signed statement per `tools/call`.
 *
 * One scenario, many checks (AGENTS.md). Each check ID has a verbatim quote of
 * the proposal in src/seps/sep-9997.yaml; 9997 is a placeholder number.
 *
 * The scenario drives a diagnostic tool on the server under test,
 * `call_statements_conformance_fixture`, which takes
 * `{ outcome, effects }`:
 *
 *   - `completed`: execute `effects` (>= 1) effects and return a normal result
 *   - `not_executed`: refuse before executing anything, as a tool error result
 *   - `failed_after_effects`: execute `effects` (>= 1) effects, then return a
 *     tool error result
 *   - `unknown`: return a tool error result in a state where the server cannot
 *     tell whether an effect happened
 *   - `no_basis`: return a normal result without recording effects or
 *     affirming it had none, so the server cannot know whether it had any
 *
 * Called with no arguments it behaves as `{ outcome: "completed", effects: 1 }`.
 * The effects need not be real: a counter is enough. A server without the tool
 * reports the rows that need it untestable, naming the tool (issue #248). A
 * fixture without the `no_basis` outcome reports that row untestable.
 *
 * Composition with Tasks needs a second, optional tool,
 * `call_statements_conformance_task`, taking `{ run, ms }`: called with
 * `params.task` (and the Tasks extension advertised), it creates a task that
 * executes one effect and completes after `ms` milliseconds. A third,
 * `call_statements_conformance_task_runs`, taking `{ run }`, answers
 * `{"run": ..., "runs": n}` as text: how many times the task tool's handler
 * ran for that `run`. Without the task tool the task rows are SKIPPED;
 * without the runs tool, whether the handler ran again is not graded.
 *
 * An undeclared extension SKIPs every row: the extension is optional.
 */

import type { ClientScenario, ConformanceCheck } from '../../../types';
import {
  JsonRpcError,
  type Connection,
  type RunContext
} from '../../../connection';
import { untestableCheck } from '../../untestable';
import {
  CALL_STATEMENTS_EXTENSION_ID,
  CALL_STATEMENTS_REVISION,
  CALL_STATEMENT_KEY,
  DISPOSITIONS,
  FIXTURE_TASK_RUNS_TOOL,
  FIXTURE_TASK_TOOL,
  FIXTURE_TOOL,
  INVOCATION_ID_KEY,
  INVOCATION_REPLAY_KEY,
  TASKS_EXTENSION_ID,
  argsDigest,
  canonicalProblems,
  csCheck,
  isKeysUrl,
  isObject,
  isRfc3339,
  jcs,
  newInvocationId,
  recoveryUri,
  sectionRef,
  taskIdOf,
  taskStatusOf,
  verifyStatement
} from './helpers';

const IDS = {
  revision: 'sep-9997-capability-revision',
  keysUrl: 'sep-9997-capability-keys-url',
  recoveryType: 'sep-9997-capability-receipt-recovery',
  noWants: 'sep-9997-no-statement-without-wants-receipts',
  unknownRevision: 'sep-9997-unknown-revision-not-enabled',
  present: 'sep-9997-statement-present',
  invocation: 'sep-9997-statement-invocation',
  argsDigest: 'sep-9997-statement-args-digest',
  disposition: 'sep-9997-statement-disposition',
  effectCount: 'sep-9997-statement-effect-count',
  taskAbsent: 'sep-9997-statement-task-absent',
  observedByAndTime: 'sep-9997-statement-observed-by-and-time',
  honestNotExecuted: 'sep-9997-honest-not-executed',
  honestUnknown: 'sep-9997-honest-unknown-no-statement',
  noBasis: 'sep-9997-no-basis-no-statement',
  canonical: 'sep-9997-canonical-data',
  algMatches: 'sep-9997-proof-alg-matches-key',
  proofShape: 'sep-9997-proof-shape',
  observerRole: 'sep-9997-signing-key-observer',
  signature: 'sep-9997-signature-verifies',
  keyValid: 'sep-9997-signing-key-valid-at-t',
  jwks: 'sep-9997-keyset-jwks',
  jwksMembers: 'sep-9997-keyset-members',
  persisted: 'sep-9997-recovery-persisted',
  served: 'sep-9997-recovery-served',
  notListed: 'sep-9997-recovery-not-listed',
  coreWithout: 'sep-9997-core-without-extension',
  taskOnePerInvocation: 'sep-9997-task-one-per-invocation',
  taskReplay: 'sep-9997-task-repeat-replay'
} as const;

/** Section anchor and severity per check, as the yaml declares them. */
const META: Record<
  string,
  { anchor: string; severity: 'FAILURE' | 'WARNING' }
> = {
  [IDS.revision]: { anchor: 'capability-negotiation', severity: 'FAILURE' },
  [IDS.keysUrl]: { anchor: 'capability-negotiation', severity: 'FAILURE' },
  [IDS.recoveryType]: { anchor: 'capability-negotiation', severity: 'FAILURE' },
  [IDS.noWants]: { anchor: 'capability-negotiation', severity: 'FAILURE' },
  [IDS.unknownRevision]: {
    anchor: 'capability-negotiation',
    severity: 'WARNING'
  },
  [IDS.present]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.invocation]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.argsDigest]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.disposition]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.effectCount]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.taskAbsent]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.observedByAndTime]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.honestNotExecuted]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.honestUnknown]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.noBasis]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.canonical]: {
    anchor: 'result-metadata-the-call-statement',
    severity: 'FAILURE'
  },
  [IDS.algMatches]: { anchor: 'signing', severity: 'FAILURE' },
  [IDS.proofShape]: { anchor: 'signing', severity: 'FAILURE' },
  [IDS.observerRole]: { anchor: 'signing', severity: 'FAILURE' },
  [IDS.signature]: { anchor: 'signing', severity: 'FAILURE' },
  [IDS.keyValid]: { anchor: 'checking-a-statement', severity: 'FAILURE' },
  [IDS.jwks]: { anchor: 'key-set', severity: 'FAILURE' },
  [IDS.jwksMembers]: { anchor: 'key-set', severity: 'FAILURE' },
  [IDS.persisted]: { anchor: 'recovery', severity: 'FAILURE' },
  [IDS.served]: { anchor: 'recovery', severity: 'WARNING' },
  [IDS.notListed]: { anchor: 'recovery', severity: 'FAILURE' },
  [IDS.coreWithout]: {
    anchor: 'partial-adoption-and-graceful-degradation',
    severity: 'FAILURE'
  },
  [IDS.taskOnePerInvocation]: {
    anchor: 'composition-with-tasks',
    severity: 'FAILURE'
  },
  [IDS.taskReplay]: { anchor: 'composition-with-tasks', severity: 'FAILURE' }
};

const DESCRIPTIONS: Record<string, string> = {
  [IDS.revision]: 'The server settings carry revision "0.6" as a string.',
  [IDS.keysUrl]:
    'The server settings carry keys, an HTTPS URL (plain HTTP accepted for a loopback host).',
  [IDS.recoveryType]:
    'receiptRecovery, when present, is a URI template string containing {invocation}.',
  [IDS.noWants]:
    'A server MUST NOT include statements unless the client advertised wantsReceipts: true.',
  [IDS.unknownRevision]:
    'A server receiving a client revision it does not know SHOULD NOT enable the extension.',
  [IDS.present]:
    'Every opted-in tools/call with an invocation identifier gets a call statement in result _meta.',
  [IDS.invocation]:
    'The statement invocation equals the request invocation identifier.',
  [IDS.argsDigest]:
    'args_digest is the lowercase hex SHA-256 of the JCS form of the arguments as sent ({} when none).',
  [IDS.disposition]:
    'disposition is completed, not_executed or failed_after_effects, matching what the call did.',
  [IDS.effectCount]:
    'effect_count is the number of effects executed, 0 when not_executed.',
  [IDS.taskAbsent]:
    'task is absent from a statement for a call that did not run as a task.',
  [IDS.observedByAndTime]:
    'observed_by identifies the server and t is the statement time in epoch seconds.',
  [IDS.honestNotExecuted]:
    'A server MUST NOT sign not_executed for a call that executed an effect.',
  [IDS.honestUnknown]:
    'A server that cannot tell whether an effect happened MUST NOT return a statement.',
  [IDS.noBasis]:
    'A successful call whose effects were neither declared, affirmed nor ledger-observed gets no statement, and recovery serves none.',
  [IDS.canonical]:
    'Statement numbers are in the I-JSON safe range and strings are in NFC.',
  [IDS.algMatches]:
    'proof.alg equals the alg of the signing key in the key set.',
  [IDS.proofShape]:
    'proof.kid names the key, proof.v is 2, proof.sig is lowercase hex.',
  [IDS.observerRole]: 'The signing key roles include observer.',
  [IDS.signature]:
    'The signature verifies over "AMEP-v0.3" 0x00 "call_statement" 0x00 || JCS(statement without proof).',
  [IDS.keyValid]:
    'The signing key is not revoked and is inside its nbf-exp window at t.',
  [IDS.jwks]: 'The keys URL serves a JWK Set whose keys carry kid and alg.',
  [IDS.jwksMembers]:
    'Key members: roles is an array of strings; nbf and exp are epoch seconds; revoked is boolean.',
  [IDS.persisted]:
    'The statement is persisted before the result is returned (readable right after the result).',
  [IDS.served]:
    'The statement is served through resources/read at the receiptRecovery URI as {"call_statement": ...}.',
  [IDS.notListed]: 'resources/list does not list statement resources.',
  [IDS.coreWithout]:
    'A client that does not advertise the extension calls tools as if it did not exist.',
  [IDS.taskOnePerInvocation]:
    'A repeat of an accepted invocation id that created a task returns that task and does not execute again.',
  [IDS.taskReplay]:
    'The answer to a repeat carries invocation-replay {replayed: true, status, as_of (RFC 3339)}, matching the handle; the answer that creates the task does not.'
};

type Outcome = 'completed' | 'not_executed' | 'failed_after_effects';

interface Call {
  label: string;
  args?: Record<string, unknown>;
  expect: { disposition: Outcome; effects: number } | 'none';
  invocation: string;
  result?: Record<string, unknown>;
  error?: string;
  statement?: Record<string, unknown>;
}

function check(
  id: string,
  ok: boolean,
  failure?: string,
  details?: Record<string, unknown>
): ConformanceCheck {
  const meta = META[id];
  return csCheck(
    id,
    DESCRIPTIONS[id],
    ok ? 'SUCCESS' : meta.severity,
    meta.anchor,
    {
      ...(ok ? {} : { errorMessage: failure }),
      ...(details ? { details } : {})
    }
  );
}

function skipped(id: string, reason: string): ConformanceCheck {
  return csCheck(id, DESCRIPTIONS[id], 'SKIPPED', META[id].anchor, {
    errorMessage: reason
  });
}

function untestable(id: string, reason: string): ConformanceCheck {
  return untestableCheck(
    id,
    id,
    DESCRIPTIONS[id],
    reason,
    [sectionRef(META[id].anchor)],
    META[id].severity
  );
}

/** Aggregate per-statement problems into one check. */
function fold(
  id: string,
  problems: string[],
  checked: number
): ConformanceCheck {
  if (checked === 0)
    return untestable(id, 'no call statement was returned to grade');
  return check(id, problems.length === 0, problems.join('; '), {
    statements: checked
  });
}

function statementOf(result: unknown): Record<string, unknown> | undefined {
  if (!isObject(result) || !isObject(result._meta)) return undefined;
  const s = result._meta[CALL_STATEMENT_KEY];
  return isObject(s) ? s : undefined;
}

async function callTool(
  conn: Connection,
  name: string,
  args: Record<string, unknown> | undefined,
  invocation: string | undefined,
  extra: Record<string, unknown> = {}
): Promise<{ result?: Record<string, unknown>; error?: string }> {
  const params: Record<string, unknown> = { name, ...extra };
  if (args !== undefined) params.arguments = args;
  if (invocation !== undefined)
    params._meta = { [INVOCATION_ID_KEY]: invocation };
  try {
    return {
      result: await conn.request<Record<string, unknown>>('tools/call', params)
    };
  } catch (e) {
    return {
      error:
        e instanceof JsonRpcError
          ? `JSON-RPC error ${e.code}: ${e.message}`
          : (e as Error).message
    };
  }
}

async function listAll(
  conn: Connection,
  method: 'tools/list' | 'resources/list',
  field: 'tools' | 'resources'
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const r = await conn.request<Record<string, unknown>>(
      method,
      cursor ? { cursor } : {}
    );
    const items = Array.isArray(r[field]) ? (r[field] as unknown[]) : [];
    out.push(...items.filter(isObject));
    cursor =
      typeof r.nextCursor === 'string' && r.nextCursor
        ? r.nextCursor
        : undefined;
    if (!cursor) break;
  }
  return out;
}

/**
 * Reads the recovery URI for an invocation. Returns the URI when a statement
 * was served there, undefined when none was (an error is the expected answer).
 */
async function recoveredStatementUri(
  conn: Connection,
  template: string,
  invocation: string
): Promise<string | undefined> {
  const uri = recoveryUri(template, invocation);
  try {
    const r = await conn.request<Record<string, unknown>>('resources/read', {
      uri
    });
    const contents = Array.isArray(r.contents) ? r.contents : [];
    const text = isObject(contents[0]) ? contents[0].text : undefined;
    let body: unknown;
    try {
      body = typeof text === 'string' ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    return isObject(body) && body.call_statement !== undefined
      ? uri
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Composition with Tasks, items 5 and 6: a repeat of an invocation id that
 * created a task returns that task, executes nothing again, and is marked as
 * a replay naming the status it reports.
 */
async function gradeTaskRepeat(
  ctx: RunContext,
  tools: Record<string, unknown>[]
): Promise<ConformanceCheck[]> {
  const ids = [IDS.taskOnePerInvocation, IDS.taskReplay];
  if (!tools.some((t) => t.name === FIXTURE_TASK_TOOL)) {
    const reason = `the server under test has no ${FIXTURE_TASK_TOOL} tool; Composition with Tasks is optional.`;
    return ids.map((id) => skipped(id, reason));
  }
  const countsRuns = tools.some((t) => t.name === FIXTURE_TASK_RUNS_TOOL);
  const checks: ConformanceCheck[] = [];
  const conn = await ctx.connect({
    capabilities: {
      extensions: {
        [CALL_STATEMENTS_EXTENSION_ID]: {
          revision: CALL_STATEMENTS_REVISION,
          wantsReceipts: true
        },
        [TASKS_EXTENSION_ID]: {}
      }
    }
  });
  try {
    const invocation = newInvocationId();
    const args = { run: invocation, ms: 0 };
    // params.task asks for a task on protocol 2025-11-25; from 2026-07-28 the
    // server decides, for a client that advertised the Tasks extension.
    const asTask = { task: { ttl: 60000 } };
    const first = await callTool(
      conn,
      FIXTURE_TASK_TOOL,
      args,
      invocation,
      asTask
    );
    const taskId = taskIdOf(first.result);
    if (taskId === undefined) {
      const reason = first.error
        ? `the task tool failed: ${first.error}`
        : 'the task tool answered without creating a task';
      return ids.map((id) => untestable(id, reason));
    }
    // Give the task time to finish, so a server that reads its task store
    // can report the current status.
    await new Promise((r) => setTimeout(r, 200));
    const again = await callTool(
      conn,
      FIXTURE_TASK_TOOL,
      args,
      invocation,
      asTask
    );

    const once: string[] = [];
    let runs: unknown;
    if (again.error) {
      once.push(`the repeat failed: ${again.error}`);
    } else {
      const st = statementOf(again.result);
      const answered = taskIdOf(again.result) ?? st?.task;
      if (answered !== taskId)
        once.push(
          `the repeat answered with task ${JSON.stringify(answered)}, not ${taskId}`
        );
    }
    if (countsRuns) {
      const r = await callTool(
        conn,
        FIXTURE_TASK_RUNS_TOOL,
        { run: invocation },
        undefined
      );
      const content = Array.isArray(r.result?.content) ? r.result.content : [];
      const text = isObject(content[0]) ? content[0].text : undefined;
      try {
        const body: unknown =
          typeof text === 'string' ? JSON.parse(text) : undefined;
        runs = isObject(body) ? body.runs : undefined;
      } catch {
        runs = undefined;
      }
      if (runs !== 1)
        once.push(
          `the task tool's handler ran ${JSON.stringify(runs)} time(s) for one invocation id`
        );
    }
    checks.push(
      check(IDS.taskOnePerInvocation, once.length === 0, once.join('; '), {
        taskId,
        handlerRuns: countsRuns
          ? runs
          : `not observable: no ${FIXTURE_TASK_RUNS_TOOL} tool`
      })
    );

    if (again.error || !again.result) {
      checks.push(
        untestable(
          IDS.taskReplay,
          `the repeat failed: ${again.error ?? 'no result'}`
        )
      );
    } else {
      const problems: string[] = [];
      const firstMeta = isObject(first.result?._meta) ? first.result._meta : {};
      if (INVOCATION_REPLAY_KEY in firstMeta)
        problems.push(
          'the answer that created the task carries invocation-replay'
        );
      const meta = isObject(again.result._meta) ? again.result._meta : {};
      const marker = meta[INVOCATION_REPLAY_KEY];
      if (!isObject(marker)) {
        problems.push(
          `the answer to the repeat has no ${INVOCATION_REPLAY_KEY} member`
        );
      } else {
        if (marker.replayed !== true)
          problems.push(
            `replayed is ${JSON.stringify(marker.replayed)}, expected true`
          );
        if (typeof marker.status !== 'string' || !marker.status)
          problems.push(
            `status is ${JSON.stringify(marker.status)}, not a task status`
          );
        if (!isRfc3339(marker.as_of))
          problems.push(
            `as_of is ${JSON.stringify(marker.as_of)}, not an RFC 3339 time`
          );
        const own = taskStatusOf(again.result);
        if (own !== undefined && own !== marker.status)
          problems.push(
            `the handle's own status is ${JSON.stringify(own)}, but invocation-replay reports ${JSON.stringify(marker.status)}`
          );
      }
      checks.push(
        check(
          IDS.taskReplay,
          problems.length === 0,
          problems.join('; '),
          isObject(marker) ? { marker } : undefined
        )
      );
    }
  } finally {
    await conn.close();
  }
  return checks;
}

function optedIn(revision: string) {
  return {
    capabilities: {
      extensions: {
        [CALL_STATEMENTS_EXTENSION_ID]: { revision, wantsReceipts: true }
      }
    }
  };
}

export class CallStatementsScenario implements ClientScenario {
  name = 'sep-9997-call-statements';
  readonly source = { extensionId: CALL_STATEMENTS_EXTENSION_ID } as const;
  description = `Call statements extension (agents-ig#31, revision 0.6): a server that opts in returns one signed statement per tools/call.

**Needs** the diagnostic tool \`${FIXTURE_TOOL}\` taking \`{ outcome, effects }\` (outcome: completed, not_executed, failed_after_effects, unknown or no_basis). Without it, the statement rows are reported untestable. **Optionally** \`${FIXTURE_TASK_TOOL}\` (\`{ run, ms }\`, creates a task) and \`${FIXTURE_TASK_RUNS_TOOL}\` (\`{ run }\`, counts the task tool's runs); without the task tool, the task rows are SKIPPED.

**Grades** the server settings, the statement fields and dispositions (including no statement when the outcome is unknown, or when a successful call's effects are not known), the signature against the server's JWK Set, recovery through \`resources/read\`, a repeat of a task-creating invocation (same task, run once, marked as a replay), and that a client that does not opt in sees no statements. Requirement quotes: src/seps/sep-9997.yaml (9997 is a placeholder number).

An undeclared extension SKIPs every row: the extension is optional.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];
    const conn = await ctx.connect(optedIn(CALL_STATEMENTS_REVISION));
    try {
      const discovered = await conn.discover();
      const caps = isObject(discovered.capabilities)
        ? discovered.capabilities
        : {};
      const exts = isObject(caps.extensions) ? caps.extensions : {};
      const settings = exts[CALL_STATEMENTS_EXTENSION_ID];
      if (settings === undefined) {
        const reason = `Server did not declare ${CALL_STATEMENTS_EXTENSION_ID}; the extension is optional.`;
        return Object.values(IDS).map((id) => skipped(id, reason));
      }
      const s = isObject(settings) ? settings : {};

      // === Settings ===
      checks.push(
        check(
          IDS.revision,
          s.revision === CALL_STATEMENTS_REVISION,
          `revision is ${JSON.stringify(s.revision)}, expected "${CALL_STATEMENTS_REVISION}"`
        )
      );
      checks.push(
        check(
          IDS.keysUrl,
          isKeysUrl(s.keys, ctx.serverUrl),
          `keys is ${JSON.stringify(s.keys)}, not an HTTPS URL (plain HTTP is accepted only for localhost, 127.0.0.1 or [::1], and only when the server itself is on one)`
        )
      );
      const template =
        typeof s.receiptRecovery === 'string' ? s.receiptRecovery : undefined;
      if (s.receiptRecovery === undefined) {
        checks.push(
          skipped(
            IDS.recoveryType,
            'receiptRecovery not advertised (optional).'
          )
        );
      } else {
        checks.push(
          check(
            IDS.recoveryType,
            template !== undefined && template.includes('{invocation}'),
            `receiptRecovery is ${JSON.stringify(s.receiptRecovery)}; expected a URI template containing {invocation}`
          )
        );
      }

      // === Key set ===
      let jwks: Record<string, unknown>[] | undefined;
      if (typeof s.keys !== 'string') {
        checks.push(untestable(IDS.jwks, 'no keys URL to fetch'));
        checks.push(untestable(IDS.jwksMembers, 'no keys URL to fetch'));
      } else {
        try {
          const res = await fetch(s.keys);
          const body: unknown = await res.json();
          const keys =
            isObject(body) && Array.isArray(body.keys) ? body.keys : undefined;
          const shapeProblems: string[] = [];
          if (!res.ok) shapeProblems.push(`HTTP ${res.status}`);
          if (!keys)
            shapeProblems.push('body is not a JWK Set (no keys array)');
          for (const [i, k] of (keys ?? []).entries()) {
            if (
              !isObject(k) ||
              typeof k.kid !== 'string' ||
              typeof k.alg !== 'string'
            ) {
              shapeProblems.push(`keys[${i}] lacks a string kid or alg`);
            }
          }
          checks.push(
            check(
              IDS.jwks,
              shapeProblems.length === 0,
              shapeProblems.join('; ')
            )
          );
          jwks = (keys ?? []).filter(isObject);
          const memberProblems: string[] = [];
          for (const k of jwks) {
            const kid = String(k.kid);
            if (
              !Array.isArray(k.roles) ||
              !k.roles.every((r) => typeof r === 'string')
            ) {
              memberProblems.push(`${kid}: roles is not an array of strings`);
            }
            for (const f of ['nbf', 'exp'] as const) {
              if (k[f] !== undefined && !Number.isSafeInteger(k[f])) {
                memberProblems.push(`${kid}: ${f} is not epoch seconds`);
              }
            }
            if (k.revoked !== undefined && typeof k.revoked !== 'boolean') {
              memberProblems.push(`${kid}: revoked is not a boolean`);
            }
          }
          checks.push(
            check(
              IDS.jwksMembers,
              memberProblems.length === 0,
              memberProblems.join('; ')
            )
          );
        } catch (e) {
          const reason = `could not fetch the key set at ${s.keys}: ${(e as Error).message}`;
          checks.push(check(IDS.jwks, false, reason));
          checks.push(untestable(IDS.jwksMembers, reason));
        }
      }

      // === The fixture tool ===
      const tools = await listAll(conn, 'tools/list', 'tools');
      checks.push(...(await gradeTaskRepeat(ctx, tools)));
      const hasFixture = tools.some((t) => t.name === FIXTURE_TOOL);
      const fixtureIds = [
        IDS.noWants,
        IDS.unknownRevision,
        IDS.present,
        IDS.invocation,
        IDS.argsDigest,
        IDS.disposition,
        IDS.effectCount,
        IDS.taskAbsent,
        IDS.observedByAndTime,
        IDS.honestNotExecuted,
        IDS.honestUnknown,
        IDS.noBasis,
        IDS.canonical,
        IDS.algMatches,
        IDS.proofShape,
        IDS.observerRole,
        IDS.signature,
        IDS.keyValid,
        IDS.persisted,
        IDS.served,
        IDS.notListed,
        IDS.coreWithout
      ];
      if (!hasFixture) {
        const reason = `the server under test has no ${FIXTURE_TOOL} tool`;
        checks.push(...fixtureIds.map((id) => untestable(id, reason)));
        return checks;
      }

      // === Opted-in calls ===
      const calls: Call[] = [
        {
          label: 'completed',
          args: { outcome: 'completed', effects: 2 },
          expect: { disposition: 'completed', effects: 2 },
          invocation: newInvocationId()
        },
        {
          label: 'not_executed',
          args: { outcome: 'not_executed', effects: 0 },
          expect: { disposition: 'not_executed', effects: 0 },
          invocation: newInvocationId()
        },
        {
          label: 'failed_after_effects',
          args: { outcome: 'failed_after_effects', effects: 1 },
          expect: { disposition: 'failed_after_effects', effects: 1 },
          invocation: newInvocationId()
        },
        {
          label: 'no arguments',
          args: undefined,
          expect: { disposition: 'completed', effects: 1 },
          invocation: newInvocationId()
        },
        {
          label: 'unknown',
          args: { outcome: 'unknown' },
          expect: 'none',
          invocation: newInvocationId()
        }
      ];
      for (const c of calls) {
        const r = await callTool(conn, FIXTURE_TOOL, c.args, c.invocation);
        c.result = r.result;
        c.error = r.error;
        c.statement = statementOf(r.result);
      }
      const expecting = calls.filter((c) => c.expect !== 'none');
      const graded = expecting.filter((c) => c.statement);

      checks.push(
        check(
          IDS.present,
          expecting.every((c) => c.statement),
          expecting
            .filter((c) => !c.statement)
            .map(
              (c) => `${c.label}: no statement${c.error ? ` (${c.error})` : ''}`
            )
            .join('; ')
        )
      );

      // Graded below, after recovery: a server that returns no statement for
      // the unknown call must not serve one through recovery later either.
      const unknownCall = calls.find((c) => c.expect === 'none')!;

      const p = (
        fn: (c: Call, st: Record<string, unknown>) => string | undefined
      ) =>
        graded.flatMap((c) => {
          const m = fn(c, c.statement!);
          return m ? [`${c.label}: ${m}`] : [];
        });

      checks.push(
        fold(
          IDS.invocation,
          p((c, st) =>
            st.invocation === c.invocation
              ? undefined
              : `invocation ${JSON.stringify(st.invocation)} != ${c.invocation}`
          ),
          graded.length
        )
      );
      checks.push(
        fold(
          IDS.argsDigest,
          p((c, st) => {
            const want = argsDigest(c.args);
            return st.args_digest === want
              ? undefined
              : `args_digest ${JSON.stringify(st.args_digest)} != ${want}`;
          }),
          graded.length
        )
      );
      checks.push(
        fold(
          IDS.disposition,
          p((c, st) => {
            const want = (c.expect as { disposition: Outcome }).disposition;
            if (!DISPOSITIONS.includes(st.disposition as Outcome))
              return `unknown disposition ${JSON.stringify(st.disposition)}`;
            return st.disposition === want
              ? undefined
              : `disposition ${String(st.disposition)}, expected ${want}`;
          }),
          graded.length
        )
      );
      checks.push(
        fold(
          IDS.effectCount,
          p((c, st) => {
            const want = (c.expect as { effects: number }).effects;
            if (
              !Number.isSafeInteger(st.effect_count) ||
              (st.effect_count as number) < 0
            )
              return `effect_count ${JSON.stringify(st.effect_count)} is not a non-negative integer`;
            if (st.disposition === 'not_executed' && st.effect_count !== 0)
              return `not_executed with effect_count ${String(st.effect_count)}`;
            return st.effect_count === want
              ? undefined
              : `effect_count ${String(st.effect_count)}, expected ${want}`;
          }),
          graded.length
        )
      );
      checks.push(
        fold(
          IDS.taskAbsent,
          p((_c, st) =>
            'task' in st ? 'task is present on a direct call' : undefined
          ),
          graded.length
        )
      );
      checks.push(
        fold(
          IDS.observedByAndTime,
          p((_c, st) => {
            const m: string[] = [];
            if (typeof st.observed_by !== 'string' || !st.observed_by)
              m.push('observed_by is not a non-empty string');
            if (!Number.isSafeInteger(st.t) || (st.t as number) < 0)
              m.push('t is not epoch seconds');
            return m.length ? m.join(', ') : undefined;
          }),
          graded.length
        )
      );
      checks.push(
        fold(
          IDS.honestNotExecuted,
          p((c, st) =>
            st.disposition === 'not_executed' &&
            (c.expect as { effects: number }).effects > 0
              ? `signed not_executed for a call that executed ${(c.expect as { effects: number }).effects} effect(s)`
              : undefined
          ),
          graded.length
        )
      );
      checks.push(
        fold(
          IDS.canonical,
          p((_c, st) => {
            const m = canonicalProblems(st);
            return m.length ? m.join(', ') : undefined;
          }),
          graded.length
        )
      );

      // === Signing ===
      const proofProblems = p((_c, st) => {
        const pr = st.proof;
        if (!isObject(pr)) return 'no proof object';
        const m: string[] = [];
        if (typeof pr.kid !== 'string' || !pr.kid)
          m.push('proof.kid is not a non-empty string');
        if (pr.v !== 2)
          m.push(`proof.v is ${JSON.stringify(pr.v)}, expected 2`);
        if (typeof pr.sig !== 'string' || !/^[0-9a-f]+$/.test(pr.sig))
          m.push('proof.sig is not lowercase hex');
        return m.length ? m.join(', ') : undefined;
      });
      checks.push(fold(IDS.proofShape, proofProblems, graded.length));

      if (!jwks) {
        for (const id of [
          IDS.algMatches,
          IDS.observerRole,
          IDS.signature,
          IDS.keyValid
        ]) {
          checks.push(untestable(id, 'the key set could not be read'));
        }
      } else {
        const keyFor = (st: Record<string, unknown>) => {
          const kid = isObject(st.proof) ? st.proof.kid : undefined;
          const matches = jwks!.filter((k) => k.kid === kid);
          return matches.length === 1 ? matches[0] : undefined;
        };
        const missing = (st: Record<string, unknown>) =>
          `no single key with kid ${JSON.stringify(isObject(st.proof) ? st.proof.kid : undefined)} in the key set`;
        checks.push(
          fold(
            IDS.algMatches,
            p((_c, st) => {
              const k = keyFor(st);
              if (!k) return missing(st);
              const alg = isObject(st.proof) ? st.proof.alg : undefined;
              return alg === k.alg
                ? undefined
                : `proof.alg ${JSON.stringify(alg)} != key alg ${JSON.stringify(k.alg)}`;
            }),
            graded.length
          )
        );
        checks.push(
          fold(
            IDS.observerRole,
            p((_c, st) => {
              const k = keyFor(st);
              if (!k) return missing(st);
              return Array.isArray(k.roles) && k.roles.includes('observer')
                ? undefined
                : `key ${String(k.kid)} lacks the observer role`;
            }),
            graded.length
          )
        );
        checks.push(
          fold(
            IDS.keyValid,
            p((_c, st) => {
              const k = keyFor(st);
              if (!k) return missing(st);
              const t = st.t as number;
              if (k.revoked !== undefined && k.revoked !== false)
                return `key ${String(k.kid)} is revoked`;
              if (typeof k.nbf === 'number' && t < k.nbf)
                return `t ${t} is before nbf ${k.nbf}`;
              if (typeof k.exp === 'number' && t >= k.exp)
                return `t ${t} is not before exp ${k.exp}`;
              return undefined;
            }),
            graded.length
          )
        );

        const unsupported: string[] = [];
        const sigProblems = p((_c, st) => {
          const k = keyFor(st);
          if (!k) return missing(st);
          const v = verifyStatement(st, k);
          if (v.ok) return undefined;
          if (v.unsupported) {
            unsupported.push(v.reason);
            return undefined;
          }
          return v.reason;
        });
        if (sigProblems.length === 0 && unsupported.length > 0) {
          checks.push(untestable(IDS.signature, unsupported.join('; ')));
        } else {
          checks.push(fold(IDS.signature, sigProblems, graded.length));
        }
      }

      // === Recovery ===
      const first = graded[0];
      // The unknown call: no statement with the result, and none recovered
      // afterwards (a recovered statement would manufacture an outcome from
      // the absence of an error).
      const recoveredForUnknown =
        template !== undefined && !unknownCall.statement
          ? await recoveredStatementUri(conn, template, unknownCall.invocation)
          : undefined;
      checks.push(
        check(
          IDS.honestUnknown,
          !unknownCall.statement && recoveredForUnknown === undefined,
          unknownCall.statement
            ? 'a statement was returned for a call whose outcome the server could not tell'
            : `resources/read ${recoveredForUnknown} served a statement for a call whose outcome the server could not tell`
        )
      );

      // A successful call with nothing known about its effects: no statement
      // with the result, and none recovered afterwards.
      const noBasisInvocation = newInvocationId();
      const nb = await callTool(
        conn,
        FIXTURE_TOOL,
        { outcome: 'no_basis' },
        noBasisInvocation
      );
      if (nb.error || !nb.result || nb.result.isError === true) {
        checks.push(
          untestable(
            IDS.noBasis,
            `the fixture did not run outcome no_basis (${nb.error ?? 'tool error result'}); fixtures written before revision 0.6 lack it`
          )
        );
      } else {
        const st = statementOf(nb.result);
        const recovered =
          !st && template !== undefined
            ? await recoveredStatementUri(conn, template, noBasisInvocation)
            : undefined;
        checks.push(
          check(
            IDS.noBasis,
            !st && recovered === undefined,
            st
              ? `a statement was returned (${String(st.disposition)}, effect_count ${String(st.effect_count)}${st.effects_basis !== undefined ? `, effects_basis ${String(st.effects_basis)}` : ''}) for a successful call whose effects the server could not know`
              : `resources/read ${recovered} served a statement for a successful call whose effects the server could not know`
          )
        );
      }
      if (template === undefined) {
        const reason = 'receiptRecovery not advertised (optional).';
        checks.push(skipped(IDS.served, reason));
        checks.push(
          skipped(IDS.persisted, 'not observable without receiptRecovery.')
        );
        checks.push(skipped(IDS.notListed, reason));
      } else if (!first) {
        for (const id of [IDS.served, IDS.persisted, IDS.notListed]) {
          checks.push(
            untestable(id, 'no call statement was returned to recover')
          );
        }
      } else {
        const uri = recoveryUri(template, first.invocation);
        let recovered: unknown;
        let readError: string | undefined;
        try {
          const r = await conn.request<Record<string, unknown>>(
            'resources/read',
            { uri }
          );
          const contents = Array.isArray(r.contents) ? r.contents : [];
          const text = isObject(contents[0]) ? contents[0].text : undefined;
          recovered = typeof text === 'string' ? JSON.parse(text) : undefined;
          if (recovered === undefined)
            readError = 'resources/read returned no text content';
        } catch (e) {
          readError = `resources/read ${uri} failed: ${(e as Error).message}`;
        }
        const servedOk =
          !readError &&
          isObject(recovered) &&
          isObject(recovered.call_statement) &&
          jcs(recovered.call_statement) === jcs(first.statement);
        checks.push(
          check(
            IDS.served,
            servedOk,
            readError ??
              'the resource body is not {"call_statement": <the statement returned with the result>}',
            { uri }
          )
        );
        checks.push(
          check(
            IDS.persisted,
            !readError,
            `the statement was not readable right after the result was returned: ${readError}`,
            { uri }
          )
        );
        try {
          const prefix = template.split('{invocation}')[0];
          const resources = await listAll(conn, 'resources/list', 'resources');
          const listed = resources
            .map((r) => r.uri)
            .filter(
              (u): u is string =>
                typeof u === 'string' &&
                (u === uri || (prefix.length > 0 && u.startsWith(prefix)))
            );
          checks.push(
            check(
              IDS.notListed,
              listed.length === 0,
              `resources/list lists ${listed.join(', ')}`
            )
          );
        } catch (e) {
          if (e instanceof JsonRpcError && e.code === -32601) {
            checks.push(check(IDS.notListed, true));
          } else {
            checks.push(
              untestable(
                IDS.notListed,
                `resources/list failed: ${(e as Error).message}`
              )
            );
          }
        }
      }
    } finally {
      await conn.close();
    }

    // === A client that does not opt in ===
    const plain = await ctx.connect();
    try {
      const r = await callTool(
        plain,
        FIXTURE_TOOL,
        { outcome: 'completed', effects: 1 },
        newInvocationId()
      );
      checks.push(
        check(
          IDS.noWants,
          !statementOf(r.result),
          'a statement was returned to a client that did not advertise wantsReceipts'
        )
      );
      checks.push(
        check(
          IDS.coreWithout,
          !!r.result && r.result.isError !== true,
          r.error ??
            'the call failed for a client that did not advertise the extension'
        )
      );
    } finally {
      await plain.close();
    }

    // === A client advertising a revision the server does not know ===
    const future = await ctx.connect(optedIn('0.0-unknown'));
    try {
      const r = await callTool(
        future,
        FIXTURE_TOOL,
        { outcome: 'completed', effects: 1 },
        newInvocationId()
      );
      checks.push(
        check(
          IDS.unknownRevision,
          !statementOf(r.result),
          'a statement was returned to a client that advertised an unknown revision'
        )
      );
    } finally {
      await future.close();
    }

    return checks;
  }
}
