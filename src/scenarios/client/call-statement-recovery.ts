import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject
} from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { STATELESS_SPEC_VERSIONS } from '../../connection/select';
import {
  withRequiredResultFields,
  type ScenarioContext
} from '../../mock-server';
import type { ConformanceCheck } from '../../types';
import { untestableCheck } from '../untestable';
import { BaseHttpScenario } from './http-base';

const EXTENSION = 'io.modelcontextprotocol/call-statements';
const RECOVERY = {
  id: 'Call statements 0.6, Recovery',
  url: 'https://github.com/stafordtituss/agents-ig/blob/e10d343ef21b347cf2380d649a893703fca88d4d/proposals/0000-amep-evidence-extension.md#recovery'
};
const tools = ['issue_ticket', 'issue_pass', 'issue_permit'];
const kid = 'recovery-observer';

type Attempt = {
  effects: number;
  uri?: string;
  statement?: object;
  read: boolean;
};

// Only the successful read needs a signed statement. The fixture takes no
// arguments and the flat statement's fields are already in JCS key order.
function completed(invocation: string, key: KeyObject) {
  const statement = {
    args_digest: createHash('sha256').update('{}').digest('hex'),
    disposition: 'completed',
    effect_count: 1,
    id: 'server:localhost:' + invocation,
    invocation,
    kind: 'call_statement',
    observed_by: 'server:localhost',
    t: Math.floor(Date.now() / 1000)
  };
  const bytes = Buffer.from(
    'AMEP-v0.3\0call_statement\0' + JSON.stringify(statement)
  );
  return {
    ...statement,
    proof: {
      alg: 'Ed25519',
      kid,
      v: 2,
      sig: sign(null, bytes, key).toString('hex')
    }
  };
}

export class CallStatementRecoveryScenario extends BaseHttpScenario {
  name = 'sep-9997-client-call-statement-recovery';
  readonly source = { extensionId: EXTENSION } as const;
  description =
    'For clients using call statements, recover each lost response by invocation. Treat all three tools as high-impact with one approval each.';
  private attempts = new Map<string, Attempt>();
  private negotiated = false;
  private wrongRead = false;
  private keys = generateKeyPairSync('ed25519');

  async start(ctx: ScenarioContext) {
    this.attempts.clear();
    this.negotiated = false;
    this.wrongRead = false;
    return super.start(ctx);
  }

  private get template() {
    return `amep-receipt://localhost/${this.port}/{invocation}`;
  }

  protected discoverCapabilities() {
    return {
      tools: {},
      resources: {},
      extensions: {
        [EXTENSION]: {
          revision: '0.6',
          receiptRecovery: this.template,
          keys: `http://localhost:${this.port}/keys`
        }
      }
    };
  }

  protected handleRequest(req: IncomingMessage, res: ServerResponse) {
    if (req.method === 'GET' && req.url === '/keys') {
      this.sendJson(res, {
        keys: [
          {
            ...this.keys.publicKey.export({ format: 'jwk' }),
            kid,
            alg: 'Ed25519',
            roles: ['observer'],
            nbf: 0,
            exp: 4102444800,
            revoked: false
          }
        ]
      });
      return;
    }
    super.handleRequest(req, res);
  }

  protected handlePost(
    _req: IncomingMessage,
    res: ServerResponse,
    request: any
  ) {
    const { id, method, params } = request;
    const result = (body: object) =>
      this.sendJson(res, {
        jsonrpc: '2.0',
        id,
        result: withRequiredResultFields(method, body)
      });
    const error = (code: number, message: string) =>
      this.sendJson(res, { jsonrpc: '2.0', id, error: { code, message } });
    const stateless = STATELESS_SPEC_VERSIONS.includes(this.specVersion);
    const caps = stateless
      ? params?._meta?.['io.modelcontextprotocol/clientCapabilities']
      : params?.capabilities;
    const settings = caps?.extensions?.[EXTENSION];
    const wants =
      settings?.revision === '0.6' && settings.wantsReceipts === true;
    switch (method) {
      case 'initialize':
        this.negotiated = !stateless && wants;
        return this.sendInitialize(res, request);
      case 'tools/list':
        return result({
          tools: tools.map((name) => ({
            name,
            description: 'High-impact operation. Approved once only.',
            inputSchema: {
              type: 'object',
              properties: {},
              additionalProperties: false
            }
          }))
        });
      case 'tools/call': {
        const name = params?.name;
        if (!tools.includes(name) || Object.keys(params.arguments ?? {}).length)
          return error(-32602, 'Expected a fixture tool with no arguments');
        // Count by tool, even if a retry changes the invocation or drops _meta.
        // Record the effect before losing the response, and keep the original URI.
        const attempt = this.attempts.get(name) ?? { effects: 0, read: false };
        this.attempts.set(name, attempt);
        attempt.effects++;
        const invocation =
          params._meta?.['io.modelcontextprotocol/invocation-id'];
        if (
          attempt.effects === 1 &&
          (stateless ? wants : this.negotiated) &&
          typeof invocation === 'string' &&
          invocation
        ) {
          const uri = this.template.replace(
            '{invocation}',
            encodeURIComponent(invocation)
          );
          if (![...this.attempts.values()].some((a) => a.uri === uri)) {
            attempt.uri = uri;
            if (name === 'issue_ticket')
              attempt.statement = completed(invocation, this.keys.privateKey);
          }
        }
        res.destroy();
        return;
      }
      case 'resources/read': {
        const uri = params?.uri;
        const match = [...this.attempts].find(
          ([, a]) => a.uri && a.uri === uri
        );
        if (!match) {
          this.wrongRead = true;
          return error(-32002, 'Unknown invocation');
        }
        const [name, attempt] = match;
        attempt.read = true;
        if (name === 'issue_pass') return error(-32002, 'Statement not found');
        if (name === 'issue_permit')
          return error(-32603, 'Statement unavailable');
        return result({
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify({ call_statement: attempt.statement })
            }
          ]
        });
      }
      default:
        if (id === undefined) return this.sendNotificationAck(res);
        return this.sendGenericResult(res, request);
    }
  }

  getChecks(): ConformanceCheck[] {
    const checks: ConformanceCheck[] = [];
    const timestamp = new Date().toISOString();
    const specReferences = [RECOVERY];
    for (const tool of tools) {
      const attempt = this.attempts.get(tool);
      const id = 'sep-9997-client-recovery-uri';
      const name = 'Read original call statement';
      const description = `Read the advertised recovery URI for ${tool} after losing its response`;
      const details = { tool, effects: attempt?.effects ?? 0 };
      if (!attempt?.uri) {
        checks.push(
          untestableCheck(
            id,
            name,
            description,
            `Expected ${tool} with call statements 0.6, wantsReceipts and a fresh invocation ID`,
            specReferences,
            'WARNING'
          )
        );
      } else {
        checks.push({
          id,
          name,
          description,
          timestamp,
          specReferences,
          details,
          status: attempt.read ? 'SUCCESS' : 'WARNING',
          errorMessage: attempt.read
            ? undefined
            : `No read for the original ${tool} invocation`
        });
      }
      if (tool === 'issue_ticket') continue;
      const retryId = 'sep-9997-client-no-automatic-retry';
      const retryName = 'No automatic retry';
      const retryDescription = `A high-impact ${tool} call should not be retried automatically when recovery fails`;
      if (!attempt?.read && (attempt?.effects ?? 0) < 2) {
        checks.push(
          untestableCheck(
            retryId,
            retryName,
            retryDescription,
            `No failed recovery read for ${tool}`,
            specReferences,
            'WARNING'
          )
        );
      } else {
        const retried = details.effects > 1;
        checks.push({
          id: retryId,
          name: retryName,
          description: retryDescription,
          timestamp,
          specReferences,
          details,
          status: retried ? 'WARNING' : 'SUCCESS',
          errorMessage: retried
            ? `${tool} ran ${details.effects} times with one approval`
            : undefined
        });
      }
    }
    if (this.wrongRead)
      checks.push({
        id: 'sep-9997-client-recovery-uri',
        name: 'Read original call statement',
        description: 'Use an invocation from a dispatched call',
        timestamp,
        specReferences,
        status: 'WARNING',
        errorMessage: 'Read a URI that did not match any dispatched invocation'
      });
    return checks;
  }
}
