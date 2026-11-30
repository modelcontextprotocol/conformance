import type { ScenarioContext } from '../../mock-server';
import http from 'http';
import {
  Scenario,
  ScenarioUrls,
  ConformanceCheck,
  LATEST_SPEC_VERSION,
  NEGOTIABLE_PROTOCOL_VERSIONS,
  DRAFT_PROTOCOL_VERSION
} from '../../types';
import { clientChecks } from '../../checks/index';
import { untestableCheck } from '../untestable';

const PROTOCOL_VERSION_HEADER_SPEC_REFS = [
  {
    id: 'MCP-Protocol-Version-Header',
    url: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#protocol-version-header'
  }
];

interface PostInitRequestRecord {
  httpMethod: string;
  rpcMethod?: string;
  headerValue: string | undefined;
}

export class InitializeScenario implements Scenario {
  name = 'initialize';
  readonly source = {
    introducedIn: '2025-06-18',
    removedIn: DRAFT_PROTOCOL_VERSION
  } as const;
  description =
    'Tests MCP client initialization handshake and MCP-Protocol-Version header on subsequent HTTP requests';

  private server: http.Server | null = null;
  private checks: ConformanceCheck[] = [];
  private negotiatedVersion: string | null = null;
  private postInitRequests: PostInitRequestRecord[] = [];
  private port: number = 0;

  async start(_ctx: ScenarioContext): Promise<ScenarioUrls> {
    this.checks = [];
    this.negotiatedVersion = null;
    this.postInitRequests = [];

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this.handleRequest(req, res);
      });

      this.server.on('error', reject);

      this.server.listen(0, () => {
        const address = this.server!.address();
        if (address && typeof address === 'object') {
          this.port = address.port;
          resolve({
            serverUrl: `http://localhost:${this.port}`
          });
        } else {
          reject(new Error('Failed to get server address'));
        }
      });
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.server) {
        this.server.close((err) => {
          if (err) {
            reject(err);
          } else {
            this.server = null;
            resolve();
          }
        });
      } else {
        resolve();
      }
    });
  }

  getChecks(): ConformanceCheck[] {
    if (!this.negotiatedVersion) {
      return [...this.checks];
    }

    return [...this.checks, this.buildProtocolVersionHeaderCheck()];
  }

  private buildProtocolVersionHeaderCheck(): ConformanceCheck {
    const expectedVersion = this.negotiatedVersion!;

    if (this.postInitRequests.length === 0) {
      return untestableCheck(
        'http-protocol-version-header',
        'HttpProtocolVersionHeader',
        'Client includes MCP-Protocol-Version HTTP header on all subsequent requests after initialization',
        'no subsequent HTTP requests were received after initialize',
        PROTOCOL_VERSION_HEADER_SPEC_REFS,
        'FAILURE'
      );
    }

    const violations: string[] = [];
    for (const record of this.postInitRequests) {
      const label = record.rpcMethod
        ? `${record.httpMethod} ${record.rpcMethod}`
        : record.httpMethod;
      if (!record.headerValue) {
        violations.push(`${label}: missing MCP-Protocol-Version header`);
      } else if (record.headerValue !== expectedVersion) {
        violations.push(
          `${label}: expected '${expectedVersion}', got '${record.headerValue}'`
        );
      }
    }

    return {
      id: 'http-protocol-version-header',
      name: 'HttpProtocolVersionHeader',
      description:
        'Client includes MCP-Protocol-Version HTTP header on all subsequent requests after initialization',
      status: violations.length === 0 ? 'SUCCESS' : 'FAILURE',
      timestamp: new Date().toISOString(),
      errorMessage: violations.length > 0 ? violations.join('; ') : undefined,
      specReferences: PROTOCOL_VERSION_HEADER_SPEC_REFS,
      details: {
        expectedVersion,
        checkedRequests: this.postInitRequests.length,
        ...(violations.length > 0 ? { violations } : {})
      }
    };
  }

  private recordPostInitHeader(
    req: http.IncomingMessage,
    rpcMethod?: string
  ): void {
    if (!this.negotiatedVersion) return;
    const rawHeader = req.headers['mcp-protocol-version'];
    const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    this.postInitRequests.push({
      httpMethod: req.method ?? 'POST',
      rpcMethod,
      headerValue
    });
  }

  private handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    if (req.method === 'GET' || req.method === 'DELETE') {
      this.recordPostInitHeader(req);
      res.writeHead(405);
      res.end();
      return;
    }

    let body = '';

    req.on('data', (chunk) => {
      body += chunk.toString();
    });

    req.on('end', () => {
      try {
        const request = JSON.parse(body);

        if (request.method === 'initialize') {
          this.handleInitialize(request, res);
        } else if (request.method === 'tools/list') {
          this.recordPostInitHeader(req, request.method);
          this.handleToolsList(request, res);
        } else if (request.method === 'notifications/initialized') {
          this.recordPostInitHeader(req, request.method);
          // Per MCP spec 2025-11-25 section 2.1 (Sending Messages to the Server),
          // point 4: "If the input is a JSON-RPC response or notification ...
          // the server MUST return HTTP status code 202 Accepted with no body."
          res.writeHead(202);
          res.end();
        } else {
          this.recordPostInitHeader(
            req,
            typeof request.method === 'string' ? request.method : undefined
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: request.id,
              result: {}
            })
          );
        }
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32700,
              message: `Parse error ${error}`
            }
          })
        );
      }
    });
  }

  private handleInitialize(request: any, res: http.ServerResponse): void {
    const initializeRequest = request.params;

    const check =
      clientChecks.createClientInitializationCheck(initializeRequest);
    this.checks.push(check);

    const serverInfo = {
      name: 'test-server',
      version: '1.0.0'
    };

    this.checks.push(clientChecks.createServerInfoCheck(serverInfo));

    // Echo back client's version if valid, otherwise use latest
    const clientVersion = initializeRequest?.protocolVersion;
    const responseVersion = NEGOTIABLE_PROTOCOL_VERSIONS.includes(clientVersion)
      ? clientVersion
      : LATEST_SPEC_VERSION;

    this.negotiatedVersion = responseVersion;

    const response = {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        protocolVersion: responseVersion,
        serverInfo,
        capabilities: {}
      }
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  }

  private handleToolsList(request: any, res: http.ServerResponse): void {
    const response = {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        tools: []
      }
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  }
}
