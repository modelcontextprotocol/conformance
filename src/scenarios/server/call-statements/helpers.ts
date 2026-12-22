/**
 * Shared helpers for the call statements extension scenario
 * (`io.modelcontextprotocol/call-statements`, agents-ig PR 31, revision 0.6).
 *
 * 9997 is a placeholder number: see the header of src/seps/sep-9997.yaml.
 */

import { createHash, createPublicKey, verify } from 'crypto';
import type {
  CheckStatus,
  ConformanceCheck,
  SpecReference
} from '../../../types';

export const CALL_STATEMENTS_EXTENSION_ID =
  'io.modelcontextprotocol/call-statements';
export const INVOCATION_ID_KEY = 'io.modelcontextprotocol/invocation-id';
export const CALL_STATEMENT_KEY = 'io.modelcontextprotocol/call-statement';
export const CALL_STATEMENTS_REVISION = '0.6';
/** Marks the answer to a repeat of an accepted invocation id (Composition with Tasks, item 6). */
export const INVOCATION_REPLAY_KEY =
  'io.modelcontextprotocol/invocation-replay';
export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';

/** The diagnostic tool the scenario drives. See src/seps/sep-9997.yaml. */
export const FIXTURE_TOOL = 'call_statements_conformance_fixture';
/** Optional: a tool that creates a task, for the Composition with Tasks rows. */
export const FIXTURE_TASK_TOOL = 'call_statements_conformance_task';
/** Optional: how many times the task tool's handler ran for one `run` key. */
export const FIXTURE_TASK_RUNS_TOOL = 'call_statements_conformance_task_runs';

export const DISPOSITIONS = [
  'completed',
  'not_executed',
  'failed_after_effects'
] as const;

/** Domain-separation prefix of the signed bytes (Signing). */
export const SIGNING_PREFIX = Buffer.concat([
  Buffer.from('AMEP-v0.3', 'utf8'),
  Buffer.from([0]),
  Buffer.from('call_statement', 'utf8'),
  Buffer.from([0])
]);

const PROPOSAL =
  'https://github.com/stafordtituss/agents-ig/blob/e10d343ef21b347cf2380d649a893703fca88d4d/proposals/0000-amep-evidence-extension.md';

export const SEP_9997_REF: SpecReference = {
  id: 'agents-ig#31 (call statements, revision 0.6)',
  url: `${PROPOSAL}#specification`
};

export function sectionRef(anchor: string): SpecReference {
  return { id: SEP_9997_REF.id, url: `${PROPOSAL}#${anchor}` };
}

export function csCheck(
  id: string,
  description: string,
  status: CheckStatus,
  anchor: string,
  extras: Partial<ConformanceCheck> = {}
): ConformanceCheck {
  return {
    id,
    name: id,
    description,
    status,
    timestamp: new Date().toISOString(),
    specReferences: [sectionRef(anchor)],
    ...extras
  };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * RFC 8785 (JCS). Object members are sorted by UTF-16 code units, which is
 * JavaScript's default string ordering, and primitives serialize exactly as
 * `JSON.stringify` does, which is what RFC 8785 specifies for strings and
 * numbers.
 */
export function jcs(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error('JCS: non-finite number');
    }
    const s = JSON.stringify(value);
    if (s === undefined)
      throw new Error(`JCS: cannot serialize ${typeof value}`);
    return s;
  }
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .map(
      (k) =>
        `${JSON.stringify(k)}:${jcs((value as Record<string, unknown>)[k])}`
    )
    .join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** `args_digest` as the proposal defines it. */
export function argsDigest(args: Record<string, unknown> | undefined): string {
  return sha256Hex(jcs(args ?? {}));
}

/** A fresh invocation identifier: `i-` and 128 random bits in base64url. */
export function newInvocationId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `i-${Buffer.from(bytes).toString('base64url')}`;
}

/** The bytes a call statement's signature covers. */
export function signedBytes(statement: Record<string, unknown>): Buffer {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { proof: _proof, ...body } = statement;
  return Buffer.concat([SIGNING_PREFIX, Buffer.from(jcs(body), 'utf8')]);
}

export type VerifyOutcome =
  | { ok: true }
  | { ok: false; reason: string; unsupported?: boolean };

/**
 * Verify a statement's signature under a JWK from the server's key set.
 * Ed25519 is required of every checker. ML-DSA-65 is checked when the Node
 * runtime can import the key, and reported as unsupported otherwise.
 */
export function verifyStatement(
  statement: Record<string, unknown>,
  jwk: Record<string, unknown>
): VerifyOutcome {
  const proof = statement.proof;
  if (!isObject(proof) || typeof proof.sig !== 'string') {
    return { ok: false, reason: 'statement has no proof.sig' };
  }
  if (!/^[0-9a-f]+$/.test(proof.sig) || proof.sig.length % 2 !== 0) {
    return { ok: false, reason: 'proof.sig is not lowercase hex' };
  }
  const sig = Buffer.from(proof.sig, 'hex');
  const data = signedBytes(statement);
  try {
    if (jwk.alg === 'Ed25519') {
      if (
        jwk.kty !== 'OKP' ||
        jwk.crv !== 'Ed25519' ||
        typeof jwk.x !== 'string'
      ) {
        return {
          ok: false,
          reason: 'Ed25519 key is not an OKP/Ed25519 JWK with x'
        };
      }
      const key = createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
        format: 'jwk'
      });
      return verify(null, data, key, sig)
        ? { ok: true }
        : { ok: false, reason: 'Ed25519 signature does not verify' };
    }
    if (jwk.alg === 'ML-DSA-65') {
      let key;
      try {
        key = createPublicKey({ key: jwk as never, format: 'jwk' });
      } catch {
        return {
          ok: false,
          unsupported: true,
          reason: 'this Node runtime cannot import an ML-DSA-65 JWK'
        };
      }
      return verify(null, data, key, sig)
        ? { ok: true }
        : { ok: false, reason: 'ML-DSA-65 signature does not verify' };
    }
    return {
      ok: false,
      unsupported: true,
      reason: `algorithm ${String(jwk.alg)} is not defined by revision 0.6`
    };
  } catch (e) {
    return { ok: false, reason: `verification error: ${(e as Error).message}` };
  }
}

/** Every number inside the I-JSON safe range, every string in NFC. */
export function canonicalProblems(value: unknown, path = '$'): string[] {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
      ? []
      : [`${path} is outside the I-JSON safe range`];
  }
  if (typeof value === 'string') {
    return value === value.normalize('NFC') ? [] : [`${path} is not NFC`];
  }
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => canonicalProblems(v, `${path}[${i}]`));
  }
  if (isObject(value)) {
    return Object.entries(value).flatMap(([k, v]) => [
      ...(k === k.normalize('NFC') ? [] : [`member name ${k} is not NFC`]),
      ...canonicalProblems(v, `${path}.${k}`)
    ]);
  }
  return [];
}

/** Loopback hosts, for which a plain-HTTP key set URL is accepted. */
export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The proposal types `keys` as an HTTPS URL. As with loopback redirect URIs in
 * OAuth (RFC 8252 section 7.3), plain HTTP is accepted for a loopback host, so
 * that a server running locally, as every conformance fixture does, can be
 * graded. Only when the server under test is itself on a loopback host: a
 * remote server advertising plain HTTP to localhost would point its clients
 * at their own machine. HTTP to any other host is rejected.
 */
export function isLoopbackUrl(value: string): boolean {
  try {
    return LOOPBACK_HOSTS.includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

export function isKeysUrl(value: unknown, serverUrl: string): boolean {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return (
      u.protocol === 'https:' ||
      (u.protocol === 'http:' &&
        LOOPBACK_HOSTS.includes(u.hostname) &&
        isLoopbackUrl(serverUrl))
    );
  } catch {
    return false;
  }
}

/** Fill `{invocation}` in a receiptRecovery template. */
export function recoveryUri(template: string, invocation: string): string {
  return template.split('{invocation}').join(encodeURIComponent(invocation));
}

/**
 * The task id of an answer that hands back a task: the flat handle of the
 * Tasks extension (`resultType: "task"`, `taskId`), or the nested
 * `task.taskId` of protocol 2025-11-25. Undefined otherwise.
 */
export function taskIdOf(result: unknown): string | undefined {
  if (!isObject(result)) return undefined;
  if (result.resultType === 'task' && typeof result.taskId === 'string')
    return result.taskId;
  if (isObject(result.task) && typeof result.task.taskId === 'string')
    return result.task.taskId;
  return undefined;
}

/** The task status a task handle carries in its own fields, flat or nested. */
export function taskStatusOf(result: unknown): unknown {
  if (!isObject(result)) return undefined;
  if (result.resultType === 'task') return result.status;
  return isObject(result.task) ? result.task.status : undefined;
}

/** An RFC 3339 date-time (section 5.6), as `as_of` must be. */
export function isRfc3339(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(
      value
    ) &&
    !Number.isNaN(Date.parse(value))
  );
}
