import { Effect, Layer } from "effect";
import { PlatformConfigService } from "../../core/config/PlatformConfigService.ts";
import { createMcpServer, type McpTool, type McpResource } from "../mcp.ts";
import { McpError } from "./errors.ts";
import { McpService } from "./McpService.ts";

export const McpServiceLive = Layer.effect(
  McpService,
  Effect.gen(function* () {
    const configService = yield* PlatformConfigService;
    const config = yield* configService.get;

    const mcpConfig = config.services?.mcp;
    const server = yield* Effect.try({
      try: () =>
        createMcpServer({
          name: mcpConfig?.name ?? "platform-mcp",
          version: mcpConfig?.version ?? "0.1.0",
          port: config.gateway.port,
          oauthEnabled: mcpConfig?.oauthEnabled ?? false,
        }),
      catch: (cause) =>
        new McpError({ message: "Failed to initialize MCP server", cause, operation: "initialize" }),
    });

    return {
      handleRequest: (request: Request) =>
        Effect.tryPromise({
          try: () => server.handleRequest(request),
          catch: (cause) => new McpError({ message: "MCP request failed", cause, operation: "handleRequest" }),
        }),
      registerTool: (tool: McpTool) =>
        Effect.try({
          try: () => server.registerTool(tool),
          catch: (cause) => new McpError({ message: `Failed to register MCP tool "${tool.name}"`, cause, toolName: tool.name, operation: "registerTool" }),
        }),
      registerResource: (resource: McpResource) =>
        Effect.try({
          try: () => server.registerResource(resource),
          catch: (cause) => new McpError({ message: `Failed to register MCP resource "${resource.uri}"`, cause, resourceUri: resource.uri, operation: "registerResource" }),
        }),
    };
  }),
);