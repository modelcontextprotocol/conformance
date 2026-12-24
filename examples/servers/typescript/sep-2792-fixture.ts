import type { Request, Response } from 'express';
import {
  ACCEPT_LANGUAGE,
  CONTENT_LANGUAGE,
  COPY,
  DEPLOY_TOOL,
  DOCUMENT_TOOL,
  ERROR_TOOL,
  metadata,
  record,
  type Language
} from '../../../src/scenarios/language-negotiation-contract';

const LANGUAGES: readonly Language[] = ['en', 'fr', 'de'];
const selection = new Map<string, Language>([
  ['en;q=0.1, fr;q=0.9', 'fr'],
  ['en;q=0, fr;q=0, *;q=0.5', 'de']
] as const);

function fixtureLanguage(preference: string | undefined): Language {
  return (
    LANGUAGES.find((lang) => lang === preference) ??
    (preference === undefined ? undefined : selection.get(preference)) ??
    'en'
  );
}

export function languageFixtureTools(lang: Language) {
  const copy = COPY[lang];
  return [
    {
      name: DEPLOY_TOOL,
      title: copy.title,
      description: copy.description,
      inputSchema: {
        type: 'object' as const,
        properties: { environment: { type: 'string', enum: ['production'] } },
        required: ['environment']
      }
    },
    {
      name: DOCUMENT_TOOL,
      inputSchema: {
        type: 'object' as const,
        properties: { language: { type: 'string', enum: [...LANGUAGES] } },
        required: ['language']
      }
    },
    { name: ERROR_TOOL, inputSchema: { type: 'object' as const } }
  ];
}

export function languageFixtureError(lang: Language) {
  return {
    code: -32000,
    message: 'Deployment unavailable',
    data: {
      detail: COPY[lang].errorDetail,
      _meta: { [CONTENT_LANGUAGE]: lang }
    }
  };
}

export function serveLanguageFixture(req: Request, res: Response): boolean {
  const body = record(req.body);
  const method = body?.method;
  const params = record(body?.params);
  if (
    method !== 'tools/list' &&
    (method !== 'tools/call' ||
      ![DEPLOY_TOOL, DOCUMENT_TOOL, ERROR_TOOL].some(
        (tool) => tool === params?.name
      ))
  ) {
    return false;
  }

  const pref = metadata(params, ACCEPT_LANGUAGE);
  const values = req.headersDistinct['accept-language'];
  const header = values?.join(', ');
  const reply = { jsonrpc: '2.0', id: body?.id };
  if (typeof pref === 'string' && header !== undefined && header !== pref) {
    res.status(400).json({
      ...reply,
      error: { code: -32020, message: 'HeaderMismatch' }
    });
    return true;
  }

  const lang = fixtureLanguage(typeof pref === 'string' ? pref : undefined);
  const copy = COPY[lang];
  const _meta = { [CONTENT_LANGUAGE]: lang };
  const localizedJson = () =>
    res.vary('Accept-Language').set('Content-Language', lang);
  if (method === 'tools/list') {
    const stripped = typeof pref === 'string' && header === undefined;
    if (stripped) res.set('Cache-Control', 'private');
    localizedJson().json({
      ...reply,
      result: {
        resultType: 'complete',
        tools: languageFixtureTools(lang),
        ttlMs: 60_000,
        cacheScope: stripped ? 'private' : 'public',
        _meta
      }
    });
  } else if (params?.name === DOCUMENT_TOOL) {
    const edition =
      LANGUAGES.find(
        (candidate) => candidate === record(params.arguments)?.language
      ) ?? lang;
    res.set('Content-Language', edition).json({
      ...reply,
      result: {
        resultType: 'complete',
        content: [{ type: 'text', text: `edition:${edition}` }],
        _meta: { [CONTENT_LANGUAGE]: edition }
      }
    });
  } else if (params?.name === ERROR_TOOL) {
    localizedJson().json({ ...reply, error: languageFixtureError(lang) });
  } else {
    res.type('text/event-stream');
    const token = metadata(params, 'progressToken');
    if (typeof token === 'string' || typeof token === 'number') {
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken: token,
            progress: 0.5,
            message: copy.progress,
            _meta
          }
        })}\n\n`
      );
    }
    res.end(
      `data: ${JSON.stringify({
        ...reply,
        result: {
          resultType: 'input_required',
          _meta,
          inputRequests: {
            approval: {
              method: 'elicitation/create',
              params: {
                message: copy.question,
                requestedSchema: {
                  type: 'object',
                  properties: {
                    approve: {
                      type: 'boolean',
                      title: copy.approvalTitle,
                      description: copy.approvalDescription
                    }
                  },
                  required: ['approve']
                }
              }
            }
          }
        }
      })}\n\n`
    );
  }
  return true;
}
