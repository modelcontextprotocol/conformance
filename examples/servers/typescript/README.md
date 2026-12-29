# MCP Conformance Test Server

A reference implementation of an MCP server that implements all features required for conformance testing.

## Features

This server implements:

### Tools

- `test_simple_text` - Returns simple text content
- `test_image_content` - Returns image content (base64 PNG)
- `test_audio_content` - Returns audio content (base64 WAV)
- `test_embedded_resource` - Returns embedded resource
- `test_multiple_content_types` - Returns mixed content types
- `test_tool_with_logging` - Emits log messages during execution
- `test_tool_with_progress` - Reports progress notifications
- `test_error_handling` - Returns error response
- `test_sampling` - Requests LLM completion from client
- `test_elicitation` - Requests user input from client
- `test_dynamic_tool` - Dynamically added/removed tool

### Resources

- `test://static-text` - Static text resource
- `test://static-binary` - Static binary resource (image)
- `test://template/{id}/data` - Resource template with parameter
- `test://watched-resource` - Subscribable resource with updates

### Prompts

- `test_simple_prompt` - Simple prompt without arguments
- `test_prompt_with_arguments(arg1, arg2)` - Parameterized prompt
- `test_prompt_with_embedded_resource(resourceUri)` - Prompt with embedded resource
- `test_prompt_with_image` - Prompt with image content

### Other Capabilities

- Logging at all levels (debug, info, notice, warning, error, critical, alert, emergency)
- Completion support for prompt and resource arguments
- List changed notifications for tools, resources, and prompts
- Resource subscription and update notifications

## Installation

```bash
npm install
```

## Running the Server

```bash
npm start
```

The server will start on `http://localhost:3000` (or the port specified in `PORT` environment variable).

## SEP-2792 draft fixture

Start the everything-server and point the scenario at its dedicated fixture endpoint:

```bash
node dist/index.js server --url http://localhost:3000/sep-2792/mcp --scenario language-negotiation-server --spec-version draft
```

For another server implementation, use English (`en`) as the default and also
serve `fr` and `de`. The [fixture strings and tool names](../../../src/scenarios/language-negotiation-contract.ts)
are shared with the scenario. Serve cacheable JSON `tools/list` responses,
accepting a canonical preference even without `Accept-Language`. If the
header is absent and the shared cache cannot see the preference, make the
localized response private.

`deploy_release` with `environment: "production"` and a progress token must
send progress and a form elicitation under `inputRequests.approval` (boolean
`approve`) over the request's SSE stream. A stream-wide `Content-Language`
header is optional; if sent, it must agree with the per-message language
reports. `sep_2792_document` returns the text
`edition:<language>` for an explicit `language` argument; `sep_2792_error`
returns a JSON-RPC error with localized `error.data.detail` and canonical
language metadata. The error code and top-level message stay unchanged.

The client counterpart runs with `client --scenario language-negotiation-client
--spec-version draft`. Its [fixture driver](../../clients/typescript/sep-2792-fixture.ts)
defines the request sequence and the follow-up report for observable cache and
response-language outcomes. The cache sequence includes distinct malformed
preference strings and omission; caching is optional, but every cache hit must
match the exact supplied preference. Report `accepted-without-language` for a
usable result with no interpreted language, including if only the header is
present or agreeing mirrors contain malformed values. Reject conflicts before
interpreting language metadata. An implicit HTTP `Accept-Language: *` is allowed
on omission.

## Endpoints

### MCP Endpoint

- `POST /mcp` - Main MCP protocol endpoint

### Health Check

- `GET /health` - Server health check

## Automatic Behaviors

The server automatically demonstrates dynamic capabilities:

- **Dynamic Tool** - `test_dynamic_tool` is automatically added 2 seconds after server starts
- **Dynamic Resource** - `test://dynamic-resource` is automatically added 2 seconds after server starts
- **Dynamic Prompt** - `test_dynamic_prompt` is automatically added 2 seconds after server starts
- **Resource Updates** - `test://watched-resource` automatically updates every 3 seconds with new content

These behaviors allow testing of MCP notifications without requiring manual triggers.

## Example Usage

### Starting the Server

```bash
npm start
```

### Testing with MCP Inspector

```bash
npx @modelcontextprotocol/inspector http://localhost:3000/mcp
```

### Testing with curl

#### Initialize

```bash
curl -X POST http://localhost:3000/mcp \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-06-18",
      "capabilities": {},
      "clientInfo": {
        "name": "test-client",
        "version": "1.0.0"
      }
    }
  }'
```

#### List Tools

```bash
curl -X POST http://localhost:3000/mcp \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/list"
  }'
```

#### Call Tool

```bash
curl -X POST http://localhost:3000/mcp \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": {
      "name": "test_simple_text",
      "arguments": {}
    }
  }'
```

## Conformance Testing

This server implements the MCP Server Conformance Requirements specified in `../../../SERVER_REQUIREMENTS.md`. All tools, resources, and prompts use standardized naming conventions for consistent testing across SDK implementations.

To run conformance tests against this server:

```bash
npx @modelcontextprotocol/conformance server --url http://localhost:3000/mcp
```

## Implementation Notes

- All tool, resource, and prompt names follow the standardized naming conventions (`test_*` for tools/prompts, `test://` for resources)
- Names are descriptive of the feature being tested (e.g., `test_image_content`, `test_tool_with_progress`)
- The server uses the TypeScript MCP SDK (`@modelcontextprotocol/sdk`) high-level API
- Uses `registerTool()`, `registerResource()`, and `registerPrompt()` methods
- Transport is Streamable HTTP (Express) for web-based testing compatibility
- Promise rejections from notifications are caught and handled gracefully

## For SDK Implementers

If you're implementing MCP in another language/SDK:

1. **Read the Requirements**: See `../../../SERVER_REQUIREMENTS.md` for complete specifications
2. **Use This as Reference**: This TypeScript implementation demonstrates all required features
3. **Follow Naming Conventions**: Use exact tool/resource/prompt names specified in requirements
4. **Implement Automatic Behaviors**: Dynamic registration after 2s, resource updates every 3s
5. **Handle Notifications Carefully**: Catch/ignore errors when no client is connected

**Goal**: All SDK example servers provide the same interface, enabling a single test suite to verify conformance across all implementations.

## Negative Test Cases

### no-dns-rebinding-protection.ts

A minimal MCP server that intentionally omits DNS rebinding protection. This is a **negative test case** that demonstrates what a vulnerable server looks like and is expected to **FAIL** the `dns-rebinding-protection` conformance scenario.

```bash
# Run the vulnerable server
npx tsx no-dns-rebinding-protection.ts

# This should FAIL the dns-rebinding-protection checks
npx @modelcontextprotocol/conformance server \
  --url http://localhost:3003/mcp \
  --scenario dns-rebinding-protection
```

**DO NOT** use this pattern in production servers. Always use `createMcpExpressApp()` or the `localhostHostValidation()` middleware for localhost servers.
