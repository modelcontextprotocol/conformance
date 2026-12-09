/**
 * Results for the hand-rolled SEP-2640 client-scenario mocks, shaped like a
 * conformant server's so a strict client is graded on its skills behaviour
 * rather than turned away by the harness.
 */

import { negotiateProtocolVersion } from '../../../connection/select.js';
import { withRequiredResultFields } from '../../../mock-server/index.js';

/**
 * `ListSkillsResult` is cacheable like `resources/list`, but `skills/list` is
 * an extension method and not in the shared cacheable set, so the caching
 * members are stamped here.
 */
export function skillsListResult(skills: object[]): object {
  return { resultType: 'complete', ttlMs: 0, cacheScope: 'private', skills };
}

export function readResult(uri: unknown, text: string): unknown {
  return withRequiredResultFields('resources/read', {
    contents: [{ uri, mimeType: 'text/markdown', text }]
  });
}

/**
 * The `initialize` result at the version the client asked for, when that
 * version has the handshake, and otherwise at the newest one that does. The
 * extension has no 2026-07-28 dependency, so a reply fixed at the run's
 * version would turn a correct stateful client (one that asked for an older
 * negotiable version) away before it ever lists; and a stateless version is
 * never the answer to `initialize`, whatever the run targets.
 */
export function initializeResult(
  name: string,
  request: { params?: { protocolVersion?: unknown } },
  capabilities: object
): object {
  return {
    resultType: 'complete',
    protocolVersion: negotiateProtocolVersion(request.params?.protocolVersion),
    serverInfo: { name: `${name}-server`, version: '1.0.0' },
    capabilities
  };
}
