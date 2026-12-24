import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';
import {
  buildStandardHeaders,
  readSseJsonRpcResponse,
  withRequestMeta,
  type RunContext
} from '../../connection';
import { HEADER_MISMATCH } from '../../spec-types/draft';
import {
  DRAFT_SPEC_VERSION,
  type ClientScenario,
  type ConformanceCheck
} from '../../types';
import { validateWireMessage } from '../../validation/wire-schema';
import {
  ACCEPT_LANGUAGE,
  CONTENT_LANGUAGE,
  COPY,
  DEPLOY_TOOL,
  DOCUMENT_TOOL,
  ERROR_TOOL,
  languageCheck,
  metadata,
  missingLanguageCheck,
  record,
  type Language
} from '../language-negotiation-contract';

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  languageLines: readonly string[];
  reusedSocket: boolean;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
  events: readonly unknown[];
}

function findTool(reply: Reply | undefined, name: string) {
  const tools = reply?.result?.tools;
  return Array.isArray(tools)
    ? tools.map(record).find((tool) => tool?.name === name)
    : undefined;
}

function schemaIdentifiers(value: unknown) {
  const schema = record(value);
  return {
    type: schema?.type,
    required: schema?.required,
    properties: Object.fromEntries(
      Object.entries(record(schema?.properties) ?? {}).map(([key, val]) => {
        const prop = record(val);
        return [
          key,
          { type: prop?.type, enum: prop?.enum, const: prop?.const }
        ];
      })
    )
  };
}

function languageOfMessage(value: unknown): unknown {
  const message = record(value);
  return metadata(
    message?.result ?? record(message?.error)?.data ?? message?.params,
    CONTENT_LANGUAGE
  );
}

function isJson(reply: Reply) {
  return reply.headers['content-type']?.includes('application/json') === true;
}

export class LanguageNegotiationServerScenario implements ClientScenario {
  readonly name = 'language-negotiation-server';
  readonly source = { introducedIn: DRAFT_SPEC_VERSION } as const;
  readonly description =
    'SEP-2792 request-scoped language negotiation for a server with the localized deployment fixture';

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const url = new URL(ctx.serverUrl);
    const transport = url.protocol === 'https:' ? https : http;
    const agent = new transport.Agent({ keepAlive: true, maxSockets: 1 });
    const checks: ConformanceCheck[] = [];
    const problems: string[] = [];
    let id = 0;

    // Use Node HTTP for real repeated field lines and to verify socket reuse.
    // Fetch merges request lines and does not expose the connection identity.
    const post = async (
      method: string,
      preference?: string,
      lines: readonly string[] = preference === undefined ? [] : [preference],
      args?: Record<string, unknown>,
      progressToken?: string
    ): Promise<Reply | undefined> => {
      try {
        const requestId = ++id;
        const params = withRequestMeta(
          {
            ...args,
            _meta: {
              ...(preference === undefined
                ? {}
                : { [ACCEPT_LANGUAGE]: preference }),
              ...(progressToken === undefined
                ? {}
                : {
                    progressToken,
                    'io.modelcontextprotocol/clientCapabilities': {
                      elicitation: { form: {} }
                    }
                  })
            }
          },
          ctx.specVersion
        );
        const request = { jsonrpc: '2.0', id: requestId, method, params };
        validateWireMessage(ctx.specVersion, request, {
          origin: 'harness',
          context: `SEP-2792 ${method} request`
        });
        const payload = JSON.stringify(request);
        const { response, reusedSocket } = await new Promise<{
          response: http.IncomingMessage;
          reusedSocket: boolean;
        }>((resolve, reject) => {
          const req = transport.request(
            url,
            {
              method: 'POST',
              headers: {
                ...buildStandardHeaders(method, params, {
                  specVersion: ctx.specVersion
                }),
                'Content-Length': Buffer.byteLength(payload),
                ...(lines.length === 0 ? {} : { 'Accept-Language': [...lines] })
              },
              agent,
              signal: AbortSignal.timeout(5_000)
            },
            (response) => resolve({ response, reusedSocket: req.reusedSocket })
          );
          req.once('error', reject);
          req.end(payload);
        });

        const headers = response.headers;
        const body = await (async () => {
          if (headers['content-type']?.includes('text/event-stream')) {
            return readSseJsonRpcResponse(
              { body: Readable.toWeb(response) },
              requestId
            );
          }
          if (headers['content-type']?.includes('application/json')) {
            const json = await text(response);
            return { body: JSON.parse(json) as unknown, events: [] };
          }
          // Drain non-JSON responses so the next request can reuse the socket.
          await text(response);
          return { body: undefined, events: [] };
        })();
        const parsed = record(body.body);
        const error = record(parsed?.error);
        const result = record(parsed?.result);
        if (
          parsed &&
          (parsed.jsonrpc !== '2.0' ||
            (parsed.id !== requestId && !(error && parsed.id === null)))
        ) {
          throw new Error('JSON-RPC response does not match the probe request');
        }
        for (const event of body.events.length ? body.events : [body.body]) {
          if (event === undefined) continue;
          const candidate = record(event);
          validateWireMessage(
            ctx.specVersion,
            candidate?.id === null && candidate.error
              ? { ...candidate, id: requestId }
              : event,
            {
              origin: 'implementation',
              context: `SEP-2792 ${method} response`,
              requestMethod: candidate?.id !== undefined ? method : undefined
            }
          );
        }
        return {
          status: response.statusCode ?? 0,
          headers,
          languageLines: response.headersDistinct['content-language'] ?? [],
          reusedSocket,
          result,
          error,
          events: body.events
        };
      } catch (error) {
        problems.push(
          `${method} (${preference ?? 'omitted'}): ${String(error)}`
        );
        return undefined;
      }
    };

    const assess = (
      slug: string,
      description: string,
      section: string,
      verdict: boolean | 'SKIPPED' | undefined,
      reason: string,
      severity: 'FAILURE' | 'WARNING' = 'FAILURE'
    ) => {
      checks.push(
        verdict === undefined
          ? missingLanguageCheck(
              slug,
              description,
              section,
              problems.length > 0
                ? `${reason}; ${problems.join('; ')}`
                : reason,
              severity
            )
          : languageCheck(
              slug,
              description,
              section,
              verdict === true
                ? 'SUCCESS'
                : verdict === 'SKIPPED'
                  ? 'SKIPPED'
                  : severity,
              verdict === true ? undefined : reason
            )
      );
    };

    const matchesTitle = (reply: Reply | undefined, lang: Language) =>
      findTool(reply, DEPLOY_TOOL)?.title === COPY[lang].title;
    const acceptedList = (reply: Reply | undefined) =>
      reply?.status === 200 && Array.isArray(reply.result?.tools);

    try {
      const en = await post('tools/list', 'en');
      const fr = await post('tools/list', 'fr');
      const omitted = await post('tools/list');
      const de = await post('tools/list', 'de');
      const weighted = await post('tools/list', 'en;q=0.1, fr;q=0.9');
      const wildcard = await post('tools/list', 'en;q=0, fr;q=0, *;q=0.5');
      const unsupported = await post('tools/list', 'ja');
      const bareHeader = await post('tools/list', undefined, ['fr']);
      const listed = Boolean(findTool(en, DEPLOY_TOOL));
      const missingTool = `needs tools/list to expose the ${DEPLOY_TOOL} language fixture`;
      const discovery = [
        [en, 'en'],
        [fr, 'fr'],
        [de, 'de']
      ] as const;
      const selections = [
        ...discovery,
        [weighted, 'fr'],
        [wildcard, 'de'],
        [unsupported, 'en']
      ] as const;
      // These are independent requests, not retries with a state handle.
      assess(
        'server-request-scope',
        'Changed and omitted preferences do not inherit an earlier preference',
        'request-behavior',
        listed && fr?.reusedSocket && omitted?.reusedSocket && bareHeader
          ? matchesTitle(fr, 'fr') &&
              matchesTitle(omitted, 'en') &&
              matchesTitle(bareHeader, 'en')
          : undefined,
        listed
          ? 'expected French, then default English on the reused connection, and default English for a bare French header'
          : missingTool
      );
      assess(
        'server-language-selection',
        'Selects supported weighted ranges and wildcard matches',
        'request-behavior',
        listed && fr && weighted && wildcard
          ? matchesTitle(fr, 'fr') &&
              matchesTitle(weighted, 'fr') &&
              matchesTitle(wildcard, 'de')
          : undefined,
        listed
          ? 'expected fr for fr and the weighted list, and de for the wildcard after excluding en and fr'
          : missingTool
      );
      assess(
        'server-default-fallback',
        'An unmatched preference falls back without an error',
        'request-behavior',
        listed && unsupported
          ? acceptedList(unsupported) && matchesTitle(unsupported, 'en')
          : undefined,
        listed
          ? `expected default en for ja; received HTTP ${unsupported?.status ?? 'no response'}`
          : missingTool
      );
      assess(
        'server-translated-title',
        'Uses available translations for the tool title',
        'translation-boundary',
        listed && fr && de
          ? discovery.every(([reply, lang]) => matchesTitle(reply, lang))
          : undefined,
        listed ? 'expected the en, fr and de deployment titles' : missingTool
      );
      assess(
        'server-translated-description',
        'Uses available translations for the tool description',
        'translation-boundary',
        listed && fr && de
          ? discovery.every(
              ([reply, lang]) =>
                findTool(reply, DEPLOY_TOOL)?.description ===
                COPY[lang].description
            )
          : undefined,
        listed
          ? 'expected the en, fr and de deployment descriptions'
          : missingTool,
        'WARNING'
      );
      assess(
        'server-cache-hints',
        'Localized tools/list preserves cache hints',
        'caching',
        listed && fr && de
          ? discovery.every(([reply]) => {
              const ttl = reply?.result?.ttlMs;
              const scope = reply?.result?.cacheScope;
              return (
                typeof ttl === 'number' &&
                Number.isInteger(ttl) &&
                ttl >= 0 &&
                (scope === 'public' || scope === 'private')
              );
            })
          : undefined,
        listed
          ? 'expected nonnegative integer ttlMs and public/private cacheScope'
          : missingTool
      );
      assess(
        'server-http-vary',
        'Language-dependent responses vary on Accept-Language',
        'caching',
        matchesTitle(fr, 'fr') && matchesTitle(en, 'en')
          ? discovery.every(([reply]) =>
              reply?.headers.vary
                ?.toLowerCase()
                .split(',')
                .some((value) => value.trim() === 'accept-language')
            ) === true
          : undefined,
        'expected Vary: Accept-Language on each localized tools/list response'
      );

      const mismatches = [
        ['en-US', ['en-us']],
        ['en-US,en;q=0.9', ['en-US, en;q=0.9']],
        ['en;q=0.9', ['en;q=0.900']],
        ['en-US', ['en-US', 'en;q=0.9']],
        ['fr;q=2', ['fr;q=3']]
      ] as const;
      const rejected: (Reply | undefined)[] = [];
      for (const [preference, lines] of mismatches) {
        rejected.push(await post('tools/list', preference, lines));
      }
      const badMatches = mismatches.flatMap(([preference, lines], index) => {
        const reply = rejected[index];
        return reply?.status === 400 && reply.error?.code === HEADER_MISMATCH
          ? []
          : [
              `${JSON.stringify(preference)} vs ${JSON.stringify(lines)}: ${reply?.status ?? 'no response'}/${String(reply?.error?.code ?? 'no JSON-RPC error')}`
            ];
      });
      assess(
        'server-exact-header-mismatch',
        'Rejects non-exact agreement with HTTP 400 / HeaderMismatch',
        'presence-and-mismatch',
        acceptedList(en) && rejected.every(Boolean)
          ? badMatches.length === 0
          : undefined,
        badMatches.length > 0
          ? badMatches.join('; ')
          : 'needs a successful matched tools/list control'
      );
      const ows = await post('tools/list', 'en', [' \ten \t']);
      const malformed = await post('tools/list', 'fr;q=2');
      const joined = await post('tools/list', 'en-US, en;q=0.9', [
        'en-US',
        'en;q=0.9'
      ]);
      assess(
        'server-malformed-preference-fallback',
        'Ignores an agreeing but malformed preference and uses the default',
        'security-and-privacy',
        matchesTitle(en, 'en') && malformed
          ? acceptedList(malformed) && matchesTitle(malformed, 'en')
          : undefined,
        `expected default en for fr;q=2; received HTTP ${malformed?.status ?? 'no response'}`
      );
      assess(
        'server-http-ows',
        'Ignores optional whitespace surrounding the HTTP field value',
        'exact-field-value-agreement',
        acceptedList(en) && ows ? acceptedList(ows) : undefined,
        `expected the en mirror surrounded by SP and HTAB to agree (HTTP ${ows?.status ?? 'no response'})`
      );
      assess(
        'server-http-join-field-lines',
        'Joins repeated field values in received order with comma and space',
        'exact-field-value-agreement',
        acceptedList(en) && joined ? acceptedList(joined) : undefined,
        `expected en-US and en;q=0.9 to agree with the exact joined preference (HTTP ${joined?.status ?? 'no response'})`
      );
      const stripped = await post('tools/list', 'fr', []);
      const strippedAccepted =
        acceptedList(stripped) && matchesTitle(stripped, 'fr');
      assess(
        'server-accepts-missing-request-mirror',
        'Accepts a valid canonical preference without its HTTP mirror',
        'presence-and-mismatch',
        matchesTitle(fr, 'fr') && stripped ? strippedAccepted : undefined,
        `expected fr with no Accept-Language header; received HTTP ${stripped?.status ?? 'no response'}`
      );
      assess(
        'server-stripped-header-cache',
        'A shared cache cannot reuse a language variant when its header was stripped',
        'caching',
        strippedAccepted && stripped
          ? (stripped.headers['cache-control']
              ?.split(',')
              .some((value) =>
                /^(private|no-store)(?:\s*=|$)/i.test(value.trim())
              ) ?? false)
          : undefined,
        'expected a non-shareable French response when no HTTP request field can key the variant'
      );

      const calls = [];
      const progressToken = 'sep-2792-progress';
      for (const lang of ['fr', 'de'] as const) {
        const reply = listed
          ? await post(
              'tools/call',
              lang,
              [lang],
              {
                name: DEPLOY_TOOL,
                arguments: { environment: 'production' }
              },
              progressToken
            )
          : undefined;
        const inputs = record(reply?.result?.inputRequests);
        const elicit = record(inputs?.approval);
        const params = record(elicit?.params);
        const schema = record(params?.requestedSchema);
        const progress = reply?.events
          .map(record)
          .find((event) => event?.method === 'notifications/progress');
        calls.push({
          lang,
          reply,
          inputs,
          elicit,
          params,
          schema,
          progress: record(progress?.params)
        });
      }
      const callsObserved = calls.every(
        ({ reply }) => reply?.status === 200 && reply.result
      );
      const progressObserved = calls.every(
        ({ progress }) => progress !== undefined
      );
      assess(
        'server-translated-elicitation',
        'Uses available elicitation display translations',
        'translation-boundary',
        callsObserved
          ? calls.every(({ lang, params, schema, reply }) => {
              const approval = record(record(schema?.properties)?.approve);
              return (
                reply?.result?.resultType === 'input_required' &&
                params?.message === COPY[lang].question &&
                approval?.title === COPY[lang].approvalTitle &&
                approval.description === COPY[lang].approvalDescription
              );
            })
          : undefined,
        'needs localized input-required elicitation in fr and de with translated message, approval title and approval description'
      );
      assess(
        'server-translated-progress',
        'Uses available progress display translations',
        'translation-boundary',
        progressObserved
          ? calls.every(
              ({ lang, progress }) => progress?.message === COPY[lang].progress
            )
          : undefined,
        'needs a progress notification for the deployment in each language, with the translated message'
      );
      assess(
        'server-notification-language',
        'Reports the selected language on each localized progress notification',
        'response-behavior',
        progressObserved
          ? calls.every(
              ({ lang, progress }) =>
                metadata(progress, CONTENT_LANGUAGE) === lang
            )
          : undefined,
        'expected contentLanguage on the fr and de progress messages'
      );
      const streams = calls.flatMap(({ reply }) =>
        reply?.headers['content-type']?.includes('text/event-stream')
          ? [reply]
          : []
      );
      const mirroredStreams = streams.filter(
        ({ languageLines }) => languageLines.length > 0
      );
      assess(
        'server-sse-header-agreement',
        'An optional stream-wide Content-Language agrees with every message carrying language metadata',
        'presence-and-mismatch',
        streams.length > 0
          ? mirroredStreams.length === 0
            ? 'SKIPPED'
            : mirroredStreams.every(
                ({ languageLines, events }) =>
                  languageLines.length === 1 &&
                  events.every((event) => {
                    const language = languageOfMessage(event);
                    return (
                      language === undefined || languageLines[0] === language
                    );
                  })
              )
          : undefined,
        streams.length === 0
          ? 'needs an SSE response to observe stream-wide language reporting'
          : mirroredStreams.length === 0
            ? 'no stream-wide Content-Language was sent'
            : 'expected each per-message language report to agree with its stream-wide header'
      );
      assess(
        'server-stable-identifiers',
        'Keeps deployment tool, schema, elicitation and progress identifiers stable',
        'translation-boundary',
        listed && fr && de && callsObserved && progressObserved
          ? discovery.every(([reply]) => {
              const tool = findTool(reply, DEPLOY_TOOL);
              return (
                tool &&
                isDeepStrictEqual(
                  schemaIdentifiers(tool.inputSchema),
                  schemaIdentifiers(findTool(en, DEPLOY_TOOL)?.inputSchema)
                )
              );
            }) &&
              calls.every(
                ({ schema, inputs, elicit, progress }) =>
                  elicit?.method === 'elicitation/create' &&
                  isDeepStrictEqual(Object.keys(inputs ?? {}), ['approval']) &&
                  isDeepStrictEqual(schemaIdentifiers(schema), {
                    type: 'object',
                    required: ['approve'],
                    properties: {
                      approve: {
                        type: 'boolean',
                        enum: undefined,
                        const: undefined
                      }
                    }
                  }) &&
                  progress?.progressToken === progressToken
              )
          : undefined,
        'expected stable names, schema keys/types/enum values, the approval key and the original progress token'
      );

      const edition = findTool(en, DOCUMENT_TOOL)
        ? await post('tools/call', 'fr', ['fr'], {
            name: DOCUMENT_TOOL,
            arguments: { language: 'de' }
          })
        : undefined;
      // Grade the selected edition, not audience tags for the whole representation.
      assess(
        'server-explicit-language',
        'An explicit content-language argument takes precedence',
        'explicit-language-selection-takes-precedence',
        edition?.result
          ? record(
              Array.isArray(edition.result.content)
                ? edition.result.content[0]
                : undefined
            )?.text === 'edition:de'
          : undefined,
        `needs ${DOCUMENT_TOOL} to return edition:de for language=de with preference fr`,
        'WARNING'
      );

      const errors = [];
      for (const lang of ['fr', 'de'] as const) {
        errors.push({
          lang,
          reply: findTool(en, ERROR_TOOL)
            ? await post('tools/call', lang, [lang], {
                name: ERROR_TOOL,
                arguments: {}
              })
            : undefined
        });
      }
      const foundErrors = errors.every(
        ({ reply }) => reply?.error !== undefined
      );
      const missingError = `needs ${ERROR_TOOL} to produce a JSON-RPC error, not an isError tool result`;
      assess(
        'server-stable-error-message',
        'Keeps JSON-RPC Error.message unchanged while localizing data',
        'translation-boundary',
        foundErrors
          ? typeof errors[0].reply?.error?.message === 'string' &&
              errors[0].reply?.error?.message ===
                errors[1].reply?.error?.message
          : undefined,
        foundErrors ? 'Error.message differed across preferences' : missingError
      );
      assess(
        'server-stable-error-code',
        'Keeps JSON-RPC Error.code unchanged while localizing data',
        'response-behavior',
        foundErrors
          ? Number.isInteger(errors[0].reply?.error?.code) &&
              errors[0].reply?.error?.code === errors[1].reply?.error?.code
          : undefined,
        foundErrors ? 'Error.code differed across preferences' : missingError
      );
      // All of these fixture results contain localized audience-facing text.
      // A language-neutral result need not carry a language report.
      assess(
        'server-report-language',
        'Reports the actual language on results, fallback and localized error data',
        'response-behavior',
        listed &&
          callsObserved &&
          foundErrors &&
          selections.every(([reply]) => reply !== undefined)
          ? selections.every(
              ([reply, lang]) =>
                metadata(reply?.result, CONTENT_LANGUAGE) === lang
            ) &&
              (!strippedAccepted ||
                metadata(stripped?.result, CONTENT_LANGUAGE) === 'fr') &&
              calls.every(
                ({ lang, reply }) =>
                  metadata(reply?.result, CONTENT_LANGUAGE) === lang
              ) &&
              errors.every(
                ({ lang, reply }) =>
                  record(reply?.error?.data)?.detail ===
                    COPY[lang].errorDetail &&
                  metadata(reply?.error?.data, CONTENT_LANGUAGE) === lang
              )
          : undefined,
        'needs en/fr/de success, fallback, localized elicitation and object-shaped localized error data with reported languages'
      );
      const json = [
        ...discovery.map(([reply]) => reply),
        ...errors.map(({ reply }) => reply)
      ];
      assess(
        'server-json-language-mirror',
        'JSON success and error responses mirror Content-Language exactly once',
        'presence-and-mismatch',
        json.every((reply) => reply && isJson(reply))
          ? json.every((reply) => {
              const language = metadata(
                reply?.result ?? reply?.error?.data,
                CONTENT_LANGUAGE
              );
              return (
                typeof language === 'string' &&
                reply?.languageLines.length === 1 &&
                reply.languageLines[0] === language
              );
            })
          : undefined,
        'needs JSON tools/list results and localized JSON-RPC errors; each must carry exactly one matching Content-Language field'
      );
      return checks;
    } finally {
      agent.destroy();
    }
  }
}
