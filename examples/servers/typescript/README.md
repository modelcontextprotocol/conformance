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

### auth-prm-server.ts

A small auth-enabled server for the `auth/protected-resource-metadata` scenario. Requests without a bearer token get a `401` with a `WWW-Authenticate` challenge; the Protected Resource Metadata (RFC 9728) is served at the path-based well-known URL. It listens on port 3013 (`PORT` overrides).

`PRM_BREAK` picks one deliberate defect so each check has a negative case. Unknown values exit with the allowed list.

| `PRM_BREAK`                      | Effect                                                     | Expected result                                                              |
| -------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `none` (default)                 | compliant                                                  | all checks pass                                                              |
| `no-prm`                         | no `resource_metadata`, no well-known document             | `server-prm-discovery` fails, document checks untestable                     |
| `challenge-404`                  | `resource_metadata` points at a 404; well-known works      | `server-prm-discovery` fails                                                 |
| `wrong-content-type`             | metadata served as `text/html`                             | `server-prm-response` fails                                                  |
| `wrong-resource`                 | `resource` names another server                            | `server-prm-resource` fails                                                  |
| `missing-resource`               | `resource` omitted                                         | `server-prm-resource` fails                                                  |
| `missing-authorization-servers`  | `authorization_servers` omitted                            | `server-prm-authorization-servers` fails                                     |
| `empty-authorization-servers`    | `authorization_servers` is `[]`                            | `server-prm-authorization-servers` and `server-prm-no-empty-parameters` fail |
| `empty-scopes-supported`         | `scopes_supported` is `[]`                                 | `server-prm-no-empty-parameters` fails                                       |
| `empty-bearer-methods-supported` | `bearer_methods_supported` is `[]`, allowed by RFC 9728 §2 | all checks pass                                                              |
| `status-403`                     | `403` instead of `401` for a missing token                 | `server-auth-401` fails                                                      |
| `no-scope`                       | challenge omits `scope`                                    | `server-www-authenticate-scope` warns                                        |
| `well-known-only`                | no `resource_metadata`; well-known works                   | passes at 2025-11-25+, discovery fails at 2025-06-18                         |
| `root-well-known`                | metadata only at the root URL, `resource` = origin         | all checks pass                                                              |
| `open-handshake`                 | the handshake needs no token, `tools/call` does            | all checks pass                                                              |
| `no-auth`                        | no authorization at all                                    | every check untestable                                                       |

```bash
# Run the compliant server
npx tsx auth-prm-server.ts

# Run one negative case
PRM_BREAK=no-scope npx tsx auth-prm-server.ts

# Grade it
npx @modelcontextprotocol/conformance server \
  --url http://localhost:3013/mcp \
  --scenario auth/protected-resource-metadata
```
