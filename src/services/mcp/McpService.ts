import { Context, Effect } from "effect";
import type { McpTool, McpResource } from "../mcp.ts";
import type { McpServiceError } from "./errors.ts";

export class McpService extends Context.Service<
  McpService,
  {
    readonly handleRequest: (request: Request) => Effect.Effect<Response, McpServiceError>;
    readonly registerTool: (tool: McpTool) => Effect.Effect<void, McpServiceError>;
    readonly registerResource: (resource: McpResource) => Effect.Effect<void, McpServiceError>;
  }
>()("@platform/services/MCP") {}