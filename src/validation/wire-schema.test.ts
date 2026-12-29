import { createServer, type Server } from 'http';
import { FILES_EXTENSION_ID } from '../types';
import {
  buildStandardHeaders,
  sendStatelessRequest,
  withRequestMeta
} from '../connection/stateless';
import { createServerStateless } from '../mock-server';
import {
  resetWireValidation,
  specDispatchMaps,
  takeWireViolations,
  validateWireMessage,
  wireSchemaChecks,
  wireSchemaErrors,
  withWireRecorder
} from './wire-schema';

// The stateless-lifecycle schema under test is the 2026-07-28 release.
const STATELESS = '2026-07-28' as const;

const META = {
  'io.modelcontextprotocol/protocolVersion': STATELESS,
  'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': { sampling: {} }
};

const stagedUploadResult = {
  resultType: 'upload_required',
  uploads: [{ fileId: 'file-1', path: '/upload', credentials: 'omit' }],
  requestState: 'opaque-state'
};

/** The exact hallucinated shape PR #376 fixed: an array instead of a
 * ClientCapabilities object in error.data.requiredCapabilities. */
const PR_376_INVALID_ERROR = {
  jsonrpc: '2.0',
  id: 1,
  error: {
    code: -32021,
    message: 'Server requires the sampling capability',
    data: { requiredCapabilities: ['sampling'] }
  }
};

function listen(
  handler: (body: string) => { status: number; body: unknown }
): Promise<{ url: string; server: Server }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const { status, body } = handler(raw);
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    server.listen(0, () => {
      const addr = server.address() as { port: number };
      resolve({ url: `http://localhost:${addr.port}/mcp`, server });
    });
  });
}

describe('wireSchemaErrors', () => {
  it('rejects the PR #376 hallucinated requiredCapabilities array under the 2026-07-28 schema', () => {
    const errors = wireSchemaErrors(STATELESS, PR_376_INVALID_ERROR);
    expect(errors).toEqual([
      expect.stringContaining(
        'MissingRequiredClientCapabilityError/error/data/requiredCapabilities: must be object'
      )
    ]);
  });

  it('accepts the spec-valid ClientCapabilities object shape', () => {
    expect(
      wireSchemaErrors(STATELESS, {
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: -32021,
          message: 'Server requires the sampling capability',
          data: { requiredCapabilities: { sampling: {} } }
        }
      })
    ).toEqual([]);
  });

  it('rejects messages that are not JSON-RPC at all', () => {
    expect(wireSchemaErrors('2025-06-18', { hello: 'world' })).toEqual([
      expect.stringContaining('JSONRPCMessage')
    ]);
  });

  it('validates typed requests by method const', () => {
    expect(
      wireSchemaErrors(STATELESS, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { _meta: META }
      })
    ).toEqual([
      expect.stringContaining(
        "CallToolRequest/params: must have required property 'name'"
      )
    ]);
  });

  it('rejects mixed JSON-RPC envelopes before classifying them', () => {
    const call = {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: withRequestMeta({ name: 'save_to_folder' })
    };
    const error = { code: -32602, message: 'Invalid arguments' };
    for (const message of [
      { ...call, result: stagedUploadResult },
      { ...call, error },
      { jsonrpc: '2.0', id: 2, result: stagedUploadResult, error }
    ]) {
      expect(wireSchemaErrors(STATELESS, message)).toEqual([
        'JSONRPCMessage: invalid JSON-RPC response envelope'
      ]);
    }
  });

  it('validates results against the typed result definition for the request method', () => {
    // 2026-07-28 results must carry resultType / ttlMs / cacheScope.
    const errors = wireSchemaErrors(
      STATELESS,
      { jsonrpc: '2.0', id: 3, result: { tools: [] } },
      'tools/list'
    );
    expect(errors.join('\n')).toContain('ListToolsResult');
    // The same result is valid at 2025-11-25, which has no such requirement.
    expect(
      wireSchemaErrors(
        '2025-11-25',
        { jsonrpc: '2.0', id: 3, result: { tools: [] } },
        'tools/list'
      )
    ).toEqual([]);
  });

  it('accepts extension result types through the generic result envelope', () => {
    expect(
      wireSchemaErrors(
        STATELESS,
        {
          jsonrpc: '2.0',
          id: 3,
          result: {
            resultType: 'task',
            taskId: 'task-1',
            status: 'working'
          }
        },
        'tools/call'
      )
    ).toEqual([]);
  });

  it('validates the upload_required envelope while leaving extension fields to the scenario', () => {
    const upload = {
      jsonrpc: '2.0',
      id: 3,
      result: stagedUploadResult
    };
    expect(wireSchemaErrors(STATELESS, upload, 'tools/call')).toEqual([]);
    expect(
      wireSchemaErrors(
        STATELESS,
        { ...upload, result: { resultType: 'upload_required' } },
        'tools/call'
      )
    ).toEqual([]);
    expect(
      wireSchemaErrors(STATELESS, { ...upload, id: false }, 'tools/call')
    ).not.toEqual([]);
  });

  it('restricts upload_required to tools/call on supported revisions', () => {
    const upload = { jsonrpc: '2.0', id: 3, result: stagedUploadResult };
    expect(wireSchemaErrors(STATELESS, upload, 'tools/list')).toEqual([
      expect.stringContaining('upload_required requires tools/call')
    ]);
    expect(wireSchemaErrors('2025-11-25', upload, 'tools/call')).toEqual([
      expect.stringContaining('MCP 2026-07-28 or later')
    ]);
    // A response with the core tool fields still cannot use an ineligible discriminator.
    expect(
      wireSchemaErrors(
        '2025-11-25',
        { ...upload, result: { ...stagedUploadResult, content: [] } },
        'tools/call'
      )
    ).not.toEqual([]);
  });

  it('names an unrecognised resultType when the result then fails its typed definition', () => {
    const errors = wireSchemaErrors(
      STATELESS,
      { jsonrpc: '2.0', id: 3, result: { resultType: 'complet' } },
      'tools/call'
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('CallToolResult');
    expect(errors[0]).toContain("resultType 'complet' is not a core value");
  });

  it('accepts an unrecognised resultType whose result satisfies the typed definition (open discriminator)', () => {
    expect(
      wireSchemaErrors(
        STATELESS,
        {
          jsonrpc: '2.0',
          id: 3,
          result: { resultType: 'x-acme/streamed', content: [] }
        },
        'tools/call'
      )
    ).toEqual([]);
  });

  it('accepts a JSON-RPC batch under 2025-03-26 and reports per-element errors', () => {
    expect(
      wireSchemaErrors('2025-03-26', [
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' }
      ])
    ).toEqual([]);
    expect(
      wireSchemaErrors('2025-03-26', [
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { nope: true }
      ])
    ).toEqual([expect.stringContaining('[1] JSONRPCMessage')]);
  });
});

describe('wire-schema choke points and checks', () => {
  it.each([
    ['absent', {}, 'FAILURE'],
    [
      'download only',
      { extensions: { [FILES_EXTENSION_ID]: { download: {} } } },
      'FAILURE'
    ],
    [
      'upload',
      { extensions: { [FILES_EXTENSION_ID]: { upload: {} } } },
      'SUCCESS'
    ]
  ] as const)(
    'checks upload_required against the request extension settings (%s)',
    async (_name, capabilities, status) => {
      const { url, server } = await listen((raw) => ({
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: JSON.parse(raw).id,
          result: stagedUploadResult
        }
      }));
      try {
        await sendStatelessRequest(url, 'tools/call', {
          name: 'save_to_folder',
          _meta: { 'io.modelcontextprotocol/clientCapabilities': capabilities }
        });
        const [check] = wireSchemaChecks(STATELESS);
        expect(check).toMatchObject({ id: 'wire-schema-valid', status });
        if (status === 'FAILURE') {
          expect(check.errorMessage).toContain(
            'the tools/call request must declare upload support'
          );
          expect(JSON.stringify(check)).not.toContain(
            stagedUploadResult.requestState
          );
        }
      } finally {
        server.close();
      }
    }
  );

  it('dispatches a valid tools/call with deeply nested arguments', async () => {
    const fixture = await createServerStateless(
      {
        'tools/call': () => ({
          content: [{ type: 'text', text: 'Dispatched' }]
        })
      },
      STATELESS,
      { host: '127.0.0.1' }
    );
    try {
      const value = JSON.parse('['.repeat(4000) + 'null' + ']'.repeat(4000));
      const params = withRequestMeta({ name: 'nested', arguments: { value } });
      const response = await fetch(fixture.url, {
        method: 'POST',
        headers: buildStandardHeaders('tools/call', params),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params
        })
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        result: { content: [{ type: 'text', text: 'Dispatched' }] }
      });
      expect(wireSchemaChecks(STATELESS)).toEqual([
        expect.objectContaining({
          status: 'SUCCESS',
          details: { messagesValidated: 2, violations: [] }
        })
      ]);
    } finally {
      await fixture.close();
    }
  });

  it('redacts File Uploads payloads before recording invalid envelopes', () => {
    const secrets = {
      url: 'https://storage.example/upload?sig=synthetic-signature',
      header: 'synthetic-header-value',
      field: 'synthetic-form-value',
      state: 'synthetic-request-state',
      data: 'c3ludGhldGljIGZpbGU='
    };
    validateWireMessage(
      STATELESS,
      {
        jsonrpc: '2.0',
        id: false,
        result: {
          resultType: 'upload_required',
          uploads: [
            {
              fileId: 'file-1',
              url: secrets.url,
              headers: { 'X-Storage-Token': secrets.header },
              form: { fields: [{ name: 'policy', value: secrets.field }] }
            }
          ],
          requestState: secrets.state
        }
      },
      {
        origin: 'implementation',
        context: 'upload response',
        requestMethod: 'tools/call'
      }
    );
    validateWireMessage(
      STATELESS,
      {
        jsonrpc: '2.0',
        id: false,
        method: 'tools/call',
        params: {
          name: 'save_to_folder',
          _meta: META,
          arguments: {
            file: {
              id: 'file-1',
              mimeType: 'text/plain',
              size: 14,
              data: secrets.data
            }
          }
        }
      },
      { origin: 'implementation', context: 'undeclared inline request' }
    );
    validateWireMessage(
      STATELESS,
      {
        jsonrpc: '2.0',
        id: false,
        result: {
          resultType: 'complete',
          content: [{ type: 'text', text: secrets.url }],
          _meta: { [FILES_EXTENSION_ID]: { downloads: [{ url: secrets.url }] } }
        }
      },
      {
        origin: 'implementation',
        context: 'download response',
        requestMethod: 'tools/call'
      }
    );

    const { violations } = takeWireViolations();
    expect(violations).toHaveLength(3);
    for (const violation of violations) {
      expect(violation.message).toBe('[File Uploads payload redacted]');
      expect(violation.errors.join(' ')).toContain('RequestId');
    }
    const details = JSON.stringify(violations);
    for (const secret of Object.values(secrets))
      expect(details).not.toContain(secret);
  });

  it('redacts a malformed reply when the request identifies File Uploads', async () => {
    const state = 'synthetic-state-echoed-as-result-type';
    const { url, server } = await listen(() => ({
      status: 200,
      body: { jsonrpc: '2.0', id: 1, result: { resultType: state } }
    }));
    try {
      const response = await sendStatelessRequest(url, 'tools/call', {
        name: 'save_to_folder',
        requestState: state,
        _meta: {
          ...META,
          'io.modelcontextprotocol/clientCapabilities': {
            extensions: { [FILES_EXTENSION_ID]: { upload: {} } }
          }
        }
      });
      expect(response.body?.result?.resultType).toBe(state);
      const [check] = wireSchemaChecks(STATELESS);
      expect(check.status).toBe('FAILURE');
      expect(check.errorMessage).toContain('CallToolResult');
      expect(JSON.stringify(check)).not.toContain(state);
    } finally {
      server.close();
    }
  });

  it('records a failing wire-schema-valid check when the implementation sends the PR #376 shape', async () => {
    const { url, server } = await listen(() => ({
      status: 400,
      body: PR_376_INVALID_ERROR
    }));
    try {
      resetWireValidation();
      await sendStatelessRequest(url, 'tools/list');
      const checks = wireSchemaChecks(STATELESS);
      const wire = checks.find((c) => c.id === 'wire-schema-valid');
      expect(wire?.status).toBe('FAILURE');
      expect(wire?.errorMessage).toContain('requiredCapabilities');
      // The invalid message came from the (mock) implementation, not the
      // harness — no harness-error check.
      expect(
        checks.find((c) => c.id === 'wire-schema-harness-error')
      ).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it('records a hard harness error when the harness itself sends an invalid message', async () => {
    const { url, server } = await listen(() => ({
      status: 200,
      body: {
        jsonrpc: '2.0',
        id: 1,
        result: { resultType: 'complete', content: [] }
      }
    }));
    try {
      resetWireValidation();
      // tools/call without params.name violates CallToolRequest.
      await sendStatelessRequest(url, 'tools/call', { arguments: {} });
      const checks = wireSchemaChecks(STATELESS);
      const harness = checks.find((c) => c.id === 'wire-schema-harness-error');
      expect(harness?.status).toBe('FAILURE');
      expect(harness?.errorMessage).toContain('HARNESS ERROR');
      expect(harness?.errorMessage).toContain("required property 'name'");
    } finally {
      server.close();
    }
  });

  it('skips only the request direction for a call that opts out via skipValidation', async () => {
    const { url, server } = await listen(() => ({
      status: 400,
      body: PR_376_INVALID_ERROR
    }));
    try {
      resetWireValidation();
      // The deliberately-malformed request is not validated, but the
      // implementation's response still is — and here it is invalid.
      await sendStatelessRequest(
        url,
        'tools/call',
        { arguments: {} },
        { skipValidation: true }
      );
      const { violations, observed } = takeWireViolations();
      expect(observed).toBe(1);
      expect(violations).toHaveLength(1);
      expect(violations[0].origin).toBe('implementation');
      expect(violations[0].errors.join('\n')).toContain('requiredCapabilities');
    } finally {
      server.close();
    }
  });

  it('tolerates a JSON-RPC 2.0 `id: null` error response only on skip-validated requests', async () => {
    // JSON-RPC 2.0 requires id: null on error responses to requests that
    // could not be processed; the MCP schema's RequestId forbids null.
    const { url, server } = await listen(() => ({
      status: 400,
      body: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      }
    }));
    try {
      resetWireValidation();
      await sendStatelessRequest(
        url,
        'tools/call',
        { arguments: {} },
        { skipValidation: true }
      );
      const skipped = takeWireViolations();
      expect(skipped.observed).toBe(1);
      expect(skipped.violations).toEqual([]);

      // The carve-out is narrow: the same response on a normal (validated)
      // call is still a violation.
      await sendStatelessRequest(url, 'tools/list');
      const normal = takeWireViolations();
      expect(
        normal.violations.filter((v) => v.origin === 'implementation')
      ).toHaveLength(1);
    } finally {
      server.close();
    }
  });

  it('emits a passing wire-schema-valid check for clean traffic', async () => {
    const { url, server } = await listen(() => ({
      status: 200,
      body: {
        jsonrpc: '2.0',
        id: 1,
        result: {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
          tools: []
        }
      }
    }));
    try {
      resetWireValidation();
      await sendStatelessRequest(url, 'tools/list');
      const checks = wireSchemaChecks(STATELESS);
      expect(checks).toHaveLength(1);
      expect(checks[0].id).toBe('wire-schema-valid');
      expect(checks[0].status).toBe('SUCCESS');
      expect(checks[0].details?.messagesValidated).toBe(2);
    } finally {
      server.close();
    }
  });

  it('emits no checks when no wire traffic was observed', () => {
    resetWireValidation();
    expect(wireSchemaChecks(STATELESS)).toEqual([]);
  });
});

describe('specDispatchMaps', () => {
  // Pin the dispatch maps extracted from each vendored schema: if a schema sync
  // restructures the `method`/`error.code` consts the extraction walks, validation
  // silently degrades to envelope-only. These pins make that loud instead.

  const METHOD_DEFS_2025_03_26: Record<string, string> = {
    'tools/call': 'CallToolRequest',
    'notifications/cancelled': 'CancelledNotification',
    'completion/complete': 'CompleteRequest',
    'sampling/createMessage': 'CreateMessageRequest',
    'prompts/get': 'GetPromptRequest',
    initialize: 'InitializeRequest',
    'notifications/initialized': 'InitializedNotification',
    'prompts/list': 'ListPromptsRequest',
    'resources/templates/list': 'ListResourceTemplatesRequest',
    'resources/list': 'ListResourcesRequest',
    'roots/list': 'ListRootsRequest',
    'tools/list': 'ListToolsRequest',
    'notifications/message': 'LoggingMessageNotification',
    ping: 'PingRequest',
    'notifications/progress': 'ProgressNotification',
    'notifications/prompts/list_changed': 'PromptListChangedNotification',
    'resources/read': 'ReadResourceRequest',
    'notifications/resources/list_changed': 'ResourceListChangedNotification',
    'notifications/resources/updated': 'ResourceUpdatedNotification',
    'notifications/roots/list_changed': 'RootsListChangedNotification',
    'logging/setLevel': 'SetLevelRequest',
    'resources/subscribe': 'SubscribeRequest',
    'notifications/tools/list_changed': 'ToolListChangedNotification',
    'resources/unsubscribe': 'UnsubscribeRequest'
  };

  // 2025-06-18 adds elicitation on top of 2025-03-26.
  const METHOD_DEFS_2025_06_18: Record<string, string> = {
    ...METHOD_DEFS_2025_03_26,
    'elicitation/create': 'ElicitRequest'
  };

  // 2025-11-25 adds tasks (SEP-1686) and the elicitation-complete
  // notification on top of 2025-06-18.
  const METHOD_DEFS_2025_11_25: Record<string, string> = {
    ...METHOD_DEFS_2025_06_18,
    'tasks/cancel': 'CancelTaskRequest',
    'notifications/elicitation/complete': 'ElicitationCompleteNotification',
    'tasks/result': 'GetTaskPayloadRequest',
    'tasks/get': 'GetTaskRequest',
    'tasks/list': 'ListTasksRequest',
    'notifications/tasks/status': 'TaskStatusNotification'
  };

  // 2026-07-28 (SEP-2575) drops the initialize/session lifecycle, ping,
  // logging/setLevel, roots-changed, tasks, and resource subscriptions, and
  // adds server/discover plus subscriptions/listen.
  const METHOD_DEFS_2026: Record<string, string> = (() => {
    const defs: Record<string, string> = {
      ...METHOD_DEFS_2025_11_25,
      'server/discover': 'DiscoverRequest',
      'subscriptions/listen': 'SubscriptionsListenRequest',
      'notifications/subscriptions/acknowledged':
        'SubscriptionsAcknowledgedNotification'
    };
    for (const removed of [
      'initialize',
      'notifications/initialized',
      'ping',
      'logging/setLevel',
      'notifications/roots/list_changed',
      'resources/subscribe',
      'resources/unsubscribe',
      'tasks/cancel',
      'notifications/elicitation/complete',
      'tasks/result',
      'tasks/get',
      'tasks/list',
      'notifications/tasks/status'
    ]) {
      delete defs[removed];
    }
    return defs;
  })();

  it.each([
    ['2025-03-26', METHOD_DEFS_2025_03_26, {}],
    ['2025-06-18', METHOD_DEFS_2025_06_18, {}],
    [
      '2025-11-25',
      METHOD_DEFS_2025_11_25,
      { '-32042': 'URLElicitationRequiredError' }
    ],
    [
      STATELESS,
      METHOD_DEFS_2026,
      {
        '-32020': 'HeaderMismatchError',
        '-32021': 'MissingRequiredClientCapabilityError',
        '-32022': 'UnsupportedProtocolVersionError'
      }
    ]
  ] as const)(
    'extracts the expected methodDefs and errorDefs for %s',
    (version, expectedMethods, expectedErrors) => {
      const { methodDefs, errorDefs, resultDefs } = specDispatchMaps(
        version as never
      );
      expect(Object.fromEntries(methodDefs)).toEqual(expectedMethods);
      expect(
        Object.fromEntries(
          [...errorDefs].map(([code, def]) => [String(code), def])
        )
      ).toEqual(expectedErrors);
      // Every XxxRequest with a schema-defined XxxResult must be paired.
      expect(resultDefs.get('tools/call')).toBe('CallToolResult');
      expect(resultDefs.get('tools/list')).toBe('ListToolsResult');
    }
  );

  it('pairs elicitation/create with ElicitResult from 2025-06-18 on (the #376 class)', () => {
    expect(
      specDispatchMaps('2025-03-26').resultDefs.get('elicitation/create')
    ).toBeUndefined();
    expect(
      specDispatchMaps('2025-06-18').resultDefs.get('elicitation/create')
    ).toBe('ElicitResult');
    expect(
      specDispatchMaps('2025-11-25').resultDefs.get('elicitation/create')
    ).toBe('ElicitResult');
    expect(
      specDispatchMaps(STATELESS).resultDefs.get('elicitation/create')
    ).toBe('ElicitResult');
    expect(specDispatchMaps(STATELESS).resultDefs.get('server/discover')).toBe(
      'DiscoverResult'
    );
  });
});

describe('withWireRecorder', () => {
  it('keeps concurrent scenario recorders isolated (suite runs)', async () => {
    const { url, server } = await listen(() => ({
      status: 400,
      body: PR_376_INVALID_ERROR
    }));
    try {
      const scope = () =>
        withWireRecorder(async () => {
          await sendStatelessRequest(url, 'tools/list');
          return takeWireViolations();
        });
      // With a shared recorder one scope would drain both violations and the
      // other none; scoped recorders see exactly their own.
      const [a, b] = await Promise.all([scope(), scope()]);
      expect(a.violations).toHaveLength(1);
      expect(b.violations).toHaveLength(1);
      expect(takeWireViolations().observed).toBe(0);
    } finally {
      server.close();
    }
  });

  it('propagates the scoped recorder into handlers of servers created in-scope', async () => {
    // Mirrors the mock-server flow: the server is created inside the scenario
    // scope, but requests arrive from outside it (the client subprocess).
    let resolveUrl!: (url: string) => void;
    const urlReady = new Promise<string>((r) => (resolveUrl = r));
    let resolveRequestDone!: () => void;
    const requestDone = new Promise<void>((r) => (resolveRequestDone = r));

    const scopeResult = withWireRecorder(async () => {
      const server = createServer((_req, res) => {
        validateWireMessage(STATELESS, PR_376_INVALID_ERROR, {
          origin: 'implementation',
          context: 'inbound message to in-scope server'
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
      await new Promise<void>((r) => {
        server.listen(0, () => {
          const addr = server.address() as { port: number };
          resolveUrl(`http://localhost:${addr.port}/`);
          r();
        });
      });
      await requestDone;
      const drained = takeWireViolations();
      server.close();
      return drained;
    });

    await fetch(await urlReady, { method: 'POST', body: '{}' });
    resolveRequestDone();

    const drained = await scopeResult;
    expect(drained.observed).toBe(1);
    expect(drained.violations).toHaveLength(1);
    expect(takeWireViolations().observed).toBe(0);
  });
});

describe('NumberSchema bounds (generator bug fixed upstream, modelcontextprotocol#2710/#3139)', () => {
  const elicitWithScore = (score: Record<string, unknown>) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'elicitation/create',
    params: {
      message: 'score please',
      requestedSchema: { type: 'object', properties: { score } }
    }
  });

  it.each(['2025-06-18', '2025-11-25'] as const)(
    'accepts fractional NumberSchema bounds at %s from the vendored schema itself',
    (version) => {
      expect(
        wireSchemaErrors(
          version,
          elicitWithScore({ type: 'number', minimum: 0.5, maximum: 99.5 })
        )
      ).toEqual([]);
    }
  );

  it('accepts a fractional NumberSchema default at 2025-11-25', () => {
    expect(
      wireSchemaErrors(
        '2025-11-25',
        elicitWithScore({
          type: 'number',
          minimum: 0.5,
          maximum: 99.5,
          default: 95.5
        })
      )
    ).toEqual([]);
  });
});
