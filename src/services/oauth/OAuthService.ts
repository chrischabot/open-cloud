import { Context, Effect } from "effect";
import type { OAuthServiceError } from "./errors.ts";

export class OAuthService extends Context.Service<
  OAuthService,
  {
    readonly authorize: (request: Request) => Effect.Effect<Response, OAuthServiceError>;
    readonly token: (request: Request) => Effect.Effect<Response, OAuthServiceError>;
    readonly validateToken: (token: string) => Effect.Effect<{ valid: boolean; userId?: string; scopes?: string[] }, OAuthServiceError>;
    readonly registerClient: (clientId: string, clientSecret: string, redirectUris: string[], scopes?: string[]) => Effect.Effect<void, OAuthServiceError>;
  }
>()("@platform/services/OAuth") {}