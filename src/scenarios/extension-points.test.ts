import { once } from 'events';
import { readFileSync } from 'fs';
import type { AddressInfo } from 'net';
import express, { type RequestHandler } from 'express';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import { getHandler } from '../../examples/clients/typescript/everything-client';
import { runClient } from '../../examples/clients/typescript/extension-points';
import { handleExtensionPointsMessage } from '../../examples/servers/typescript/extension-points';
import { ExtensionFixture } from '../../examples/servers/typescript/extension-points-fixture';
import { testContext } from '../connection/testing';
import { validateStatelessRequest } from '../mock-server';
import { testScenarioContext } from '../mock-server/testing';
import {
  DRAFT_PROTOCOL_VERSION,
  DRAFT_SPEC_VERSION,
  type ConformanceCheck
} from '../types';
import { ClientExtensionPointsScenario } from './client/extension-points';
import { ServerExtensionPointsScenario } from './server/extension-points';

const WAIT_MS = 500;

const DECLARED: string[] = parse(
  readFileSync(new URL('../seps/sep-3371.yaml', import.meta.url), 'utf8')
).requirements.flatMap((row: { check?: string }) => row.check ?? []);

/** The slugs that did not pass. Every run has to emit every declared check. */
function failures(checks: ConformanceCheck[]): string[] {
  expect(checks.map(({ id }) => id)).toEqual(DECLARED);
  return checks
    .filter(({ status }) => status !== 'SUCCESS')
    .map(({ id }) => id.replace('sep-3371-', ''));
}

async function checkServer(handler: RequestHandler): Promise<string[]> {
  const server = express().post('/mcp', express.json(), handler).listen(0);
  await once(server, 'listening');
  const url = `http://localhost:${(server.address() as AddressInfo).port}/mcp`;
  try {
    return failures(
      await new ServerExtensionPointsScenario(WAIT_MS).run(
        testContext(url, DRAFT_SPEC_VERSION)
      )
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function checkClient(
  client: (serverUrl: string) => Promise<void>
): Promise<string[]> {
  const scenario = new ClientExtensionPointsScenario(WAIT_MS);
  const { serverUrl } = await scenario.start(
    testScenarioContext(DRAFT_SPEC_VERSION)
  );
  try {
    await client(serverUrl);
    return failures(scenario.getChecks());
  } finally {
    await scenario.stop();
  }
}

const check = {
  client: (fixture: ExtensionFixture) =>
    checkClient((url) => runClient(url, fixture)),
  server: (fixture: ExtensionFixture) =>
    checkServer((req, res) => {
      const discover = validateStatelessRequest(
        req,
        { extensions: fixture.extensions },
        [DRAFT_PROTOCOL_VERSION]
      );
      return discover.kind === 'handled'
        ? res.json(discover.body)
        : handleExtensionPointsMessage(fixture, req.body, res);
    })
};

const { edit, notification, request, runLayer } = ExtensionFixture.prototype;

/** A defect an SDK could have, and exactly the checks it fails in either role. */
const DEFECTS: [
  name: string,
  failing: string[],
  overrides: Partial<ExtensionFixture> & ThisType<ExtensionFixture>
][] = [
  [
    'keeps only the last extension',
    ['multiple-extensions', 'declare-capability'],
    { extensions: { 'com.example/inner': { level: 2 } } }
  ],
  [
    'drops extension settings',
    ['declare-capability'],
    { extensions: { 'com.example/outer': {}, 'com.example/inner': {} } }
  ],
  [
    "hides the peer's capabilities",
    ['read-peer-capabilities', 'middleware-context'],
    { peerSettings: () => ({}) }
  ],
  [
    'gives middleware no context',
    ['middleware-context'],
    {
      request(call, handler) {
        return request.call(this, { ...call, peer: undefined }, handler);
      }
    }
  ],
  [
    'strips unknown fields from custom results',
    ['custom-requests', 'middleware-early-return', 'middleware-modify-payload'],
    {
      async request(call, handler) {
        return {
          ...(await request.call(this, call, handler)),
          text: undefined
        };
      }
    }
  ],
  [
    'has no custom notifications',
    [
      'custom-notifications',
      'middleware-notifications',
      'middleware-suppress-notification',
      'middleware-streams',
      'middleware-cancellation'
    ],
    { notification: () => undefined }
  ],
  [
    'skips application middleware on core requests',
    ['middleware-requests', 'middleware-intermediate-results'],
    {
      runLayer(layer, call, next) {
        return layer === 'app' && call.method === 'tools/call'
          ? next(call)
          : runLayer.call(this, layer, call, next);
      }
    }
  ],
  [
    'skips middleware on notifications',
    [
      'middleware-notifications',
      'middleware-suppress-notification',
      'middleware-streams'
    ],
    { notification: (_method, params) => params }
  ],
  [
    'skips middleware on core notifications',
    ['middleware-notifications'],
    {
      notification(method, params) {
        return method === 'notifications/progress'
          ? params
          : notification.call(this, method, params);
      }
    }
  ],
  [
    'goes downstream after an early return',
    ['middleware-early-return'],
    {
      async runLayer(layer, call, next) {
        if (layer === 'outer-2' && call.params.text === 'early')
          await next(call);
        return runLayer.call(this, layer, call, next);
      }
    }
  ],
  [
    'skips outer layers on an early result',
    ['middleware-early-return'],
    {
      edit(layer, payload) {
        return payload.text === 'returned early'
          ? payload
          : edit.call(this, layer, payload);
      }
    }
  ],
  [
    'ignores payload changes',
    ['middleware-modify-payload'],
    {
      edit(layer, payload) {
        return { ...edit.call(this, layer, payload), text: payload.text };
      }
    }
  ],
  [
    'skips middleware on a follow-up request',
    ['middleware-intermediate-results'],
    {
      request(call, handler) {
        return call.params.requestState
          ? handler(call)
          : request.call(this, call, handler);
      }
    }
  ],
  [
    'routes an input_required result round the middleware',
    ['middleware-intermediate-results'],
    {
      async request(call, handler) {
        let intermediate;
        const result = await request.call(this, call, async (inner) => {
          const outcome = await handler(inner);
          if (outcome.resultType !== 'input_required') return outcome;
          intermediate = outcome;
          return {};
        });
        return intermediate ?? result;
      }
    }
  ],
  [
    'ignores changes to nested _meta',
    ['middleware-edit-meta'],
    {
      edit(layer, payload) {
        return { ...edit.call(this, layer, payload), content: payload.content };
      }
    }
  ],
  [
    'merges _meta, so nothing can be removed',
    ['middleware-edit-meta'],
    {
      edit(layer, payload) {
        const edited = edit.call(this, layer, payload);
        return { ...edited, _meta: { ...payload._meta, ...edited._meta } };
      }
    }
  ],
  [
    'drops unknown _meta',
    ['preserve-unknown-meta'],
    {
      edit(layer, payload) {
        const edited = edit.call(this, layer, payload);
        delete edited._meta?.['com.example/keep'];
        return edited;
      }
    }
  ],
  [
    'delivers a suppressed notification',
    ['middleware-suppress-notification'],
    {
      notification(method, params) {
        return notification.call(this, method, params) ?? params;
      }
    }
  ],
  [
    'withholds events while a request is open',
    ['middleware-streams', 'middleware-cancellation'],
    {
      notification(method, params) {
        return params.text === 'held'
          ? undefined
          : notification.call(this, method, params);
      }
    }
  ],
  [
    'loses cancellation',
    ['middleware-cancellation'],
    {
      request(call, handler) {
        return request.call(
          this,
          { ...call, signal: new AbortController().signal },
          handler
        );
      }
    }
  ],
  [
    'wraps errors',
    ['middleware-error-propagation'],
    {
      request(call, handler) {
        return request.call(this, call, handler).catch(() => {
          throw new Error('middleware failed');
        });
      }
    }
  ],
  [
    'routes errors round the middleware',
    ['middleware-error-propagation'],
    {
      async request(call, handler) {
        let error;
        const result = await request.call(this, call, (inner) =>
          handler(inner).catch((e) => {
            error = e;
            return {};
          })
        );
        if (error) throw error;
        return result;
      }
    }
  ],
  [
    'abandons middleware on an error',
    ['middleware-error-propagation', 'middleware-cleanup'],
    {
      request(call, handler) {
        return new Promise((resolve, reject) =>
          request
            .call(
              this,
              call,
              (inner) =>
                new Promise((done) => handler(inner).then(done, reject))
            )
            .then(resolve)
        );
      }
    }
  ],
  [
    "reverses an extension's own layers",
    ['middleware-order'],
    {
      runLayer(layer, call, next) {
        const swapped = { 'outer-1': 'outer-2', 'outer-2': 'outer-1' }[layer];
        return runLayer.call(
          this,
          (call.method === 'tools/call' && swapped) || layer,
          call,
          next
        );
      }
    }
  ],
  [
    'shuffles layers on notifications',
    ['middleware-order'],
    {
      notification(method, params) {
        const layers = ['app', 'outer-2', 'outer-1', 'inner'];
        return notification.call(
          Object.assign(Object.create(this), { layers }),
          method,
          params
        );
      }
    }
  ]
];

describe.each(['server', 'client'] as const)('SEP-3371 %s scenario', (role) => {
  test.each([
    ['app', 'outer-1', 'outer-2', 'inner'],
    ['outer-1', 'outer-2', 'app', 'inner'],
    ['outer-1', 'outer-2', 'inner', 'app']
  ])('passes with the order %s, %s, %s, %s', async (...layers) => {
    expect(
      await check[role](Object.assign(new ExtensionFixture(), { layers }))
    ).toEqual([]);
  });

  test.each(DEFECTS)(
    'catches an SDK that %s',
    async (_name, failing, overrides) => {
      expect(
        await check[role](Object.assign(new ExtensionFixture(), overrides))
      ).toEqual(failing);
    }
  );
});

describe('SEP-3371', () => {
  test('every check is failed by some defect', () => {
    expect(new Set(DEFECTS.flatMap(([, failing]) => failing)).size).toBe(
      DECLARED.length
    );
  });

  test('the everything-client passes', async () => {
    expect(
      await checkClient(getHandler('sep-3371-client-extension-points')!)
    ).toEqual([]);
  });

  test('a client that does nothing passes nothing', async () => {
    expect(await checkClient(async () => {})).toHaveLength(DECLARED.length);
  });

  test('a server without the fixture passes nothing', async () => {
    const failed = await checkServer((req, res) =>
      res.status(404).json({
        jsonrpc: '2.0',
        id: req.body.id,
        error: { code: -32601, message: 'Method not found' }
      })
    );
    expect(failed).toHaveLength(DECLARED.length);
  });
});
