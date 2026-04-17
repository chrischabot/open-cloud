# Email Workers

Route inbound email through a worker's `email()` handler with `forward`, `reply`, `reject`.

## What it is

Cloudflare Email Workers let you script inbound mail: forward to a real inbox, reply with a templated message, or reject with an SMTP code. `open-cloud` implements the same handler shape; you still need an MTA in front to actually receive SMTP (we don't bind port 25 for you).

- In-memory routing table
- Forwarding by default goes out via a configured SMTP endpoint
- Handler errors → SMTP 4xx / 5xx per your choice

## How to use

```typescript
export default {
  async email(message, env, ctx) {
    if (message.from.endsWith("@blocked.tld")) {
      message.setReject("Sender blocked");
      return;
    }
    await message.forward("inbox@example.com");
  },
};
```

Wire the worker via `emailConsumers`:

```typescript
await server.deployWorker({
  id: "mailroom",
  name: "mailroom",
  scriptPath: "./workers/mailroom.ts",
  emailConsumers: [{ addressPattern: "*@example.com" }],
});
```

Feed inbound mail into the platform (from your MTA):

```bash
curl -X POST http://localhost:8080/__email/deliver \
  -H "Content-Type: message/rfc822" \
  --data-binary @message.eml
```

## API

```typescript
interface EmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream;
  readonly rawSize: number;
  setReject(reason: string): void;
  forward(to: string, headers?: Headers): Promise<void>;
  reply(message: EmailMessage): Promise<void>;
}
```

## Official Cloudflare SDKs and docs

- **Cloudflare Email Routing / Email Workers** — https://developers.cloudflare.com/email-routing/email-workers/

## Our docs

- **Inbound** — you POST `message/rfc822` bytes to `/__email/deliver`. We parse, match address patterns, dispatch.
- **Forwarding SMTP** — set `services.email.smtp = { host, port, user, pass }` in config; `forward` uses it.
- **Reject** — returns a 550 from `/__email/deliver`, which your MTA should map back to the sender.

### Implementation file map

| File | Role |
|------|------|
| `src/services/email.ts` | `EmailRouter`, message object, forward/reply/reject |
| `src/services/email/` | Effect v4 wrapper |
| `tests/email.test.ts` | Coverage |
