import http from 'node:http';
import { text } from 'node:stream/consumers';
import { buildStandardHeaders, withRequestMeta } from '../../../src/connection';
import { DRAFT_SPEC_VERSION } from '../../../src/types';
import {
  ACCEPT_LANGUAGE,
  CACHE_PREFERENCES,
  CONTENT_LANGUAGE,
  REPORT_TOOL,
  RESPONSE_PHASES,
  RESPONSE_TOOL,
  metadata,
  record,
  type ResponseOutcome,
  type ResponsePhase
} from '../../../src/scenarios/language-negotiation-contract';

export interface LanguageFixtureClient {
  cacheEnabled: boolean;
  listTitle(preference?: string): Promise<string>;
  probe(phase: ResponsePhase, preference?: string): Promise<ResponseOutcome>;
  report(observations: Record<string, unknown>): Promise<void>;
}

export function fixtureResponseLanguage(result: unknown): string | undefined {
  const rawLanguage = metadata(result, CONTENT_LANGUAGE);
  if (typeof rawLanguage !== 'string') return undefined;
  // The fixture uses ordinary BCP 47 tags, or an invalid value to ignore.
  try {
    Intl.getCanonicalLocales(rawLanguage.split(',').map((tag) => tag.trim()));
    return rawLanguage;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

export async function driveLanguageFixture(peer: LanguageFixtureClient) {
  const listTitles = [];
  for (const preference of CACHE_PREFERENCES) {
    listTitles.push(await peer.listTitle(preference));
  }
  const outcomes: Partial<Record<ResponsePhase, ResponseOutcome>> = {};
  for (const phase of Object.keys(RESPONSE_PHASES) as ResponsePhase[]) {
    outcomes[phase] = await peer.probe(phase, RESPONSE_PHASES[phase]);
  }
  await peer.report({ cacheEnabled: peer.cacheEnabled, listTitles, outcomes });
}

export function createLanguageFixtureClient(
  serverUrl: string
): LanguageFixtureClient {
  let id = 0;
  const entries = new Map<
    string | undefined,
    { title: string; expires: number }
  >();
  const request = async (
    method: string,
    params: Record<string, unknown>,
    preference?: string
  ) => {
    const requestParams = withRequestMeta(
      preference === undefined
        ? params
        : { ...params, _meta: { [ACCEPT_LANGUAGE]: preference } },
      DRAFT_SPEC_VERSION
    );
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: ++id,
      method,
      params: requestParams
    });
    const response = await new Promise<http.IncomingMessage>(
      (resolve, reject) => {
        // Fetch inserts Accept-Language: * by default, even with no preference.
        const req = http.request(
          serverUrl,
          {
            method: 'POST',
            signal: AbortSignal.timeout(5_000),
            headers: {
              ...buildStandardHeaders(method, requestParams, {
                specVersion: DRAFT_SPEC_VERSION
              }),
              'Content-Length': Buffer.byteLength(body),
              ...(preference === undefined
                ? {}
                : { 'Accept-Language': preference })
            }
          },
          resolve
        );
        req.once('error', reject);
        req.end(body);
      }
    );
    const payload = record(JSON.parse(await text(response)));
    const result = record(payload?.result);
    if (response.statusCode !== 200 || !result) {
      throw new Error(
        `Language fixture ${method} failed: HTTP ${response.statusCode}`
      );
    }
    const rawLanguage = metadata(result, CONTENT_LANGUAGE);
    const header = response.headersDistinct['content-language']?.join(', ');
    return {
      result,
      agrees:
        header === undefined ||
        typeof rawLanguage !== 'string' ||
        header === rawLanguage
    };
  };
  return {
    cacheEnabled: true,
    async listTitle(preference) {
      const cached = entries.get(preference);
      if (cached && Date.now() < cached.expires) return cached.title;
      const { result, agrees } = await request('tools/list', {}, preference);
      const tools = result.tools;
      const title = Array.isArray(tools) ? record(tools[0])?.title : undefined;
      if (!agrees || typeof title !== 'string') {
        throw new Error('Malformed cached list fixture result');
      }
      const ttl = result.ttlMs;
      if (typeof ttl === 'number' && ttl > 0) {
        entries.set(preference, { title, expires: Date.now() + ttl });
      }
      return title;
    },
    async probe(phase, preference) {
      const { agrees, result } = await request(
        'tools/call',
        {
          name: RESPONSE_TOOL,
          arguments: { phase }
        },
        preference
      );
      if (!agrees) return 'malformed-language';
      return fixtureResponseLanguage(result) === undefined
        ? 'accepted-without-language'
        : 'accepted';
    },
    async report(observations) {
      await request('tools/call', {
        name: REPORT_TOOL,
        arguments: observations
      });
    }
  };
}

export async function runLanguageNegotiationFixture(serverUrl: string) {
  await driveLanguageFixture(createLanguageFixtureClient(serverUrl));
}
