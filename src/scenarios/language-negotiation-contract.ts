import type { ConformanceCheck } from '../types';
import { untestableCheck } from './untestable';

export const ACCEPT_LANGUAGE = 'io.modelcontextprotocol/acceptLanguage';
export const CONTENT_LANGUAGE = 'io.modelcontextprotocol/contentLanguage';
export const DEPLOY_TOOL = 'deploy_release';
export const DOCUMENT_TOOL = 'sep_2792_document';
export const ERROR_TOOL = 'sep_2792_error';
export const REPORT_TOOL = 'sep_2792_report';
export const RESPONSE_TOOL = 'sep_2792_response';

export const EXACT_PREFERENCE = 'en-US,en;q=0.9';
export const DISTINCT_PREFERENCE = 'en-US, en;q=0.9';
export const MALFORMED_PREFERENCE = 'fr;q=2';
export const DISTINCT_MALFORMED_PREFERENCE = 'fr;q=3';
export const CACHE_PREFERENCES = [
  EXACT_PREFERENCE,
  EXACT_PREFERENCE,
  DISTINCT_PREFERENCE,
  'fr',
  MALFORMED_PREFERENCE,
  DISTINCT_MALFORMED_PREFERENCE,
  undefined,
  MALFORMED_PREFERENCE,
  'fr'
] as const;
export const RESPONSE_PHASES = {
  matched: EXACT_PREFERENCE,
  conflicting: EXACT_PREFERENCE,
  duplicated: EXACT_PREFERENCE,
  conflictingInvalidMetadata: 'fr',
  missingMirror: 'fr',
  missingMetadata: 'fr',
  invalidMetadata: 'fr',
  coarse: 'fr',
  omitted: undefined
} as const;
export type ResponsePhase = keyof typeof RESPONSE_PHASES;
export type ResponseOutcome =
  | 'accepted'
  | 'accepted-without-language'
  | 'malformed-language';

export const SEP_2792 =
  'https://github.com/modelcontextprotocol/modelcontextprotocol/blob/9386b3bf67c3f751043ecd82b22e981106deeae6/seps/2792-i18n-language-negotiation.md';

export const COPY = {
  en: {
    title: 'Deploy release',
    description: 'Deploys a release after localized operator approval',
    question: 'Deploy the release to production?',
    approvalTitle: 'Approve deployment',
    approvalDescription: 'Approve this production release',
    progress: 'Preparing the deployment',
    errorDetail: 'Deployment unavailable'
  },
  fr: {
    title: 'Déployer la version',
    description:
      'Déploie une version après approbation localisée de l’opérateur',
    question: 'Déployer la version vers production ?',
    approvalTitle: 'Approuver le déploiement',
    approvalDescription: 'Approuver cette version de production',
    progress: 'Préparation du déploiement',
    errorDetail: 'Déploiement indisponible'
  },
  de: {
    title: 'Release bereitstellen',
    description: 'Stellt ein Release nach lokalisierter Freigabe bereit',
    question: 'Release in production bereitstellen?',
    approvalTitle: 'Bereitstellung freigeben',
    approvalDescription: 'Dieses Produktionsrelease freigeben',
    progress: 'Bereitstellung wird vorbereitet',
    errorDetail: 'Bereitstellung nicht verfügbar'
  }
} as const;

export type Language = keyof typeof COPY;

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function metadata(value: unknown, key: string): unknown {
  return record(record(value)?._meta)?.[key];
}

export function languageCheck(
  slug: string,
  description: string,
  section: string,
  status: ConformanceCheck['status'],
  reason?: string,
  details?: Record<string, unknown>
): ConformanceCheck {
  return {
    id: `sep-2792-${slug}`,
    name: description,
    description,
    status,
    errorMessage: reason,
    details,
    specReferences: [{ id: 'SEP-2792', url: `${SEP_2792}#${section}` }],
    timestamp: new Date().toISOString()
  };
}

export function missingLanguageCheck(
  slug: string,
  description: string,
  section: string,
  reason: string,
  severity: 'FAILURE' | 'WARNING' = 'FAILURE'
): ConformanceCheck {
  return untestableCheck(
    `sep-2792-${slug}`,
    description,
    description,
    reason,
    [{ id: 'SEP-2792', url: `${SEP_2792}#${section}` }],
    severity
  );
}
