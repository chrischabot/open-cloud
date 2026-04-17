import { Effect, Layer } from "effect";
import { createEmailRouter, type EmailHandler } from "../email.ts";
import { EmailError } from "./errors.ts";
import { EmailService } from "./EmailService.ts";

export const EmailServiceLive = Layer.succeed(
  EmailService,
  (() => {
    const router = createEmailRouter();

    return {
      dispatch: (options: { from: string; to: string; subject?: string; body: string; headers?: Record<string, string> }) =>
        Effect.tryPromise({
          try: () => router.dispatch(options),
          catch: (cause) => new EmailError({ message: "Email dispatch failed", cause, from: options.from, to: options.to, operation: "dispatch" }),
        }),
      registerHandler: (recipientPattern: string, workerId: string, handler: EmailHandler, env: Record<string, unknown>) =>
        Effect.try({
          try: () => router.registerHandler(recipientPattern, workerId, handler, env),
          catch: (cause) => new EmailError({ message: `Failed to register email handler for "${recipientPattern}"`, cause, operation: "registerHandler" }),
        }),
      unregisterHandler: (recipientPattern: string) =>
        Effect.sync(() => router.unregisterHandler(recipientPattern)),
    };
  })(),
);