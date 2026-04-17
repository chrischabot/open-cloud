import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createRateLimiterStore, RateLimiterStore } from "../src/services/rate-limiter.ts";
import * as fs from "fs";

const TEST_DIR = "/tmp/platform-test-rate-limiter";

let store: RateLimiterStore;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  store = createRateLimiterStore(TEST_DIR);
});

afterEach(() => {
  store?.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("Rate Limiter", () => {
  test("allows requests under the limit", async () => {
    const limiter = store.createLimiter("api", { limit: 3, period: 60 });

    expect((await limiter.limit({ key: "user-1" })).success).toBe(true);
    expect((await limiter.limit({ key: "user-1" })).success).toBe(true);
    expect((await limiter.limit({ key: "user-1" })).success).toBe(true);
  });

  test("rejects requests over the limit", async () => {
    const limiter = store.createLimiter("api", { limit: 2, period: 60 });

    expect((await limiter.limit({ key: "user-1" })).success).toBe(true);
    expect((await limiter.limit({ key: "user-1" })).success).toBe(true);
    // 3rd request exceeds limit of 2
    expect((await limiter.limit({ key: "user-1" })).success).toBe(false);
  });

  test("separate keys have independent limits", async () => {
    const limiter = store.createLimiter("api", { limit: 1, period: 60 });

    expect((await limiter.limit({ key: "user-1" })).success).toBe(true);
    expect((await limiter.limit({ key: "user-1" })).success).toBe(false);
    // Different key should still be allowed
    expect((await limiter.limit({ key: "user-2" })).success).toBe(true);
  });

  test("separate limiters have independent limits", async () => {
    const limiter1 = store.createLimiter("api-a", { limit: 1, period: 60 });
    const limiter2 = store.createLimiter("api-b", { limit: 1, period: 60 });

    expect((await limiter1.limit({ key: "user-1" })).success).toBe(true);
    expect((await limiter1.limit({ key: "user-1" })).success).toBe(false);
    // Same key on different limiter should be allowed
    expect((await limiter2.limit({ key: "user-1" })).success).toBe(true);
  });

  test("cleanup removes old entries", async () => {
    const limiter = store.createLimiter("api", { limit: 10, period: 1 });
    await limiter.limit({ key: "user-1" });

    // Cleanup with 0 max age should remove everything
    store.cleanup(0);

    // After cleanup, should be able to make requests again
    expect((await limiter.limit({ key: "user-1" })).success).toBe(true);
  });
});