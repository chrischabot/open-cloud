import { Effect, Layer } from "effect";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import { createOAuthProvider } from "../mcp.ts";
import { OAuthError } from "./errors.ts";
import { OAuthService } from "./OAuthService.ts";

export const OAuthServiceLive = Layer.effect(
  OAuthService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;
    yield* paths.ensureDirs;

    const provider = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createOAuthProvider(paths.dataDir),
        catch: (cause) => new OAuthError({ message: "Failed to initialize OAuth provider", cause, operation: "initialize" }),
      }),
      (prov) =>
        Effect.try({ try: () => prov.close(), catch: () => new OAuthError({ message: "Failed to close OAuth provider", operation: "close" }) })
          .pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    return {
      authorize: (request: Request) =>
        Effect.tryPromise({ try: () => provider.authorize(request), catch: (cause) => new OAuthError({ message: "OAuth authorize failed", cause, operation: "authorize" }) }),
      token: (request: Request) =>
        Effect.tryPromise({ try: () => provider.token(request), catch: (cause) => new OAuthError({ message: "OAuth token exchange failed", cause, operation: "token" }) }),
      validateToken: (token: string) =>
        Effect.try({ try: () => provider.validateToken(token), catch: (cause) => new OAuthError({ message: "OAuth token validation failed", cause, operation: "validateToken" }) }),
      registerClient: (clientId: string, clientSecret: string, redirectUris: string[], scopes: string[] = []) =>
        Effect.try({
          try: () => provider.registerClient(clientId, clientSecret, redirectUris, scopes),
          catch: (cause) => new OAuthError({ message: `Failed to register OAuth client "${clientId}"`, cause, clientId, operation: "registerClient" }),
        }),
    };
  }),
);