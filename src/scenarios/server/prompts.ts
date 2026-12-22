/**
 * Prompts test scenarios for MCP servers
 */

import { ClientScenario, ConformanceCheck } from '../../types';
import { JsonRpcError, type RunContext } from '../../connection';
import type {
  ListPromptsResult,
  GetPromptResult
} from '../../spec-types/2025-06-18';

export class PromptsListScenario implements ClientScenario {
  name = 'prompts-list';
  readonly source = { introducedIn: '2025-06-18' } as const;
  description = `Test listing available prompts.

**Server Implementation Requirements:**

**Endpoint**: \`prompts/list\`

**Requirements**:
- Return array of all available prompts
- Each prompt MUST have:
  - \`name\` (string)
  - \`description\` (string)
  - \`arguments\` (array, optional) - list of required arguments`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];

    try {
      const conn = await ctx.connect();

      const result = await conn.request<ListPromptsResult>('prompts/list');

      // Validate response structure
      const errors: string[] = [];
      if (!result.prompts) {
        errors.push('Missing prompts array');
      } else {
        if (!Array.isArray(result.prompts)) {
          errors.push('prompts is not an array');
        }

        result.prompts.forEach((prompt, index) => {
          if (!prompt.name) errors.push(`Prompt ${index}: missing name`);
          if (!prompt.description)
            errors.push(`Prompt ${index}: missing description`);
        });
      }

      checks.push({
        id: 'prompts-list',
        name: 'PromptsList',
        description: 'Server lists available prompts with valid structure',
        status: errors.length === 0 ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
        specReferences: [
          {
            id: 'MCP-Prompts-List',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#listing-prompts'
          }
        ],
        details: {
          promptCount: result.prompts?.length || 0,
          prompts: result.prompts?.map((p) => p.name)
        }
      });

      await conn.close();
    } catch (error) {
      checks.push({
        id: 'prompts-list',
        name: 'PromptsList',
        description: 'Server lists available prompts with valid structure',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: `Failed: ${error instanceof Error ? error.message : String(error)}`,
        specReferences: [
          {
            id: 'MCP-Prompts-List',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#listing-prompts'
          }
        ]
      });
    }

    return checks;
  }
}

export class PromptsGetSimpleScenario implements ClientScenario {
  name = 'prompts-get-simple';
  readonly source = { introducedIn: '2025-06-18' } as const;
  description = `Test getting a simple prompt without arguments.

**Server Implementation Requirements:**

Implement a prompt named \`test_simple_prompt\` with no arguments that returns:

\`\`\`json
{
  "messages": [
    {
      "role": "user",
      "content": {
        "type": "text",
        "text": "This is a simple prompt for testing."
      }
    }
  ]
}
\`\`\``;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];

    try {
      const conn = await ctx.connect();

      const result = await conn.request<GetPromptResult>('prompts/get', {
        name: 'test_simple_prompt'
      });

      // Validate response
      const errors: string[] = [];
      if (!result.messages) errors.push('Missing messages array');
      if (!Array.isArray(result.messages))
        errors.push('messages is not an array');
      if (result.messages.length === 0) errors.push('messages array is empty');

      result.messages.forEach((message: any, index: number) => {
        if (!message.role) errors.push(`Message ${index}: missing role`);
        if (!message.content) errors.push(`Message ${index}: missing content`);
      });

      checks.push({
        id: 'prompts-get-simple',
        name: 'PromptsGetSimple',
        description: 'Get simple prompt successfully',
        status: errors.length === 0 ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
        specReferences: [
          {
            id: 'MCP-Prompts-Get',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#getting-prompts'
          }
        ],
        details: {
          messageCount: result.messages?.length || 0
        }
      });

      await conn.close();
    } catch (error) {
      checks.push({
        id: 'prompts-get-simple',
        name: 'PromptsGetSimple',
        description: 'Get simple prompt successfully',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: `Failed: ${error instanceof Error ? error.message : String(error)}`,
        specReferences: [
          {
            id: 'MCP-Prompts-Get',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#getting-prompts'
          }
        ]
      });
    }

    return checks;
  }
}

export class PromptsGetWithArgsScenario implements ClientScenario {
  name = 'prompts-get-with-args';
  readonly source = { introducedIn: '2025-06-18' } as const;
  description = `Test parameterized prompt.

**Server Implementation Requirements:**

Implement a prompt named \`test_prompt_with_arguments\` with arguments:
- \`arg1\` (string, required) - First test argument
- \`arg2\` (string, required) - Second test argument

Returns (with args \`{arg1: "hello", arg2: "world"}\`):

\`\`\`json
{
  "messages": [
    {
      "role": "user",
      "content": {
        "type": "text",
        "text": "Prompt with arguments: arg1='hello', arg2='world'"
      }
    }
  ]
}
\`\`\``;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];

    try {
      const conn = await ctx.connect();

      const result = await conn.request<GetPromptResult>('prompts/get', {
        name: 'test_prompt_with_arguments',
        arguments: {
          arg1: 'testValue1',
          arg2: 'testValue2'
        }
      });

      // Validate response
      const errors: string[] = [];
      if (!result.messages) errors.push('Missing messages array');
      if (result.messages.length === 0) errors.push('messages array is empty');

      // Check if arguments were substituted
      const messageText = JSON.stringify(result.messages);
      if (!messageText.includes('testValue1')) {
        errors.push('arg1 not substituted in prompt');
      }
      if (!messageText.includes('testValue2')) {
        errors.push('arg2 not substituted in prompt');
      }

      checks.push({
        id: 'prompts-get-with-args',
        name: 'PromptsGetWithArgs',
        description: 'Get parameterized prompt with argument substitution',
        status: errors.length === 0 ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
        specReferences: [
          {
            id: 'MCP-Prompts-Get',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#getting-prompts'
          }
        ],
        details: {
          messageCount: result.messages?.length || 0,
          messages: result.messages
        }
      });

      await conn.close();
    } catch (error) {
      checks.push({
        id: 'prompts-get-with-args',
        name: 'PromptsGetWithArgs',
        description: 'Get parameterized prompt with argument substitution',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: `Failed: ${error instanceof Error ? error.message : String(error)}`,
        specReferences: [
          {
            id: 'MCP-Prompts-Get',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#getting-prompts'
          }
        ]
      });
    }

    return checks;
  }
}

export class PromptsGetEmbeddedResourceScenario implements ClientScenario {
  name = 'prompts-get-embedded-resource';
  readonly source = { introducedIn: '2025-06-18' } as const;
  description = `Test prompt with embedded resource content.

**Server Implementation Requirements:**

Implement a prompt named \`test_prompt_with_embedded_resource\` with argument:
- \`resourceUri\` (string, required) - URI of the resource to embed

Returns:

\`\`\`json
{
  "messages": [
    {
      "role": "user",
      "content": {
        "type": "resource",
        "resource": {
          "uri": "<resourceUri from arguments>",
          "mimeType": "text/plain",
          "text": "Embedded resource content for testing."
        }
      }
    },
    {
      "role": "user",
      "content": {
        "type": "text",
        "text": "Please process the embedded resource above."
      }
    }
  ]
}
\`\`\``;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];

    try {
      const conn = await ctx.connect();

      const result = await conn.request<GetPromptResult>('prompts/get', {
        name: 'test_prompt_with_embedded_resource',
        arguments: {
          resourceUri: 'test://example-resource'
        }
      });

      // Validate response
      const errors: string[] = [];
      if (!result.messages) errors.push('Missing messages array');

      // Look for resource content
      const hasResourceContent = result.messages.some(
        (msg: any) =>
          msg.content?.type === 'resource' ||
          msg.content?.resource !== undefined
      );

      if (!hasResourceContent) {
        errors.push('No embedded resource found in prompt');
      }

      checks.push({
        id: 'prompts-get-embedded-resource',
        name: 'PromptsGetEmbeddedResource',
        description: 'Get prompt with embedded resource',
        status: errors.length === 0 ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
        specReferences: [
          {
            id: 'MCP-Prompts-Embedded-Resources',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#embedded-resources'
          }
        ],
        details: {
          messageCount: result.messages?.length || 0,
          messages: result.messages
        }
      });

      await conn.close();
    } catch (error) {
      checks.push({
        id: 'prompts-get-embedded-resource',
        name: 'PromptsGetEmbeddedResource',
        description: 'Get prompt with embedded resource',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: `Failed: ${error instanceof Error ? error.message : String(error)}`,
        specReferences: [
          {
            id: 'MCP-Prompts-Embedded-Resources',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#embedded-resources'
          }
        ]
      });
    }

    return checks;
  }
}

export class PromptsGetWithImageScenario implements ClientScenario {
  name = 'prompts-get-with-image';
  readonly source = { introducedIn: '2025-06-18' } as const;
  description = `Test prompt with image content.

**Server Implementation Requirements:**

Implement a prompt named \`test_prompt_with_image\` with no arguments that returns:

\`\`\`json
{
  "messages": [
    {
      "role": "user",
      "content": {
        "type": "image",
        "data": "<base64-encoded-png>",
        "mimeType": "image/png"
      }
    },
    {
      "role": "user",
      "content": {
        "type": "text",
        "text": "Please analyze the image above."
      }
    }
  ]
}
\`\`\``;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];

    try {
      const conn = await ctx.connect();

      const result = await conn.request<GetPromptResult>('prompts/get', {
        name: 'test_prompt_with_image'
      });

      // Validate response
      const errors: string[] = [];
      if (!result.messages) errors.push('Missing messages array');

      // Look for image content
      const hasImageContent = result.messages.some(
        (msg: any) =>
          msg.content?.type === 'image' &&
          msg.content?.data &&
          msg.content?.mimeType
      );

      if (!hasImageContent) {
        errors.push('No image content found in prompt');
      }

      checks.push({
        id: 'prompts-get-with-image',
        name: 'PromptsGetWithImage',
        description: 'Get prompt with image content',
        status: errors.length === 0 ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: errors.length > 0 ? errors.join('; ') : undefined,
        specReferences: [
          {
            id: 'MCP-Prompts-Image',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#image-content'
          }
        ],
        details: {
          messageCount: result.messages?.length || 0
        }
      });

      await conn.close();
    } catch (error) {
      checks.push({
        id: 'prompts-get-with-image',
        name: 'PromptsGetWithImage',
        description: 'Get prompt with image content',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: `Failed: ${error instanceof Error ? error.message : String(error)}`,
        specReferences: [
          {
            id: 'MCP-Prompts-Image',
            url: 'https://modelcontextprotocol.io/specification/2025-06-18/server/prompts#image-content'
          }
        ]
      });
    }

    return checks;
  }
}

export class PromptsGetErrorsScenario implements ClientScenario {
  name = 'prompts-get-errors';
  readonly source = { introducedIn: '2025-11-25' } as const;
  description = `Test error codes returned by \`prompts/get\` for invalid prompt names and missing required arguments.

**Server Implementation Requirements:**

**Endpoint**: \`prompts/get\`

Per the MCP prompts specification, servers **SHOULD** return standard JSON-RPC error code \`-32602\` (Invalid params) for:
- An invalid (unknown) prompt name
- Missing required arguments on \`test_prompt_with_arguments\` (requires \`arg1\` and \`arg2\`)

This scenario reuses the existing \`test_prompt_with_arguments\` fixture prompt.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    const checks: ConformanceCheck[] = [];
    const specReferences = [
      {
        id: 'MCP-Prompts-Error-Handling',
        url: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#error-handling'
      }
    ];

    let conn;
    try {
      conn = await ctx.connect();
    } catch (error) {
      const msg = `Failed to connect: ${error instanceof Error ? error.message : String(error)}`;
      checks.push({
        id: 'prompts-get-invalid-name',
        name: 'PromptsGetInvalidName',
        description:
          'Server returns -32602 (Invalid params) for an unknown prompt name (SHOULD)',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: msg,
        specReferences
      });
      checks.push({
        id: 'prompts-get-missing-argument',
        name: 'PromptsGetMissingArgument',
        description:
          'Server returns -32602 (Invalid params) for a missing required prompt argument (SHOULD)',
        status: 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: msg,
        specReferences
      });
      return checks;
    }

    try {
      // Check 1: unknown prompt name SHOULD return -32602
      const unknownName = 'nonexistent-prompt-for-conformance-testing';
      let invalidNameResult: GetPromptResult | undefined;
      let invalidNameError: unknown;
      try {
        invalidNameResult = await conn.request<GetPromptResult>('prompts/get', {
          name: unknownName
        });
      } catch (error) {
        invalidNameError = error;
      }

      const invalidNameRpcError =
        invalidNameError instanceof JsonRpcError ? invalidNameError : undefined;
      let invalidNameMessage: string | undefined;
      if (invalidNameResult !== undefined) {
        invalidNameMessage =
          'Server returned a result instead of a -32602 error for an unknown prompt name. This is a SHOULD requirement.';
      } else if (invalidNameRpcError === undefined) {
        invalidNameMessage = `Expected JSON-RPC error -32602, got: ${invalidNameError instanceof Error ? invalidNameError.message : String(invalidNameError)}`;
      } else if (invalidNameRpcError.code !== -32602) {
        invalidNameMessage = `Expected error code -32602 (Invalid params), got ${invalidNameRpcError.code}. This is a SHOULD requirement.`;
      }

      checks.push({
        id: 'prompts-get-invalid-name',
        name: 'PromptsGetInvalidName',
        description:
          'Server returns -32602 (Invalid params) for an unknown prompt name (SHOULD)',
        status: invalidNameMessage === undefined ? 'SUCCESS' : 'WARNING',
        timestamp: new Date().toISOString(),
        errorMessage: invalidNameMessage,
        specReferences,
        details: {
          requestedName: unknownName,
          receivedErrorCode: invalidNameRpcError?.code,
          receivedResult: invalidNameResult !== undefined
        }
      });

      // Check 2: missing required argument (arg2) SHOULD return -32602
      let missingArgResult: GetPromptResult | undefined;
      let missingArgError: unknown;
      try {
        missingArgResult = await conn.request<GetPromptResult>('prompts/get', {
          name: 'test_prompt_with_arguments',
          arguments: {
            arg1: 'testValue1'
          }
        });
      } catch (error) {
        missingArgError = error;
      }

      const missingArgRpcError =
        missingArgError instanceof JsonRpcError ? missingArgError : undefined;
      let missingArgMessage: string | undefined;
      if (missingArgResult !== undefined) {
        missingArgMessage =
          'Server returned a result instead of a -32602 error when required argument arg2 was omitted. This is a SHOULD requirement.';
      } else if (missingArgRpcError === undefined) {
        missingArgMessage = `Expected JSON-RPC error -32602, got: ${missingArgError instanceof Error ? missingArgError.message : String(missingArgError)}`;
      } else if (missingArgRpcError.code !== -32602) {
        missingArgMessage = `Expected error code -32602 (Invalid params), got ${missingArgRpcError.code}. This is a SHOULD requirement.`;
      }

      checks.push({
        id: 'prompts-get-missing-argument',
        name: 'PromptsGetMissingArgument',
        description:
          'Server returns -32602 (Invalid params) for a missing required prompt argument (SHOULD)',
        status: missingArgMessage === undefined ? 'SUCCESS' : 'WARNING',
        timestamp: new Date().toISOString(),
        errorMessage: missingArgMessage,
        specReferences,
        details: {
          promptName: 'test_prompt_with_arguments',
          omittedArgument: 'arg2',
          receivedErrorCode: missingArgRpcError?.code,
          receivedResult: missingArgResult !== undefined
        }
      });
    } finally {
      await conn.close();
    }

    return checks;
  }
}
