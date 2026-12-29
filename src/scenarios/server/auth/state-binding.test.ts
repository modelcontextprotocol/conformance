import { spawn, type ChildProcess } from 'child_process';
import { createServer } from 'net';
import path from 'path';
import { testContext } from '../../../connection/testing';
import type { CheckStatus, SpecVersion } from '../../../types';
import { takeWireViolations } from '../../../validation/wire-schema';
import { ServerAuthStateBindingScenario } from './state-binding';

// Flaws are in authorization only, so every message on the wire stays valid.
// This also pins that OAuth's 401 bodies are not judged as JSON-RPC.
afterEach(() => {
  expect(takeWireViolations().violations).toEqual([]);
});

const fixture = path.join(
  process.cwd(),
  'examples/servers/typescript/auth-state-binding-server.ts'
);

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

async function run(flaw: string, version: SpecVersion) {
  const port = await freePort();
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', fixture],
    {
      env: {
        ...process.env,
        PORT: String(port),
        STATE_BINDING_FLAW: flaw
      },
      stdio: ['ignore', 'pipe', 'inherit']
    }
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', (d) => /listening/.test(String(d)) && resolve());
      child.on('exit', (code) => reject(new Error(`fixture exited: ${code}`)));
    });
    return await new ServerAuthStateBindingScenario().run(
      testContext(`http://127.0.0.1:${port}/mcp`, version)
    );
  } finally {
    child.kill();
  }
}

const S: CheckStatus = 'SUCCESS';
const F: CheckStatus = 'FAILURE';
const W: CheckStatus = 'WARNING';
const SKIP: CheckStatus = 'SKIPPED';

const SENT = "user B sent a request on user A's session";
const LISTENED = "user B opened the event stream of user A's session";
const ENDED = "user B ended user A's session";
const SILENT =
  "user B was not turned away from the event stream of user A's session";
const REDEEMED = "user B completed a call with user A's requestState";
const NO_AUTH = 'Not testable: the server does not require a token';
const NO_USER_A = "Not testable: the server must accept user A's token";

// Every check for every fixture, so a false positive fails like a miss does.
// Reasons are matched per check, so a check cannot fail for the wrong cause.
type Row = [CheckStatus[], string[][]?];
const SESSION_IDS = [
  'server-auth-every-request',
  'server-session-is-not-auth',
  'server-session-invalid-token-rejected',
  'server-session-bound-to-user'
];
const SESSIONS: Record<string, Row> = {
  none: [[S, S, S, S]],
  'bound-to-token': [[S, S, S, S]],
  'no-sessions': [[S, SKIP, SKIP, SKIP]],
  'no-sessions,list-skips-auth': [
    [F, SKIP, SKIP, SKIP],
    [['tools/list without a token got 200']]
  ],
  unbound: [
    [S, S, S, W],
    [[], [], [], [SENT, LISTENED, ENDED]]
  ],
  'bound-to-client': [
    [S, S, S, W],
    [[], [], [], [SENT, LISTENED, ENDED]]
  ],
  'post-unbound': [
    [S, S, S, W],
    [[], [], [], [SENT]]
  ],
  'get-unbound': [
    [S, S, S, W],
    [[], [], [], [LISTENED]]
  ],
  'get-unbound,silent-stream': [
    [S, S, S, W],
    [[], [], [], [SILENT]]
  ],
  'delete-unbound': [
    [S, S, S, W],
    [[], [], [], [ENDED]]
  ],
  'stream-skips-auth': [
    [S, F, S, S],
    [[], ['GET with a session ID and no token got 200']]
  ],
  'stream-skips-auth,silent-stream': [
    [S, F, S, S],
    [[], ['GET with a session ID and no token got no answer']]
  ],
  'list-skips-auth': [
    [S, F, F, S],
    [
      [],
      ['POST with a session ID and no token got 200'],
      ['POST with a session ID and an invalid token got 200']
    ]
  ],
  'initialize-skips-auth': [
    [F, S, S, S],
    [['initialize without a token got 200']]
  ],
  'session-is-auth': [
    [S, F, F, W],
    [
      [],
      ['POST with', 'GET with', 'DELETE with', 'the session was lost'],
      ['POST with', 'GET with', 'DELETE with', 'the session was lost'],
      [SENT, LISTENED, ENDED]
    ]
  ],
  forbids: [
    [F, F, F, S],
    [
      ['initialize without a token got 403'],
      ['POST with', 'GET with', 'DELETE with'],
      ['POST with', 'GET with', 'DELETE with']
    ]
  ],
  open: [
    [F, F, F, W],
    [['initialize without a token got 200'], [NO_AUTH], [NO_AUTH], [NO_AUTH]]
  ],
  'reject-all': [
    [F, F, F, W],
    [[NO_USER_A], [NO_USER_A], [NO_USER_A], [NO_USER_A]]
  ]
};

const STATELESS_IDS = [
  'server-auth-every-request',
  'sep-2322-request-state-bound-to-user'
];
const STATELESS: Record<string, Row> = {
  none: [[S, S]],
  'bound-to-token': [[S, S]],
  unbound: [
    [S, W],
    [[], [REDEEMED]]
  ],
  'bound-to-client': [
    [S, W],
    [[], [REDEEMED]]
  ],
  'rejects-all-state': [
    [S, W],
    [[], ['Not testable: user A could not redeem']]
  ],
  'list-skips-auth': [[F, S], [['tools/list without a token got 200']]],
  forbids: [
    [F, S],
    [['tools/list without a token got 403', 'tools/call without a token']]
  ],
  open: [
    [F, W],
    [['tools/list without a token', 'tools/call without a token'], [NO_AUTH]]
  ],
  'reject-all': [
    [F, W],
    [[NO_USER_A], [NO_USER_A]]
  ]
};

async function expectRow(
  flaw: string,
  version: SpecVersion,
  ids: string[],
  [statuses, reasons = []]: Row
) {
  const checks = await run(flaw, version);
  expect(checks.map((c) => [c.id, c.status])).toEqual(
    ids.map((id, i) => [id, statuses[i]])
  );
  checks.forEach((check, i) => {
    const got = check.errorMessage?.split('; ') ?? [];
    const want = reasons[i] ?? [];
    expect(got, check.id).toHaveLength(want.length);
    want.forEach((reason, n) => expect(got[n]).toContain(reason));
  });
}

describe('auth/state-binding', () => {
  it.each(Object.entries(SESSIONS))('2025-11-25 sessions: %s', (flaw, row) =>
    expectRow(flaw, '2025-11-25', SESSION_IDS, row)
  );

  it.each(Object.entries(STATELESS))(
    '2026-07-28 requestState: %s',
    (flaw, row) => expectRow(flaw, '2026-07-28', STATELESS_IDS, row)
  );

  it('notes, without grading it, when a refreshed token loses the state', async () => {
    for (const [flaw, survives] of [
      ['none', true],
      ['bound-to-token', false]
    ] as const) {
      const session = (await run(flaw, '2025-11-25')).pop();
      expect(session?.details).toMatchObject({
        sessionSurvivesTokenRefresh: survives
      });
      const state = (await run(flaw, '2026-07-28')).pop();
      expect(state?.details).toMatchObject({
        requestStateSurvivesTokenRefresh: survives
      });
    }
  });

  it('reports an unreachable server as untestable', async () => {
    const url = `http://127.0.0.1:${await freePort()}/mcp`;
    for (const version of ['2025-11-25', '2026-07-28'] as const) {
      const checks = await new ServerAuthStateBindingScenario().run(
        testContext(url, version)
      );
      for (const check of checks) {
        expect(check.details).toMatchObject({ untestable: true });
      }
    }
  });
});
