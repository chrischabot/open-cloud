import { createLogger } from "../logging.ts";

const logger = createLogger("email");

export interface EmailMessage {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly headers: Headers;
  readonly rawSize: number;
  readonly raw: ReadableStream<Uint8Array>;

  forward(to: string): Promise<void>;
  reply(message: EmailReplyMessage): Promise<void>;
  setReject(reason: string): void;
}

export interface EmailReplyMessage {
  to?: string;
  subject?: string;
  body: string;
  contentType?: string;
}

export type EmailHandler = (message: EmailMessage, env: Record<string, unknown>) => Promise<void>;

interface ForwardedEmail {
  originalFrom: string;
  originalTo: string;
  forwardedTo: string;
}

interface EmailReply {
  to: string;
  subject: string;
  body: string;
  contentType: string;
}

export interface EmailDispatchResult {
  forwarded: ForwardedEmail[];
  replies: EmailReply[];
  rejected: boolean;
  rejectReason?: string;
}

/**
 * Create an EmailMessage from raw email data for dispatch to a worker's email() handler.
 */
export function createEmailMessage(options: {
  from: string;
  to: string;
  subject?: string;
  body: string;
  headers?: Record<string, string>;
}): { message: EmailMessage; getResult: () => EmailDispatchResult } {
  const forwarded: ForwardedEmail[] = [];
  const replies: EmailReply[] = [];
  let rejected = false;
  let rejectReason: string | undefined;

  const rawBytes = new TextEncoder().encode(options.body);
  const headers = new Headers(options.headers ?? {});
  if (!headers.has("from")) headers.set("from", options.from);
  if (!headers.has("to")) headers.set("to", options.to);
  if (options.subject && !headers.has("subject")) headers.set("subject", options.subject);

  const message: EmailMessage = {
    from: options.from,
    to: options.to,
    subject: options.subject ?? headers.get("subject") ?? "(no subject)",
    headers,
    rawSize: rawBytes.byteLength,
    get raw(): ReadableStream<Uint8Array> {
      const bytes = new Uint8Array(rawBytes);
      return new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },

    async forward(to: string): Promise<void> {
      forwarded.push({
        originalFrom: options.from,
        originalTo: options.to,
        forwardedTo: to,
      });
      logger.info("email_forwarded", { from: options.from, to, originalTo: options.to });
    },

    async reply(replyMsg: EmailReplyMessage): Promise<void> {
      replies.push({
        to: replyMsg.to ?? options.from,
        subject: replyMsg.subject ?? `Re: ${options.subject ?? ""}`,
        body: replyMsg.body,
        contentType: replyMsg.contentType ?? "text/plain",
      });
      logger.info("email_replied", { to: replyMsg.to ?? options.from });
    },

    setReject(reason: string): void {
      rejected = true;
      rejectReason = reason;
      logger.info("email_rejected", { from: options.from, to: options.to, reason });
    },
  };

  return {
    message,
    getResult: () => ({ forwarded, replies, rejected, rejectReason }),
  };
}

/**
 * EmailRouter dispatches inbound emails to registered worker handlers
 * based on recipient address patterns.
 */
export class EmailRouter {
  private routes = new Map<string, { workerId: string; handler: EmailHandler; env: Record<string, unknown> }>();

  registerHandler(
    recipientPattern: string,
    workerId: string,
    handler: EmailHandler,
    env: Record<string, unknown>,
  ): void {
    this.routes.set(recipientPattern, { workerId, handler, env });
  }

  unregisterHandler(recipientPattern: string): void {
    this.routes.delete(recipientPattern);
  }

  async dispatch(emailOptions: {
    from: string;
    to: string;
    subject?: string;
    body: string;
    headers?: Record<string, string>;
  }): Promise<EmailDispatchResult> {
    const { message, getResult } = createEmailMessage(emailOptions);

    // Find matching handler by recipient
    let matched = false;
    for (const [pattern, route] of this.routes) {
      if (this.matchesPattern(emailOptions.to, pattern)) {
        try {
          await route.handler(message, route.env);
          matched = true;
        } catch (error) {
          logger.error("email_handler_failed", {
            workerId: route.workerId,
            from: emailOptions.from,
            to: emailOptions.to,
            error,
          });
        }
        break;
      }
    }

    if (!matched) {
      logger.warn("email_no_handler", { from: emailOptions.from, to: emailOptions.to });
    }

    return getResult();
  }

  private matchesPattern(address: string, pattern: string): boolean {
    if (pattern === "*") return true;
    if (pattern.startsWith("*@")) {
      const domain = pattern.slice(2);
      return address.endsWith(`@${domain}`);
    }
    return address.toLowerCase() === pattern.toLowerCase();
  }
}

export function createEmailRouter(): EmailRouter {
  return new EmailRouter();
}