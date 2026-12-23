import type { ScenarioContext } from '../../mock-server';
import http from 'http';
import { Scenario, ScenarioUrls, ConformanceCheck } from '../../types';
import { negotiateProtocolVersion } from '../../connection/select';
import { clientChecks } from '../../checks/index';
import { untestableCheck } from '../untestable';

export class InitializeScenario implements Scenario {
  name = 'initialize';
  readonly source = {
    introducedIn: '2025-06-18',
    removedIn: '2026-07-28'
  } as const;
  description = 'Tests MCP client initialization handshake';

  private server: http.Server | null = null;
  private checks: ConformanceCheck[] = [];
  private port: number = 0;

  async start(_ctx: ScenarioContext): Promise<ScenarioUrls> {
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
    if (!this.checks.some((c) => c.id === 'mcp-client-initialization')) {
      return [
        ...this.checks,
        untestableCheck(
          'mcp-client-initialization',
          'MCPClientInitialization',
          'Validates that MCP client properly initializes with server',
          'Client did not send an initialize request',
          [
            {
              id: 'MCP-Lifecycle',
              url: 'https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle'
            }
          ]
        )
      ];
    }
    return this.checks;
  }

  private handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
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
          this.handleToolsList(request, res);
        } else if (
          request.method === 'notifications/initialized' ||
          request.id === undefined
        ) {
          // Per MCP spec 2025-11-25 section 2.1 (Sending Messages to the Server),
          // point 4: "If the input is a JSON-RPC response or notification ...
          // the server MUST return HTTP status code 202 Accepted with no body."
          res.writeHead(202);
          res.end();
        } else if (request.method === 'ping') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: request.id,
              result: {}
            })
          );
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: request.id,
              error: {
                code: -32601,
                message: `Method not found: ${request.method}`
              }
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

    // Echo back the client's version if negotiable, otherwise answer with
    // the newest version that has the handshake.
    const responseVersion = negotiateProtocolVersion(
      initializeRequest?.protocolVersion
    );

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
