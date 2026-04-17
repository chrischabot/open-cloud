import { describe, test, expect } from "bun:test";
import { createEmailMessage, createEmailRouter } from "../src/services/email.ts";
import type { EmailMessage } from "../src/services/email.ts";

describe("Email Message", () => {
  test("creates message with all fields", () => {
    const { message } = createEmailMessage({
      from: "sender@example.com",
      to: "recipient@example.com",
      subject: "Test Email",
      body: "Hello, World!",
    });

    expect(message.from).toBe("sender@example.com");
    expect(message.to).toBe("recipient@example.com");
    expect(message.subject).toBe("Test Email");
    expect(message.rawSize).toBe(new TextEncoder().encode("Hello, World!").byteLength);
    expect(message.headers.get("from")).toBe("sender@example.com");
  });

  test("raw returns a ReadableStream of the body", async () => {
    const { message } = createEmailMessage({
      from: "a@b.com",
      to: "c@d.com",
      body: "stream body",
    });

    const text = await new Response(message.raw).text();
    expect(text).toBe("stream body");
  });

  test("forward records the forwarded destination", async () => {
    const { message, getResult } = createEmailMessage({
      from: "sender@example.com",
      to: "recipient@example.com",
      body: "content",
    });

    await message.forward("other@example.com");
    const result = getResult();

    expect(result.forwarded).toHaveLength(1);
    expect(result.forwarded[0]!.forwardedTo).toBe("other@example.com");
    expect(result.rejected).toBe(false);
  });

  test("reply records the reply message", async () => {
    const { message, getResult } = createEmailMessage({
      from: "sender@example.com",
      to: "recipient@example.com",
      subject: "Original",
      body: "content",
    });

    await message.reply({ body: "Got it!" });
    const result = getResult();

    expect(result.replies).toHaveLength(1);
    expect(result.replies[0]!.to).toBe("sender@example.com");
    expect(result.replies[0]!.subject).toBe("Re: Original");
    expect(result.replies[0]!.body).toBe("Got it!");
  });

  test("setReject marks the message as rejected", () => {
    const { message, getResult } = createEmailMessage({
      from: "spam@evil.com",
      to: "me@example.com",
      body: "spam",
    });

    message.setReject("Spam detected");
    const result = getResult();

    expect(result.rejected).toBe(true);
    expect(result.rejectReason).toBe("Spam detected");
  });
});

describe("Email Router", () => {
  test("routes email to matching handler", async () => {
    const router = createEmailRouter();
    const received: string[] = [];

    router.registerHandler("user@example.com", "worker-1", async (msg) => {
      received.push(msg.from);
    }, {});

    await router.dispatch({
      from: "sender@other.com",
      to: "user@example.com",
      body: "hello",
    });

    expect(received).toEqual(["sender@other.com"]);
  });

  test("routes by domain wildcard", async () => {
    const router = createEmailRouter();
    const received: string[] = [];

    router.registerHandler("*@example.com", "worker-1", async (msg) => {
      received.push(msg.to);
    }, {});

    await router.dispatch({ from: "a@b.com", to: "anything@example.com", body: "x" });
    await router.dispatch({ from: "a@b.com", to: "other@different.com", body: "x" });

    expect(received).toEqual(["anything@example.com"]);
  });

  test("wildcard * matches all addresses", async () => {
    const router = createEmailRouter();
    let count = 0;

    router.registerHandler("*", "catch-all", async () => { count++; }, {});

    await router.dispatch({ from: "a@b.com", to: "x@y.com", body: "1" });
    await router.dispatch({ from: "c@d.com", to: "e@f.com", body: "2" });

    expect(count).toBe(2);
  });

  test("dispatch returns result with forward/reply/reject state", async () => {
    const router = createEmailRouter();

    router.registerHandler("*", "worker", async (msg) => {
      await msg.forward("archive@example.com");
      await msg.reply({ body: "Auto-reply" });
    }, {});

    const result = await router.dispatch({
      from: "user@example.com",
      to: "support@example.com",
      body: "Help!",
    });

    expect(result.forwarded).toHaveLength(1);
    expect(result.replies).toHaveLength(1);
    expect(result.rejected).toBe(false);
  });

  test("unregisterHandler removes the route", async () => {
    const router = createEmailRouter();
    let called = false;

    router.registerHandler("test@example.com", "worker", async () => { called = true; }, {});
    router.unregisterHandler("test@example.com");

    await router.dispatch({ from: "a@b.com", to: "test@example.com", body: "x" });
    expect(called).toBe(false);
  });
});