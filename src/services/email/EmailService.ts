import { Context, Effect } from "effect";
import type { EmailHandler, EmailDispatchResult } from "../email.ts";
import type { EmailServiceError } from "./errors.ts";

export class EmailService extends Context.Service<
  EmailService,
  {
    readonly dispatch: (options: {
      from: string;
      to: string;
      subject?: string;
      body: string;
      headers?: Record<string, string>;
    }) => Effect.Effect<EmailDispatchResult, EmailServiceError>;
    readonly registerHandler: (
      recipientPattern: string,
      workerId: string,
      handler: EmailHandler,
      env: Record<string, unknown>,
    ) => Effect.Effect<void, EmailServiceError>;
    readonly unregisterHandler: (recipientPattern: string) => Effect.Effect<void, never>;
  }
>()("@platform/services/Email") {}