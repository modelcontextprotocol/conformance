import { describe, test, expect } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'http';
import type { AddressInfo } from 'net';
import { generateKeyPairSync, sign, type KeyObject } from 'crypto';
import { testContext } from '../../../connection/testing';
import { withRequiredResultFields } from '../../../mock-server';
import { takeWireViolations } from '../../../validation/wire-schema';
import { CallStatementsScenario } from './call-statements';
import {
  CALL_STATEMENTS_EXTENSION_ID,
  CALL_STATEMENT_KEY,
  FIXTURE_TOOL,
  INVOCATION_ID_KEY,
  argsDigest,
  isObject,
  signedBytes
} from './helpers';

// The fixture below speaks the stateless lifecycle only.
const STATELESS = '2026-07-28' as const;
const TEMPLATE = 'amep-receipt://{invocation}';

/**
 * Negative controls for sep-9997-call-statements. A minimal stateless server
 * implements the extension correctly, and each `Fault` breaks exactly one
 * requirement. The baseline run proves the checks do not false-positive; each
 * fault proves its check catches the break.
 *
 * The fixture serves its key set over plain HTTP on localhost, which the
 * scenario accepts as a loopback host; `keys-over-http-elsewhere` advertises
 * plain HTTP to a non-loopback host instead.
 */
type Fault =
  | 'none'
  | 'wrong-invocation'
  | 'digest-after-defaults'
  | 'bad-signature'
  | 'no-observer-role'
  | 'task-on-direct-call'
  | 'not-executed-after-effects'
  | 'statement-for-unknown'
  | 'recovers-unknown'
  | 'ignores-wants-receipts'
  | 'enables-unknown-revision'
  | 'lists-recovery'
  | 'not-persisted'
  | 'alg-mismatch'
  | 'revoked-key'
  | 'proof-v1'
  | 'not-nfc'
  | 'keys-over-http-elsewhere'
  | 'no-fixture-tool'
  | 'undeclared';

interface Fixture {
  url: string;
  server: Server;
}

async function readJsonBody(
  req: IncomingMessage
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
    string,
    unknown
  >;
}

function startFixture(fault: Fault): Promise<Fixture> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const now = Math.floor(Date.now() / 1000);
  const store = new Map<string, Record<string, unknown>>();
  let counter = 0;
  let base = '';

  const keySet = () => ({
    keys: [
      {
        ...jwk,
        kid: 'neg-observer-1',
        alg: 'Ed25519',
        use: 'sig',
        roles: fault === 'no-observer-role' ? ['issuer'] : ['observer'],
        nbf: now - 60,
        exp: now + 3600,
        revoked: fault === 'revoked-key'
      }
    ]
  });

  function signStatement(body: Record<string, unknown>, key: KeyObject) {
    const proof: Record<string, unknown> = {
      alg: fault === 'alg-mismatch' ? 'ML-DSA-65' : 'Ed25519',
      kid: 'neg-observer-1',
      v: fault === 'proof-v1' ? 1 : 2
    };
    const sig = sign(null, signedBytes(body), key).toString('hex');
    proof.sig =
      fault === 'bad-signature'
        ? sig.replace(/^./, (c) => (c === '0' ? '1' : '0'))
        : sig;
    return { ...body, proof };
  }

  function toolsCall(params: Record<string, unknown>): Record<string, unknown> {
    const meta = isObject(params._meta) ? params._meta : {};
    const caps = isObject(meta['io.modelcontextprotocol/clientCapabilities'])
      ? (meta['io.modelcontextprotocol/clientCapabilities'] as Record<
          string,
          unknown
        >)
      : {};
    const exts = isObject(caps.extensions) ? caps.extensions : {};
    const settings = exts[CALL_STATEMENTS_EXTENSION_ID];
    const wants =
      isObject(settings) &&
      settings.wantsReceipts === true &&
      (settings.revision === '0.5' || fault === 'enables-unknown-revision');
    const invocation = meta[INVOCATION_ID_KEY];
    const rawArgs = isObject(params.arguments) ? params.arguments : undefined;
    const args = { outcome: 'completed', ...(rawArgs ?? {}) } as {
      outcome: string;
      effects?: number;
    };
    const n = args.effects ?? 1;

    let disposition: string | undefined;
    let count = 0;
    let isError = false;
    switch (args.outcome) {
      case 'not_executed':
        disposition = 'not_executed';
        isError = true;
        break;
      case 'failed_after_effects':
        disposition =
          fault === 'not-executed-after-effects'
            ? 'not_executed'
            : 'failed_after_effects';
        count = fault === 'not-executed-after-effects' ? 0 : n;
        isError = true;
        break;
      case 'unknown':
        disposition =
          fault === 'statement-for-unknown' ? 'not_executed' : undefined;
        isError = true;
        break;
      default:
        disposition = 'completed';
        count = n;
    }
    const result: Record<string, unknown> = {
      content: [{ type: 'text', text: `outcome ${args.outcome}` }],
      ...(isError ? { isError: true } : {})
    };
    const optedIn =
      typeof invocation === 'string' &&
      (wants || fault === 'ignores-wants-receipts');
    if (fault === 'recovers-unknown' && optedIn && args.outcome === 'unknown') {
      // returns nothing with the result, but serves a completed statement
      // through recovery later
      const late = signStatement(
        {
          id: `server:neg:c-${++counter}`,
          kind: 'call_statement',
          invocation,
          args_digest: argsDigest(rawArgs),
          observed_by: 'server:neg',
          disposition: 'completed',
          effect_count: 1,
          t: Math.floor(Date.now() / 1000)
        },
        privateKey
      );
      store.set(invocation as string, late);
      return result;
    }
    if (!optedIn || disposition === undefined) return result;

    const body: Record<string, unknown> = {
      id: `server:neg:c-${++counter}`,
      kind: 'call_statement',
      invocation: fault === 'wrong-invocation' ? `${invocation}-x` : invocation,
      args_digest:
        fault === 'digest-after-defaults'
          ? argsDigest(args)
          : argsDigest(rawArgs),
      observed_by: fault === 'not-nfc' ? 'server:cafe\u0301' : 'server:neg',
      disposition,
      effect_count: count,
      t: Math.floor(Date.now() / 1000)
    };
    if (fault === 'task-on-direct-call') body.task = 'task-1';
    const statement = signStatement(body, privateKey);
    if (fault !== 'not-persisted') store.set(invocation as string, statement);
    return { ...result, _meta: { [CALL_STATEMENT_KEY]: statement } };
  }

  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/keys') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(keySet()));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const body = await readJsonBody(req);
    const method = body.method as string;
    const params = (isObject(body.params) ? body.params : {}) as Record<
      string,
      unknown
    >;
    const send = (result: object) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: withRequiredResultFields(method, result)
        })
      );
    };
    const fail = (code: number, message: string) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: { code, message }
        })
      );
    };

    switch (method) {
      case 'server/discover':
        send({
          supportedVersions: [STATELESS],
          capabilities: {
            tools: {},
            resources: {},
            extensions:
              fault === 'undeclared'
                ? {}
                : {
                    [CALL_STATEMENTS_EXTENSION_ID]: {
                      revision: '0.5',
                      receiptRecovery: TEMPLATE,
                      keys:
                        fault === 'keys-over-http-elsewhere'
                          ? 'http://keys.invalid/keys'
                          : `${base}/keys`
                    }
                  }
          },
          serverInfo: { name: 'call-statements-negative', version: '1.0.0' }
        });
        return;
      case 'tools/list':
        send({
          tools:
            fault === 'no-fixture-tool'
              ? []
              : [
                  {
                    name: FIXTURE_TOOL,
                    inputSchema: { type: 'object', properties: {} }
                  }
                ]
        });
        return;
      case 'tools/call':
        send(toolsCall(params));
        return;
      case 'resources/list':
        send({
          resources:
            fault === 'lists-recovery'
              ? [...store.keys()].map((id) => ({
                  uri: TEMPLATE.replace('{invocation}', encodeURIComponent(id)),
                  name: id
                }))
              : []
        });
        return;
      case 'resources/read': {
        const uri = String(params.uri ?? '');
        const prefix = TEMPLATE.split('{invocation}')[0];
        const statement = uri.startsWith(prefix)
          ? store.get(decodeURIComponent(uri.slice(prefix.length)))
          : undefined;
        if (!statement) {
          fail(-32602, `Resource not found: ${uri}`);
          return;
        }
        send({
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify({ call_statement: statement })
            }
          ]
        });
        return;
      }
      default:
        fail(-32601, `Method not found: ${method}`);
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, () => {
      const addr = server.address() as AddressInfo;
      base = `http://localhost:${addr.port}`;
      resolve({ url: `${base}/mcp`, server });
    });
  });
}

async function checksFor(fault: Fault) {
  const { url, server } = await startFixture(fault);
  try {
    const checks = await new CallStatementsScenario().run(
      testContext(url, STATELESS)
    );
    const violations = takeWireViolations().violations;
    return { checks: new Map(checks.map((c) => [c.id, c])), violations };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const ALL_SUCCEED = [
  'sep-9997-capability-keys-url',
  'sep-9997-capability-revision',
  'sep-9997-capability-receipt-recovery',
  'sep-9997-no-statement-without-wants-receipts',
  'sep-9997-unknown-revision-not-enabled',
  'sep-9997-statement-present',
  'sep-9997-statement-invocation',
  'sep-9997-statement-args-digest',
  'sep-9997-statement-disposition',
  'sep-9997-statement-effect-count',
  'sep-9997-statement-task-absent',
  'sep-9997-statement-observed-by-and-time',
  'sep-9997-honest-not-executed',
  'sep-9997-honest-unknown-no-statement',
  'sep-9997-canonical-data',
  'sep-9997-proof-alg-matches-key',
  'sep-9997-proof-shape',
  'sep-9997-signing-key-observer',
  'sep-9997-signature-verifies',
  'sep-9997-signing-key-valid-at-t',
  'sep-9997-keyset-jwks',
  'sep-9997-keyset-members',
  'sep-9997-recovery-persisted',
  'sep-9997-recovery-served',
  'sep-9997-recovery-not-listed',
  'sep-9997-core-without-extension'
];

describe('sep-9997-call-statements negative controls', () => {
  test('a correct implementation passes every check', async () => {
    const { checks, violations } = await checksFor('none');
    expect(violations).toEqual([]);
    const bad = ALL_SUCCEED.filter(
      (id) => checks.get(id)?.status !== 'SUCCESS'
    ).map(
      (id) =>
        `${id}: ${checks.get(id)?.status} ${checks.get(id)?.errorMessage ?? ''}`
    );
    expect(bad).toEqual([]);
    expect(checks.size).toBe(ALL_SUCCEED.length);
  });

  test.each<[Fault, string, 'FAILURE' | 'WARNING']>([
    ['wrong-invocation', 'sep-9997-statement-invocation', 'FAILURE'],
    ['digest-after-defaults', 'sep-9997-statement-args-digest', 'FAILURE'],
    ['bad-signature', 'sep-9997-signature-verifies', 'FAILURE'],
    ['no-observer-role', 'sep-9997-signing-key-observer', 'FAILURE'],
    ['task-on-direct-call', 'sep-9997-statement-task-absent', 'FAILURE'],
    ['not-executed-after-effects', 'sep-9997-honest-not-executed', 'FAILURE'],
    [
      'statement-for-unknown',
      'sep-9997-honest-unknown-no-statement',
      'FAILURE'
    ],
    ['recovers-unknown', 'sep-9997-honest-unknown-no-statement', 'FAILURE'],
    [
      'ignores-wants-receipts',
      'sep-9997-no-statement-without-wants-receipts',
      'FAILURE'
    ],
    [
      'enables-unknown-revision',
      'sep-9997-unknown-revision-not-enabled',
      'WARNING'
    ],
    ['lists-recovery', 'sep-9997-recovery-not-listed', 'FAILURE'],
    ['not-persisted', 'sep-9997-recovery-persisted', 'FAILURE'],
    ['not-persisted', 'sep-9997-recovery-served', 'WARNING'],
    ['alg-mismatch', 'sep-9997-proof-alg-matches-key', 'FAILURE'],
    ['revoked-key', 'sep-9997-signing-key-valid-at-t', 'FAILURE'],
    ['proof-v1', 'sep-9997-proof-shape', 'FAILURE'],
    ['not-nfc', 'sep-9997-canonical-data', 'FAILURE'],
    ['keys-over-http-elsewhere', 'sep-9997-capability-keys-url', 'FAILURE']
  ])('%s makes %s a %s', async (fault, id, status) => {
    const { checks } = await checksFor(fault);
    takeWireViolations();
    expect(checks.get(id)?.status).toBe(status);
  });

  test('a server that does not declare the extension skips every row', async () => {
    const { checks } = await checksFor('undeclared');
    expect([...checks.values()].every((c) => c.status === 'SKIPPED')).toBe(
      true
    );
  });

  test('a server without the fixture tool reports the statement rows untestable', async () => {
    const { checks } = await checksFor('no-fixture-tool');
    const present = checks.get('sep-9997-statement-present');
    expect(present?.status).toBe('FAILURE');
    expect(present?.details?.untestable).toBe(true);
    expect(checks.get('sep-9997-capability-revision')?.status).toBe('SUCCESS');
  });
});
