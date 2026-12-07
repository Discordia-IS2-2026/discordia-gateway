import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";
import { authenticate } from "../src/middleware/authenticate";
import { injectUserId } from "../src/middleware/injectUserId";

// Run only via the owned temporary Redis runner, never with the usual REDIS_URL.
const isolated = process.env.GATEWAY_ISOLATED_REDIS === "1" &&
  /^redis:\/\/127\.0\.0\.1:\d+$/.test(process.env.GATEWAY_TEST_REDIS_URL ?? "");
if (!isolated) throw new Error("Run npm run test:integration; existing Redis must not be used");
const { rateLimit, redis }: typeof import("../src/middleware/rateLimiter") = require("../src/middleware/rateLimiter");

describe("point purchases with actual Redis and independent Gateway instances", () => {
  const first = createClient({ url: process.env.GATEWAY_TEST_REDIS_URL, disableOfflineQueue: true });
  const second = createClient({ url: process.env.GATEWAY_TEST_REDIS_URL, disableOfflineQueue: true });
  const closed = createClient({ url: process.env.GATEWAY_TEST_REDIS_URL, disableOfflineQueue: true });
  const forwarded: { actor: string; key: string | undefined }[] = [];
  const token = (sub: string) => jwt.sign({ sub, type: "access", rol: "user" }, "test-secret");
  const bucket = "billing-point-purchases";
  function gateway(client: typeof first) {
    const app = express();
    app.use(authenticate);
    app.post("/billing/me/point-purchases", rateLimit({ scope: "user", bucket, windowSeconds: 1, maxAttempts: 3 }, client));
    app.use(injectUserId);
    app.use((req, res) => {
      forwarded.push({ actor: String(req.headers["x-user-id"]), key: req.get("Idempotency-Key") });
      res.json({ forwarded: true });
    });
    return app;
  }
  const one = gateway(first);
  const two = gateway(second);
  const buy = (app: express.Express, actor: string, key = "same-key") => request(app)
    .post("/billing/me/point-purchases").set("Authorization", `Bearer ${token(actor)}`)
    .set("Idempotency-Key", key).set("x-user-id", randomUUID()).send({ userId: randomUUID() });

  beforeAll(async () => {
    if (!isolated) throw new Error("Use npm run test:integration");
    first.on("error", () => undefined);
    second.on("error", () => undefined);
    await Promise.all([first.connect(), second.connect()]);
  });
  beforeEach(() => { forwarded.length = 0; });
  afterAll(async () => {
    for (const client of [first, second, redis]) if (client.isOpen) await client.disconnect();
  });

  it("shares a single atomic quota across instances and concurrent requests; another user has its own quota", async () => {
    const actor = randomUUID();
    const replies = await Promise.all(Array.from({ length: 8 }, (_, index) => buy(index % 2 ? one : two, actor, `key-${index}`)));
    expect(replies.filter((reply) => reply.status === 200)).toHaveLength(3);
    expect(replies.filter((reply) => reply.status === 429)).toHaveLength(5);
    expect(forwarded).toHaveLength(3);
    expect(forwarded.every((r) => r.actor === actor)).toBe(true);
    expect(await first.get(`ratelimit:${bucket}:user:${actor}`)).toBe("8");
    expect(await first.pTTL(`ratelimit:${bucket}:user:${actor}`)).toBeGreaterThan(0);
    expect((await buy(two, randomUUID())).status).toBe(200);
    for (const reply of replies.filter((r) => r.status === 429)) {
      expect(reply.headers["retry-after"]).toBe("1");
      expect(reply.body.code).toBe("POINT_PURCHASE_RATE_LIMITED");
    }
  });

  it("expires the counter, admits the same idempotency key afterwards, and does not count query routes", async () => {
    const actor = randomUUID();
    for (let i = 0; i < 3; i++) expect((await buy(one, actor)).status).toBe(200);
    expect((await buy(two, actor)).status).toBe(429);
    expect((await request(two).get("/billing/me/point-purchases/existing").set("Authorization", `Bearer ${token(actor)}`)).status).toBe(200);
    const ttl = await second.pTTL(`ratelimit:${bucket}:user:${actor}`);
    await delay(Math.max(1, ttl) + 50);
    expect((await buy(two, actor)).status).toBe(200);
    expect(forwarded.filter((r) => r.key === "same-key")).toHaveLength(4);
    expect(await first.get(`ratelimit:${bucket}:user:${actor}`)).toBe("1");
  });

  it("repairs a counter without TTL atomically instead of permanently blocking an actor", async () => {
    const actor = randomUUID();
    const key = `ratelimit:${bucket}:user:${actor}`;
    await first.set(key, "3");
    expect(await first.pTTL(key)).toBe(-1);
    expect((await buy(two, actor)).status).toBe(429);
    expect(await first.pTTL(key)).toBeGreaterThan(0);
  });

  it("rejects unauthenticated attempts before Redis and fails closed on an unavailable connection", async () => {
    expect((await request(one).post("/billing/me/point-purchases").set("x-user-id", randomUUID())).status).toBe(401);
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const reply = await buy(gateway(closed), randomUUID());
      expect(reply.status).toBe(503);
      expect(reply.headers["retry-after"]).toBe("1");
      expect(reply.body.code).toBe("POINT_PURCHASE_RATE_LIMIT_UNAVAILABLE");
      expect(forwarded).toHaveLength(0);
    } finally { log.mockRestore(); }
  });
});
