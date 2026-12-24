import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import express from 'express';
import { protocolVersionFor, DRAFT_SPEC_VERSION } from '../../types';
import type { Scenario } from '../../types';
import {
  validateStatelessRequest,
  withRequiredResultFields,
  type ScenarioContext
} from '../../mock-server';
import {
  ACCEPT_LANGUAGE,
  CACHE_PREFERENCES,
  CONTENT_LANGUAGE,
  RESPONSE_PHASES,
  REPORT_TOOL,
  RESPONSE_TOOL,
  languageCheck,
  metadata,
  missingLanguageCheck,
  record
} from '../language-negotiation-contract';

interface Observation {
  preference: unknown;
  lines: readonly string[];
}

// RFC 9110 language range and optional weight; list recipients ignore empty elements.
const languageRange =
  /^(?:[a-z]{1,8}(?:-[a-z0-9]{1,8})*|\*)(?:[ \t]*;[ \t]*q=(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?))?$/i;

export class LanguageNegotiationClientScenario implements Scenario {
  readonly name = 'language-negotiation-client';
  readonly source = { introducedIn: DRAFT_SPEC_VERSION } as const;
  readonly description =
    'SEP-2792 HTTP request mirroring, privacy, malformed responses, and cache isolation for a client under test';

  private server?: Server;
  private probes = new Map<string, Observation[]>();
  private lists: (Observation & { title: string })[] = [];
  private reports: (Record<string, unknown> | undefined)[] = [];

  async start(ctx: ScenarioContext) {
    this.probes.clear();
    this.lists = [];
    this.reports = [];
    const app = express();
    const capabilities = { tools: {} };
    const supportedVersions = [protocolVersionFor(ctx.specVersion)];
    app.use(express.json());
    app.get('/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405));
    app.post('/mcp', (req, res) => {
      const request = validateStatelessRequest(
        req,
        capabilities,
        supportedVersions
      );
      if (request.kind !== 'route') {
        res.status(request.status).json(request.body);
        return;
      }

      const { id, method, params } = request;
      const observation = {
        preference: metadata(params, ACCEPT_LANGUAGE),
        lines: req.headersDistinct['accept-language'] ?? []
      };
      const response = (result: Record<string, unknown>) => ({
        jsonrpc: '2.0',
        id,
        result: withRequiredResultFields(method, result)
      });

      if (method === 'tools/list') {
        const language = observation.preference === 'fr' ? 'fr' : 'en';
        const title = `${language} variant ${this.lists.length + 1}`;
        this.lists.push({ ...observation, title });
        res
          .vary('Accept-Language')
          .set('Content-Language', language)
          .json(
            response({
              tools: [
                {
                  name: RESPONSE_TOOL,
                  title,
                  inputSchema: { type: 'object' }
                }
              ],
              ttlMs: 60_000,
              cacheScope: 'private',
              _meta: { [CONTENT_LANGUAGE]: language }
            })
          );
        return;
      }

      const args = record(params.arguments);
      if (method === 'tools/call' && params.name === RESPONSE_TOOL) {
        const phase = args?.phase;
        if (
          typeof phase === 'string' &&
          Object.prototype.hasOwnProperty.call(RESPONSE_PHASES, phase)
        ) {
          const previous = this.probes.get(phase) ?? [];
          this.probes.set(phase, [...previous, observation]);
          const reportedLanguage =
            phase === 'missingMetadata'
              ? undefined
              : phase === 'invalidMetadata' ||
                  phase === 'conflictingInvalidMetadata'
                ? 'not_a_language'
                : phase === 'omitted'
                  ? 'en'
                  : 'fr';
          if (phase === 'duplicated') {
            res.setHeader('Content-Language', ['fr', 'en']);
          } else if (phase !== 'missingMirror') {
            res.set(
              'Content-Language',
              phase === 'conflicting' || phase === 'conflictingInvalidMetadata'
                ? 'en'
                : (reportedLanguage ?? 'fr')
            );
          }
          res.json(
            response({
              content: [{ type: 'text', text: 'fixture response' }],
              ...(reportedLanguage === undefined
                ? {}
                : { _meta: { [CONTENT_LANGUAGE]: reportedLanguage } })
            })
          );
          return;
        }
      }
      if (method === 'tools/call' && params.name === REPORT_TOOL) {
        this.reports.push(args);
        res.json(response({ content: [{ type: 'text', text: 'recorded' }] }));
        return;
      }
      res.status(400).json({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: `Unexpected language fixture request: ${method}`
        }
      });
    });

    this.server = app.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    return {
      serverUrl: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`
    };
  }

  async stop() {
    const server = this.server;
    if (!server?.listening) return;
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }

  getChecks() {
    const check = (
      slug: string,
      description: string,
      section: string,
      passed: boolean | 'SKIPPED' | undefined,
      reason: string,
      severity: 'FAILURE' | 'WARNING' = 'FAILURE',
      details?: Record<string, unknown>
    ) =>
      passed === undefined
        ? missingLanguageCheck(slug, description, section, reason, severity)
        : languageCheck(
            slug,
            description,
            section,
            passed === true
              ? 'SUCCESS'
              : passed === 'SKIPPED'
                ? passed
                : severity,
            passed === true ? undefined : reason,
            details
          );
    const rounds = Object.entries(RESPONSE_PHASES).map(
      ([phase, preference]) => ({
        phase,
        preference,
        observed: this.probes.get(phase) ?? []
      })
    );
    const applicable = rounds.filter(
      ({ preference }) => preference !== undefined
    );
    const allObserved = applicable.every(({ observed }) => observed.length > 0);
    // Exclude the deliberately malformed values injected through the cache driver.
    const authored = rounds.flatMap(({ observed }) => observed);
    const mirrored = [...authored, ...this.lists].filter(
      ({ preference }) => preference !== undefined
    );
    const report = this.reports.length === 1 ? this.reports[0] : undefined;
    const outcomes = record(report?.outcomes);
    const observedOutcomes = (phases: string[]) =>
      outcomes &&
      phases.every(
        (phase) => this.probes.has(phase) && typeof outcomes[phase] === 'string'
      )
        ? outcomes
        : undefined;
    const mismatchOutcomes = observedOutcomes([
      'matched',
      'conflicting',
      'duplicated',
      'conflictingInvalidMetadata'
    ]);
    const metadataOutcomes = observedOutcomes([
      'missingMirror',
      'missingMetadata',
      'invalidMetadata'
    ]);
    const privacy = rounds.filter(
      ({ phase }) => phase === 'coarse' || phase === 'omitted'
    );

    const useCache = report?.cacheEnabled;
    const listPreferences = this.lists.map(({ preference }) => preference);
    const listTitles = report?.listTitles;
    let nextList = 0;
    const seenTitles = new Map<string, (typeof CACHE_PREFERENCES)[number]>();
    const validCacheRun =
      Array.isArray(listTitles) &&
      listTitles.length === CACHE_PREFERENCES.length &&
      CACHE_PREFERENCES.every((preference, i) => {
        const title = listTitles[i];
        const next = this.lists[nextList];
        if (next && title === next.title && next.preference === preference) {
          seenTitles.set(title, preference);
          nextList++;
          return true;
        }
        return (
          useCache === true &&
          typeof title === 'string' &&
          seenTitles.has(title) &&
          seenTitles.get(title) === preference
        );
      }) &&
      nextList === this.lists.length;
    const cacheStatus =
      typeof useCache !== 'boolean'
        ? undefined
        : validCacheRun && nextList === CACHE_PREFERENCES.length
          ? 'SKIPPED'
          : validCacheRun;

    return [
      check(
        'client-request-preference',
        'Sends the known request preference in canonical metadata',
        'request-behavior',
        allObserved
          ? applicable.every(({ preference, observed }) =>
              observed.every((entry) => entry.preference === preference)
            )
          : undefined,
        allObserved
          ? 'requested preference was absent or changed in params._meta'
          : 'needs the client to exercise each known-preference request',
        'WARNING'
      ),
      check(
        'client-request-preference-grammar',
        'Uses HTTP Accept-Language grammar for authored preferences',
        'request-behavior',
        allObserved
          ? authored.every(
              ({ preference }) =>
                preference === undefined ||
                (typeof preference === 'string' &&
                  preference.split(',').every((item) => {
                    const value = item.replace(/^[ \t]+|[ \t]+$/g, '');
                    return value === '' || languageRange.test(value);
                  }))
            )
          : undefined,
        'expected only valid language ranges and weights in canonical request preferences'
      ),
      check(
        'client-exact-request-mirror',
        'Sends one exact HTTP mirror for each canonical preference',
        'streamable-http-binding',
        mirrored.length > 0
          ? mirrored.every(
              ({ preference, lines }) =>
                typeof preference === 'string' &&
                lines.length === 1 &&
                lines[0] === preference
            )
          : undefined,
        'expected exactly one Accept-Language field with the unmodified canonical value',
        'FAILURE',
        {
          mismatches: mirrored.filter(
            ({ preference, lines }) =>
              lines.length !== 1 || lines[0] !== preference
          )
        }
      ),
      check(
        'client-malformed-response',
        'Does not accept a mismatched or conflicting duplicated Content-Language response',
        'presence-and-mismatch',
        mismatchOutcomes
          ? mismatchOutcomes.matched === 'accepted' &&
              mismatchOutcomes.conflicting === 'malformed-language' &&
              mismatchOutcomes.duplicated === 'malformed-language' &&
              mismatchOutcomes.conflictingInvalidMetadata ===
                'malformed-language'
          : undefined,
        'expected the matched control to be accepted and each conflict rejected before interpreting language metadata',
        'FAILURE',
        { outcomes }
      ),
      check(
        'client-tolerates-language-metadata',
        'Tolerates a missing mirror and ignores a header alone or invalid metadata',
        'presence-and-mismatch',
        metadataOutcomes
          ? metadataOutcomes.missingMirror === 'accepted' &&
              metadataOutcomes.missingMetadata ===
                'accepted-without-language' &&
              metadataOutcomes.invalidMetadata === 'accepted-without-language'
          : undefined,
        'expected the missing mirror to preserve valid metadata and the missing or invalid metadata to leave language unspecified',
        'FAILURE',
        { outcomes }
      ),
      check(
        'client-language-cache-key',
        'Separates cache entries for exact preferences, including malformed strings and omission',
        'caching',
        cacheStatus,
        cacheStatus === 'SKIPPED'
          ? 'client served every list from the network without cache reuse'
          : 'expected each list result to come from a fresh request or a cached result for the exact preference',
        'FAILURE',
        {
          cacheEnabled: useCache,
          listPreferences,
          requested: CACHE_PREFERENCES,
          titles: listTitles
        }
      ),
      check(
        'client-http-privacy',
        'Sends only the configured coarse preference or no specific preference',
        'security-and-privacy',
        privacy.every(({ observed }) => observed.length > 0)
          ? privacy.every(({ preference, observed }) =>
              observed.every(
                ({ preference: actual, lines }) =>
                  actual === preference &&
                  (preference === undefined
                    ? lines.length === 0 || isDeepStrictEqual(lines, ['*'])
                    : isDeepStrictEqual(lines, [preference]))
              )
            )
          : undefined,
        'expected fr without added detail for coarse and no canonical preference or HTTP language detail beyond "*" for omitted',
        'WARNING',
        { observations: privacy }
      )
    ];
  }
}
