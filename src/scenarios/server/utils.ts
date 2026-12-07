/**
 * Utilities test scenarios for MCP servers
 */

import {
  ClientScenario,
  ConformanceCheck,
  DRAFT_PROTOCOL_VERSION,
  specVersionAtLeast
} from '../../types';
import { isStateless, type RunContext } from '../../connection';
import type { CompleteResult, EmptyResult } from '../../spec-types/2025-06-18';

export class LoggingSetLevelScenario implements ClientScenario {
  name = 'logging-set-level';
  readonly source = {
    introducedIn: '2025-06-18',
    removedIn: DRAFT_PROTOCOL_VERSION
  } as const;
  description = `Test setting logging level.

**Server Implementation Requirements:**

**Endpoint**: \`logging/setLevel\`

**Requirements**:
- Accept log level setting
- Filter subsequent log notifications based on level
- Return empty object \`{}\`

**Log Levels** (in order of severity):
- \`debug\`
- \`info\`
- \`notice\`
- \`warning\`
- \`error\`
- \`critical\`
- \`alert\`
- \`emergency\``;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];

    try {
      const conn = await ctx.connect();

      // Send logging/setLevel request
      const result = await conn.request<EmptyResult>('logging/setLevel', {
        level: 'info'
      });

      // Validate response (should return empty object {})
      const errors: string[] = [];
      if (result && Object.keys(result).length > 0) {
        errors.push('Expected empty object {} response');
      }

      checks.push({
        id: 'logging-set-level',
        name: 'LoggingSetLevel',
        description: 'Server accepts logging level setting',
        status: errors.length === 0 ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
        specReferences: [
          {
            id: 'MCP-Logging',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/utilities/logging'
          }
        ],
        details: {
          result
        }
      });

      await conn.close();
    } catch (error) {
      checks.push({
        id: 'logging-set-level',
        name: 'LoggingSetLevel',
        description: 'Server accepts logging level setting',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: `Failed: ${error instanceof Error ? error.message : String(error)}`,
        specReferences: [
          {
            id: 'MCP-Logging',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/utilities/logging'
          }
        ]
      });
    }

    return checks;
  }
}

export class PingScenario implements ClientScenario {
  name = 'ping';
  readonly source = {
    introducedIn: '2025-06-18',
    removedIn: DRAFT_PROTOCOL_VERSION
  } as const;
  description = `Test ping utility for connection health check.

**Server Implementation Requirements:**

**Endpoint**: \`ping\`

**Requirements**:
- Accept ping request with no parameters
- Respond promptly with empty object \`{}\`

**Request Format**:

\`\`\`json
{
  "jsonrpc": "2.0",
  "id": "123",
  "method": "ping"
}
\`\`\`

**Response Format**:

\`\`\`json
{
  "jsonrpc": "2.0",
  "id": "123",
  "result": {}
}
\`\`\`

**Implementation Note**: The ping utility allows either party to verify that their counterpart is still responsive and the connection is alive.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];

    try {
      const conn = await ctx.connect();

      // Send ping request
      const result = await conn.request<EmptyResult>('ping');

      // Validate response (should return empty object {})
      const errors: string[] = [];
      if (result && Object.keys(result).length > 0) {
        errors.push('Expected empty object {} response');
      }

      checks.push({
        id: 'ping',
        name: 'Ping',
        description: 'Server responds to ping requests',
        status: errors.length === 0 ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
        specReferences: [
          {
            id: 'MCP-Ping',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/basic/utilities/ping'
          }
        ],
        details: {
          result
        }
      });

      await conn.close();
    } catch (error) {
      checks.push({
        id: 'ping',
        name: 'Ping',
        description: 'Server responds to ping requests',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: `Failed: ${error instanceof Error ? error.message : String(error)}`,
        specReferences: [
          {
            id: 'MCP-Ping',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/basic/utilities/ping'
          }
        ]
      });
    }

    return checks;
  }
}

export class CompletionCompleteScenario implements ClientScenario {
  name = 'completion-complete';
  readonly source = { introducedIn: '2025-06-18' } as const;
  description = `Test completion endpoint.

**Server Implementation Requirements:**

**Endpoint**: \`completion/complete\`

**Requirements**:
- Accept completion requests for prompt or resource template arguments
- Provide contextual suggestions based on partial input
- Return array of completion values ranked by relevance

**Request Format**:

\`\`\`json
{
  "method": "completion/complete",
  "params": {
    "ref": {
      "type": "ref/prompt",
      "name": "test_prompt_with_arguments"
    },
    "argument": {
      "name": "arg1",
      "value": "par"
    }
  }
}
\`\`\`

**Response Format**:

\`\`\`json
{
  "completion": {
    "values": ["paris", "park", "party"],
    "total": 150,
    "hasMore": false
  }
}
\`\`\`

**Implementation Note**: For conformance testing, completion support can be minimal or return empty arrays. The capability just needs to be declared and the endpoint must respond correctly.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];

    try {
      const conn = await ctx.connect();

      // Send completion/complete request
      const result = await conn.request<CompleteResult>('completion/complete', {
        ref: {
          type: 'ref/prompt',
          name: 'test_prompt_with_arguments'
        },
        argument: {
          name: 'arg1',
          value: 'test'
        }
      });

      // Validate response structure
      const errors: string[] = [];
      if (!result.completion) {
        errors.push('Missing completion field');
      } else {
        if (!result.completion.values)
          errors.push('Missing values array in completion');
        if (!Array.isArray(result.completion.values))
          errors.push('completion.values is not an array');
      }

      // With --force on older versions, only check the completion response.
      if (
        errors.length === 0 &&
        specVersionAtLeast(ctx.specVersion, this.source.introducedIn)
      ) {
        const discovery = await conn.discover();
        const capabilities = discovery.capabilities as
          | Record<string, unknown>
          | undefined;
        if (!capabilities?.completions) {
          const method = isStateless(ctx) ? 'server/discover' : 'initialize';
          errors.push(`Missing capabilities.completions in ${method}`);
        }
      }

      checks.push({
        id: 'completion-complete',
        name: 'CompletionComplete',
        description: 'Server responds to completion requests',
        status: errors.length === 0 ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
        specReferences: [
          {
            id: 'MCP-Completion',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/utilities/completion'
          }
        ],
        details: {
          result
        }
      });

      await conn.close();
    } catch (error) {
      checks.push({
        id: 'completion-complete',
        name: 'CompletionComplete',
        description: 'Server responds to completion requests',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: `Failed: ${error instanceof Error ? error.message : String(error)}`,
        specReferences: [
          {
            id: 'MCP-Completion',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/utilities/completion'
          }
        ]
      });
    }

    return checks;
  }
}
