/**
 * SEP-3371 (SDK extension points): the fixture contract and the checks shared
 * by the server and client scenarios.
 *
 * The SEP constrains SDK APIs, not the wire format. Each SDK therefore builds
 * two synthetic extensions on its own public API, and the harness judges what
 * they do to the messages it exchanges with them.
 */
import { isDeepStrictEqual } from 'util';
import type { ConformanceCheck } from '../types';
import { untestableCheck } from './untestable';

const SEP_URL =
  'https://modelcontextprotocol.io/seps/3371-sdk-extension-points';

export const OUTER = 'com.example/outer';
export const INNER = 'com.example/inner';
export const ECHO = 'com.example/echo';
export const EVENT = 'com.example/event';
export const REPORT = 'com.example/report';
export const TOOL = 'test_extension_points';
export const ECHO_ERROR = {
  code: 3371,
  message: 'failed',
  data: { text: 'fail' }
};

const EXTENSION_LAYERS = ['outer-1', 'outer-2', 'inner'];
const LAYERS = [...EXTENSION_LAYERS, 'app'];
const KEEP = { nested: ['value'] };

export function seedMeta(): Payload {
  return {
    'com.example/trace': [],
    'com.example/keep': KEEP,
    'com.example/remove': true
  };
}

export const SHARED_CONTRACT = `Not required for 2026-07-28: the SEP takes effect with the first specification release after it is Final.

Build everything below on the SDK's public extension and middleware APIs. Leave out what the SDK cannot express, rather than wrapping the transport or doing it in a handler.

**Extensions.** Register \`com.example/outer\` with settings \`{"level": 1}\` and \`com.example/inner\` with settings \`{"level": 2}\`.

**Seeded** params, results and content blocks start with a fresh copy of this \`_meta\`: \`${JSON.stringify(seedMeta())}\`

**State.** Keep two process-wide lists, \`log\` and \`events\`. \`com.example/inner\` handles the notification \`com.example/event\` by appending its params, including \`_meta\`, to \`events\`.

**Middleware.** \`com.example/outer\` adds the layers \`outer-1\` and \`outer-2\`, \`com.example/inner\` adds \`inner\`, and the application adds \`app\`. Order them \`outer-1\`, \`outer-2\`, \`inner\` from the outside in; \`app\` can sit anywhere. Layers act on requests, results and notifications, sent or received, whose \`_meta\` has \`com.example/trace\`, and pass everything else through. Where middleware is added per method, cover \`com.example/echo\`, \`tools/call\`, \`com.example/event\` and \`notifications/progress\`. If a notification passes through two chains, act on it in only one.

Every layer:
- appends its name to \`com.example/trace\`
- appends \`<layer>:<text>\` to \`log\` when it is done with a \`com.example/echo\` request, from the language's cleanup mechanism (\`finally\`, \`defer\`, \`Drop\`)
- appends \`<layer>:error\` to \`log\` when downstream fails with the error code ${ECHO_ERROR.code}, whether raised or seen as an error response, and passes the error on

\`outer-2\` also:
- sets \`com.example/added\` to \`true\` and removes \`com.example/remove\`, in that \`_meta\` and in the \`_meta\` of each content block
- sets \`com.example/peer\` in a request's \`_meta\` to the peer's settings for \`com.example/outer\`
- appends \`!\` to a top-level \`text\` that starts with \`rewrite\`
- drops a notification whose \`text\` is \`suppress\`
- answers a request whose \`text\` is \`early\` with the seeded result \`{"text": "returned early"}\` (plus \`resultType\`, if the SDK does not add it), without calling downstream`;

/** Params, a result or a content block. Comes from the implementation, so any shape. */
export type Payload = Record<string, unknown>;

/** One request, with each half as it came out of the middleware. */
export interface Exchange {
  request?: Payload;
  result?: Payload;
  error?: Payload;
}

/** What a scenario saw, in terms that hold for either role. */
export interface Observed {
  /** The implementation's `capabilities.extensions`. */
  extensions?: Payload;
  /** The settings the harness declared, and what extension code read back. */
  peerSettings: { declared: Payload; read: unknown };
  /** `com.example/echo` exchanges, by the `text` they started with. */
  echo: Record<'hello' | 'rewrite' | 'early' | 'fail' | 'stream', Exchange>;
  tool: Exchange;
  /** What went wrong in the `input_required` exchange, which differs by role. */
  intermediateProblems: Problem[];
  /** `com.example/event` params that reached the server. */
  clientEvents: Payload[];
  /** `com.example/event` params that reached the client during `stream`. */
  serverEvents: Payload[];
  /** The layers that saw `notifications/progress`. */
  progressLayers: unknown[];
  /** Its params, where the harness is the one that receives them. */
  progress?: Payload;
  /** Whether the `held` event arrived while its request was still open. */
  deliveredWhileOpen: boolean;
  /** Whether cancelling `hold` got through the middleware. */
  cancelled: boolean;
  log: unknown[];
}

/** A description of what is wrong, or `false` when nothing is. */
export type Problem = string | false;

export function asPayload(value: unknown): Payload | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Payload)
    : undefined;
}

export function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asPayloads(value: unknown): Payload[] {
  return asList(value).map((item) => asPayload(item) ?? {});
}

function meta(payload: Payload | undefined, name: string): unknown {
  return asPayload(payload?._meta)?.[`com.example/${name}`];
}

export function trace(payload: Payload | undefined): unknown[] {
  return asList(meta(payload, 'trace'));
}

/** The layers that wrote `<layer>:<entry>` to the log. */
export function logged(log: unknown[], entry: string): string[] {
  return LAYERS.filter((layer) => log.includes(`${layer}:${entry}`));
}

export function missedLayers(
  what: string,
  seen: unknown[],
  expected = LAYERS
): Problem {
  const missed = expected.filter((layer) => !seen.includes(layer));
  return missed.length > 0 && `${what}: missing ${missed.join(', ')}`;
}

export function differs(
  what: string,
  actual: unknown,
  expected: unknown
): Problem {
  return (
    !isDeepStrictEqual(actual, expected) &&
    `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
}

type Labelled = [label: string, payload: Payload | undefined];

const withText = (events: Payload[], text: string) =>
  events.find((event) => event.text === text);

const requestsAndResults = (o: Observed): Labelled[] => [
  [`${ECHO} request`, o.echo.hello.request],
  [`${ECHO} result`, o.echo.hello.result],
  ['tools/call request', o.tool.request],
  ['tools/call result', o.tool.result]
];

const contentBlock = (o: Observed): Labelled => [
  'tools/call content block',
  asPayloads(o.tool.result?.content)[0]
];

const notifications = (o: Observed): Labelled[] => [
  [`client-to-server ${EVENT}`, withText(o.clientEvents, 'hello')],
  [`server-to-client ${EVENT}`, withText(o.serverEvents, 'one')]
];

const deliveredNotifications = (o: Observed): Labelled[] =>
  [
    ...notifications(o),
    ['notifications/progress', o.progress] as Labelled
  ].filter(([, payload]) => payload);

/** Notifications that skipped the middleware fail their own check. */
const tracedNotifications = (o: Observed): Labelled[] =>
  deliveredNotifications(o).filter(([, p]) => trace(p).includes('outer-2'));

// Prerequisites. Without them a check would pass on an SDK that has no middleware at all.
const needsExchanges = (o: Observed): Problem => {
  const missing = requestsAndResults(o).find(([, payload]) => !payload);
  return missing !== undefined && `no ${missing[0]} was observed`;
};

const needsRequestMiddleware = (o: Observed): Problem =>
  !trace(o.echo.hello.request).includes('outer-2') &&
  `outer-2 did not act on the ${ECHO} request`;

const needsNotificationMiddleware = (o: Observed): Problem =>
  ![...o.clientEvents, ...o.serverEvents].some((event) =>
    trace(event).includes('outer-2')
  ) && `outer-2 did not act on any ${EVENT} notification`;

function orderProblems(what: string, { request, result }: Exchange): Problem[] {
  return [
    differs(
      `${what} request order`,
      trace(request).filter((layer) => layer !== 'app'),
      EXTENSION_LAYERS
    ),
    differs(
      `${what} result order`,
      trace(result),
      [...trace(request)].reverse()
    )
  ];
}

/** Either direction is valid: a notification can travel in a request's chain or in its own. */
function notificationOrderProblem([what, payload]: Labelled): Problem {
  const layers = trace(payload).filter((layer) => layer !== 'app');
  return differs(
    `${what} order`,
    layers,
    layers[0] === 'inner' ? [...EXTENSION_LAYERS].reverse() : EXTENSION_LAYERS
  );
}

interface CheckDefinition {
  id: string;
  name: string;
  description: string;
  /** Anchor of the SEP section that states the requirement. */
  section: string;
  needs?: ((o: Observed) => Problem)[];
  problems: (o: Observed) => Problem[];
}

const CHECKS: CheckDefinition[] = [
  {
    id: 'sep-3371-multiple-extensions',
    name: 'MultipleExtensions',
    description: 'Two extensions are enabled side by side',
    section: '1-extension-registration',
    problems: (o) =>
      [OUTER, INNER].map(
        (id) =>
          o.extensions?.[id] === undefined &&
          `${id} is not in capabilities.extensions`
      )
  },
  {
    id: 'sep-3371-declare-capability',
    name: 'DeclareCapability',
    description: 'Each extension declares its settings',
    section: 'capabilities',
    problems: (o) => [
      differs(`${OUTER} settings`, o.extensions?.[OUTER], { level: 1 }),
      differs(`${INNER} settings`, o.extensions?.[INNER], { level: 2 })
    ]
  },
  {
    id: 'sep-3371-read-peer-capabilities',
    name: 'ReadPeerCapabilities',
    description: "Extension code reads the peer's capabilities",
    section: 'capabilities',
    problems: (o) => [
      differs('peerSettings', o.peerSettings.read, o.peerSettings.declared)
    ]
  },
  {
    id: 'sep-3371-custom-requests',
    name: 'CustomRequests',
    description: 'A custom request and its result are delivered',
    section: '2-custom-methods',
    problems: (o) => [
      differs(`${ECHO} request text`, o.echo.hello.request?.text, 'hello'),
      differs(`${ECHO} result text`, o.echo.hello.result?.text, 'hello'),
      differs(`${ECHO} error`, o.echo.hello.error, undefined)
    ]
  },
  {
    id: 'sep-3371-custom-notifications',
    name: 'CustomNotifications',
    description: 'Custom notifications are sent and handled',
    section: '2-custom-methods',
    problems: (o) =>
      notifications(o).map(
        ([what, payload]) => !payload && `${what} was not delivered`
      )
  },
  {
    id: 'sep-3371-middleware-requests',
    name: 'MiddlewareRequests',
    description:
      'Extension and application middleware covers core and custom requests and their results',
    section: '3-middleware',
    needs: [needsExchanges],
    problems: (o) =>
      requestsAndResults(o).map(([what, payload]) =>
        missedLayers(`${what} trace`, trace(payload))
      )
  },
  {
    id: 'sep-3371-middleware-notifications',
    name: 'MiddlewareNotifications',
    description:
      'Extension and application middleware covers core and custom notifications, sent and received',
    section: '3-middleware',
    problems: (o) => [
      ...notifications(o).map(([what, payload]) =>
        missedLayers(`${what} trace`, trace(payload))
      ),
      missedLayers('layers that saw notifications/progress', o.progressLayers)
    ]
  },
  {
    id: 'sep-3371-middleware-early-return',
    name: 'MiddlewareEarlyReturn',
    description: 'A layer that returns early skips everything inside it',
    section: 'what-middleware-can-do',
    needs: [needsRequestMiddleware],
    problems: (o) => [
      differs('result text', o.echo.early.result?.text, 'returned early'),
      missedLayers('result trace', trace(o.echo.early.result), ['outer-1']),
      trace(o.echo.early.result).includes('inner') &&
        'inner acted on a result that outer-2 returned early',
      (o.echo.early.request !== undefined || o.log.includes('inner:early')) &&
        'the request went downstream after outer-2 returned early'
    ]
  },
  {
    id: 'sep-3371-middleware-modify-payload',
    name: 'MiddlewareModifyPayload',
    description: 'Middleware modifies params and results',
    section: 'what-middleware-can-do',
    needs: [needsRequestMiddleware],
    problems: (o) => [
      differs('request text', o.echo.rewrite.request?.text, 'rewrite!'),
      differs('result text', o.echo.rewrite.result?.text, 'rewrite!!')
    ]
  },
  {
    id: 'sep-3371-middleware-intermediate-results',
    name: 'MiddlewareIntermediateResults',
    description:
      'Middleware covers an input_required result and the request that follows it',
    section: 'what-middleware-can-do',
    needs: [needsRequestMiddleware],
    problems: (o) => o.intermediateProblems
  },
  {
    id: 'sep-3371-middleware-edit-meta',
    name: 'MiddlewareEditMeta',
    description:
      'Changes to _meta, including on nested objects, reach the recipient',
    section: 'what-middleware-can-do',
    needs: [needsExchanges, needsRequestMiddleware],
    problems: (o) =>
      [
        ...requestsAndResults(o),
        contentBlock(o),
        ...tracedNotifications(o)
      ].flatMap(([what, payload]) => [
        meta(payload, 'added') !== true &&
          `${what}: com.example/added was not added`,
        meta(payload, 'remove') !== undefined &&
          `${what}: com.example/remove was not removed`
      ])
  },
  {
    id: 'sep-3371-preserve-unknown-meta',
    name: 'PreserveUnknownMeta',
    description: '_meta entries the SDK does not recognise are preserved',
    section: 'what-middleware-can-do',
    needs: [needsExchanges],
    problems: (o) =>
      [
        ...requestsAndResults(o),
        contentBlock(o),
        ...deliveredNotifications(o)
      ].map(([what, payload]) =>
        differs(`${what} com.example/keep`, meta(payload, 'keep'), KEEP)
      )
  },
  {
    id: 'sep-3371-middleware-context',
    name: 'MiddlewareContext',
    description: "Middleware reads the peer's capabilities from its context",
    section: 'what-middleware-can-do',
    needs: [needsRequestMiddleware],
    problems: (o) => [
      differs(
        'com.example/peer',
        meta(o.echo.hello.request, 'peer'),
        o.peerSettings.declared
      )
    ]
  },
  {
    id: 'sep-3371-middleware-suppress-notification',
    name: 'MiddlewareSuppressNotification',
    description:
      'Middleware suppresses a notification without ending the surrounding operation',
    section: 'what-middleware-can-do',
    needs: [needsNotificationMiddleware],
    problems: (o) => [
      withText(o.clientEvents, 'suppress') !== undefined &&
        'the suppressed notification reached the server',
      withText(o.serverEvents, 'suppress') !== undefined &&
        'the suppressed notification reached the client',
      (!withText(o.serverEvents, 'two') || !o.echo.stream.result) &&
        'the stream did not continue to its result after the suppressed notification'
    ]
  },
  {
    id: 'sep-3371-middleware-streams',
    name: 'MiddlewareStreams',
    description:
      'Middleware acts on each message of a stream, in order and without buffering',
    section: 'streams',
    needs: [needsNotificationMiddleware],
    problems: (o) => {
      const events = o.serverEvents.filter(({ text }) => text !== 'suppress');
      return [
        differs(
          'events',
          events.map(({ text }) => text),
          ['one', 'two']
        ),
        ...events.map((event) =>
          missedLayers(
            `event ${JSON.stringify(event.text)} trace`,
            trace(event)
          )
        ),
        !o.deliveredWhileOpen &&
          'the held event was not delivered while its request was open'
      ];
    }
  },
  {
    id: 'sep-3371-middleware-cancellation',
    name: 'MiddlewareCancellation',
    description: 'Cancellation passes through middleware',
    section: 'streams',
    needs: [
      needsRequestMiddleware,
      (o) =>
        !o.deliveredWhileOpen &&
        'the held event, which is the cue to cancel, did not arrive in time'
    ],
    problems: (o) => [
      !o.cancelled && 'cancelling the hold request did not reach its handler'
    ]
  },
  {
    id: 'sep-3371-middleware-error-propagation',
    name: 'MiddlewareErrorPropagation',
    description: 'An error passes through middleware unchanged',
    section: 'streams',
    needs: [needsRequestMiddleware],
    problems: (o) => [
      differs('error code', o.echo.fail.error?.code, ECHO_ERROR.code),
      differs('error data', o.echo.fail.error?.data, ECHO_ERROR.data),
      missedLayers('layers that saw the error', logged(o.log, 'error'))
    ]
  },
  {
    id: 'sep-3371-middleware-cleanup',
    name: 'MiddlewareCleanup',
    description:
      'Layers are ended when a request completes, fails, is cancelled or stops early',
    section: 'errors-and-cleanup',
    needs: [needsRequestMiddleware],
    problems: (o) => [
      missedLayers('cleanup after completion', logged(o.log, 'hello')),
      missedLayers('cleanup after an error', logged(o.log, 'fail')),
      missedLayers('cleanup after an early return', logged(o.log, 'early'), [
        'outer-1',
        'outer-2'
      ]),
      // A cancellation that never arrived fails its own check.
      o.cancelled &&
        missedLayers('cleanup after cancellation', logged(o.log, 'hold'))
    ]
  },
  {
    id: 'sep-3371-middleware-order',
    name: 'MiddlewareOrder',
    description:
      'Layers run in the configured order every time, and in reverse for results',
    section: 'ordering',
    needs: [needsExchanges, needsRequestMiddleware],
    problems: (o) => [
      ...orderProblems(ECHO, o.echo.hello),
      ...orderProblems('tools/call', o.tool),
      ...tracedNotifications(o).map(notificationOrderProblem),
      withText(o.serverEvents, 'two') !== undefined &&
        differs(
          `order on a later ${EVENT}`,
          trace(withText(o.serverEvents, 'two')),
          trace(withText(o.serverEvents, 'one'))
        ),
      ...[o.echo.rewrite, o.echo.stream].map(
        ({ request }) =>
          request !== undefined &&
          differs(
            `order on a later ${ECHO} request`,
            trace(request),
            trace(o.echo.hello.request)
          )
      )
    ]
  }
];

/** Every check is emitted on every run, whatever the implementation did. */
export function extensionPointChecks(o: Observed): ConformanceCheck[] {
  return CHECKS.map(({ id, name, description, section, needs, problems }) => {
    const specReferences = [{ id: 'SEP-3371', url: `${SEP_URL}#${section}` }];
    const unmet = needs?.map((need) => need(o)).find(Boolean);
    if (unmet) {
      return untestableCheck(id, name, description, unmet, specReferences);
    }
    const found = problems(o).filter(Boolean);
    return {
      id,
      name,
      description,
      status: found.length > 0 ? 'FAILURE' : 'SUCCESS',
      timestamp: new Date().toISOString(),
      specReferences,
      ...(found.length > 0 && { errorMessage: found.join('; ') })
    };
  });
}
