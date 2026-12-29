import { EventSourceParserStream } from 'eventsource-parser/stream';
import {
  ConformanceCheck,
  SPEC_VERSION_TIMELINE,
  type SpecVersion
} from '../../types';
import { terminateSessionRaw } from '../../connection/sdk-client';

const DATE_VERSION_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const UNSUPPORTED_PROTOCOL_VERSION = '1999-01-01';
const PROBE_TIMEOUT_MS = 5000;

const KNOWN_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  '2024-11-05',
  ...SPEC_VERSION_TIMELINE
]);

const VERSION_NEGOTIATION_SPEC_REFERENCES = [
  {
    id: 'MCP-Version-Negotiation',
    url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#version-negotiation'
  }
];

interface JsonRpcResponse {
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

function tryParseJsonRpc(raw: string): JsonRpcResponse | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === 'object' &&
      ('result' in parsed || 'error' in parsed)
    ) {
      return parsed as JsonRpcResponse;
    }
  } catch {
    // Ignore non-JSON payloads (e.g., SSE priming events)
  }
  return null;
}

async function readFirstJsonRpcMessage(
  response: Response
): Promise<JsonRpcResponse | null> {
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    if (!response.body) return null;
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream())
      .getReader();
    try {
      while (true) {
        const next = await reader['read']();
        if (next.done) return null;
        if (!next.value?.data) continue;
        const msg = tryParseJsonRpc(next.value.data);
        if (msg) return msg;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  return tryParseJsonRpc(await response.text());
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

function makeCheck(
  id: 'server-version-echo' | 'server-version-negotiate',
  status: ConformanceCheck['status'],
  errorMessage?: string,
  details?: Record<string, unknown>
): ConformanceCheck {
  const isEcho = id === 'server-version-echo';
  return {
    id,
    name: isEcho ? 'ServerVersionEcho' : 'ServerVersionNegotiate',
    description: isEcho
      ? 'Server responds with the same protocolVersion when it supports the requested version'
      : 'Server responds with a supported protocolVersion when an unsupported version is requested',
    status,
    timestamp: new Date().toISOString(),
    errorMessage,
    specReferences: VERSION_NEGOTIATION_SPEC_REFERENCES,
    details
  };
}

function buildInitRequest(
  id: number,
  protocolVersion: string,
  clientName: string
): RequestInit {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: clientName, version: '1.0.0' }
      }
    }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
  };
}

async function checkVersionEcho(
  serverUrl: string,
  specVersion: SpecVersion,
  httpRequest: FetchFn
): Promise<ConformanceCheck> {
  let sessionId: string | null = null;
  try {
    const response = await httpRequest(
      serverUrl,
      buildInitRequest(2, specVersion, 'conformance-version-echo-test')
    );
    sessionId = response.headers.get('mcp-session-id');

    if (!response.ok) {
      await response.body?.cancel();
      return makeCheck(
        'server-version-echo',
        'FAILURE',
        `Initialize returned HTTP ${response.status} for supported version '${specVersion}'`,
        { requestedVersion: specVersion, httpStatus: response.status }
      );
    }

    const message = await readFirstJsonRpcMessage(response);
    if (message?.error) {
      return makeCheck(
        'server-version-echo',
        'FAILURE',
        `Server returned JSON-RPC error (${message.error.code ?? 'unknown'}): ${message.error.message ?? 'unknown error'}`,
        { requestedVersion: specVersion, error: message.error }
      );
    }

    const returnedVersion =
      typeof message?.result?.protocolVersion === 'string'
        ? message.result.protocolVersion
        : undefined;

    if (returnedVersion === specVersion) {
      return makeCheck('server-version-echo', 'SUCCESS', undefined, {
        requestedVersion: specVersion,
        returnedVersion
      });
    }

    return makeCheck(
      'server-version-echo',
      'FAILURE',
      returnedVersion
        ? `Requested protocolVersion '${specVersion}', but server responded with '${returnedVersion}'`
        : 'Initialize response did not include a string protocolVersion',
      { requestedVersion: specVersion, returnedVersion }
    );
  } catch (error) {
    return makeCheck(
      'server-version-echo',
      'FAILURE',
      `Failed to verify version echo: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    if (sessionId) {
      await terminateSessionRaw(serverUrl, sessionId, specVersion);
    }
  }
}

async function checkVersionNegotiate(
  serverUrl: string,
  specVersion: SpecVersion,
  httpRequest: FetchFn
): Promise<ConformanceCheck> {
  let sessionId: string | null = null;
  let cleanupVersion: string = specVersion;
  try {
    const response = await httpRequest(
      serverUrl,
      buildInitRequest(
        3,
        UNSUPPORTED_PROTOCOL_VERSION,
        'conformance-version-negotiate-test'
      )
    );
    sessionId = response.headers.get('mcp-session-id');

    if (!response.ok) {
      await response.body?.cancel();
      return makeCheck(
        'server-version-negotiate',
        'FAILURE',
        `Server rejected unsupported protocolVersion '${UNSUPPORTED_PROTOCOL_VERSION}' with HTTP ${response.status} instead of negotiating a supported version`,
        {
          requestedVersion: UNSUPPORTED_PROTOCOL_VERSION,
          httpStatus: response.status
        }
      );
    }

    const message = await readFirstJsonRpcMessage(response);
    if (message?.error) {
      return makeCheck(
        'server-version-negotiate',
        'FAILURE',
        `Server returned JSON-RPC error (${message.error.code ?? 'unknown'}) instead of negotiating a supported version: ${message.error.message ?? 'unknown error'}`,
        {
          requestedVersion: UNSUPPORTED_PROTOCOL_VERSION,
          error: message.error
        }
      );
    }

    const returnedVersion =
      typeof message?.result?.protocolVersion === 'string'
        ? message.result.protocolVersion
        : undefined;
    if (returnedVersion) {
      cleanupVersion = returnedVersion;
    }

    if (!returnedVersion) {
      return makeCheck(
        'server-version-negotiate',
        'FAILURE',
        'Initialize response did not include a string protocolVersion',
        { requestedVersion: UNSUPPORTED_PROTOCOL_VERSION }
      );
    }

    if (returnedVersion === UNSUPPORTED_PROTOCOL_VERSION) {
      return makeCheck(
        'server-version-negotiate',
        'FAILURE',
        `Server echoed unsupported protocolVersion '${UNSUPPORTED_PROTOCOL_VERSION}' instead of responding with a version it supports`,
        { requestedVersion: UNSUPPORTED_PROTOCOL_VERSION, returnedVersion }
      );
    }

    if (KNOWN_PROTOCOL_VERSIONS.has(returnedVersion)) {
      return makeCheck('server-version-negotiate', 'SUCCESS', undefined, {
        requestedVersion: UNSUPPORTED_PROTOCOL_VERSION,
        returnedVersion
      });
    }

    if (DATE_VERSION_REGEX.test(returnedVersion)) {
      return makeCheck(
        'server-version-negotiate',
        'WARNING',
        `Server negotiated unrecognized date-formatted protocolVersion '${returnedVersion}' (may be a newer spec revision not yet known to this harness)`,
        { requestedVersion: UNSUPPORTED_PROTOCOL_VERSION, returnedVersion }
      );
    }

    return makeCheck(
      'server-version-negotiate',
      'FAILURE',
      `Server returned invalid protocolVersion '${returnedVersion}' during version negotiation`,
      { requestedVersion: UNSUPPORTED_PROTOCOL_VERSION, returnedVersion }
    );
  } catch (error) {
    return makeCheck(
      'server-version-negotiate',
      'FAILURE',
      `Failed to verify version negotiation: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    if (sessionId) {
      await terminateSessionRaw(serverUrl, sessionId, cleanupVersion);
    }
  }
}

export async function runVersionNegotiationChecks(
  serverUrl: string,
  specVersion: SpecVersion,
  httpRequest: FetchFn
): Promise<ConformanceCheck[]> {
  return [
    await checkVersionEcho(serverUrl, specVersion, httpRequest),
    await checkVersionNegotiate(serverUrl, specVersion, httpRequest)
  ];
}
