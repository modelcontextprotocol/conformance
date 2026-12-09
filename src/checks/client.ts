import { ConformanceCheck, CheckStatus } from '../types';
import {
  LATEST_NEGOTIABLE_PROTOCOL_VERSION,
  NEGOTIABLE_PROTOCOL_VERSIONS,
  STATELESS_PROTOCOL_VERSIONS
} from '../connection/select';

export function createServerInfoCheck(serverInfo: {
  name: string;
  version: string;
}): ConformanceCheck {
  return {
    id: 'server-info',
    name: 'ServerInfo',
    description: 'Test server info returned to client',
    status: 'INFO',
    timestamp: new Date().toISOString(),
    specReferences: [
      {
        id: 'MCP-Lifecycle',
        url: 'https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle'
      }
    ],
    details: {
      serverName: serverInfo.name,
      serverVersion: serverInfo.version
    }
  };
}

export function createClientInitializationCheck(
  initializeRequest: any,
  expectedSpecVersion: string = LATEST_NEGOTIABLE_PROTOCOL_VERSION
): ConformanceCheck {
  const protocolVersionSent = initializeRequest?.protocolVersion;

  // What a client may offer is wider than what `initialize` can select: it
  // MUST send a version it supports, and that can be a stateless revision the
  // server then answers with a stateful one. Accept any version the suite
  // knows, or the custom expected version (for backward compatibility).
  const validVersions = [
    ...NEGOTIABLE_PROTOCOL_VERSIONS,
    ...STATELESS_PROTOCOL_VERSIONS,
    expectedSpecVersion
  ];
  const versionMatch = validVersions.includes(protocolVersionSent);

  const errors: string[] = [];
  if (!protocolVersionSent) errors.push('Protocol version not provided');
  if (!versionMatch)
    errors.push(
      `Version mismatch: expected ${expectedSpecVersion}, got ${protocolVersionSent}`
    );
  if (!initializeRequest?.clientInfo?.name) errors.push('Client name missing');
  if (!initializeRequest?.clientInfo?.version)
    errors.push('Client version missing');

  const status: CheckStatus = errors.length === 0 ? 'SUCCESS' : 'FAILURE';

  return {
    id: 'mcp-client-initialization',
    name: 'MCPClientInitialization',
    description: 'Validates that MCP client properly initializes with server',
    status,
    timestamp: new Date().toISOString(),
    specReferences: [
      {
        id: 'MCP-Lifecycle',
        url: 'https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle'
      }
    ],
    details: {
      protocolVersionSent,
      expectedSpecVersion,
      versionMatch,
      clientName: initializeRequest?.clientInfo?.name,
      clientVersion: initializeRequest?.clientInfo?.version
    },
    errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
    logs: errors.length > 0 ? errors : undefined
  };
}
