import express from "express";
import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";
import { authenticate } from "../src/middleware/authenticate";
import { canonicalBillingPath, billingStaffRouter } from "../src/routes/billingStaff";
import { redis } from "../src/middleware/rateLimiter";

if (process.env.GATEWAY_ISOLATED_REDIS !== "1" ||
  !/^redis:\/\/127\.0\.0\.1:\d+$/.test(process.env.GATEWAY_TEST_REDIS_URL ?? "")) {
  throw new Error("Run npm run test:integration; existing Redis must not be used");
}

describe("staff Billing with independent Gateway routers and actual shared Redis", () => {
  const first = createClient({ url: process.env.GATEWAY_TEST_REDIS_URL, disableOfflineQueue: true });
  const second = createClient({ url: process.env.GATEWAY_TEST_REDIS_URL, disableOfflineQueue: true });
  const closed = createClient({ url: process.env.GATEWAY_TEST_REDIS_URL, disableOfflineQueue: true });
  const forwarded: http.IncomingHttpHeaders[] = [];
  let upstream: http.Server;
  const bucket = "billing-staff-point-adjustments";
  const token = (actor: string, role = "staff") => jwt.sign({ sub: actor, rol: role, type: "access" }, "test-secret", { expiresIn: 300 });
  const gateway = (client: typeof first, windowSeconds = 60) => {
    const app = express();
    app.use(canonicalBillingPath);
    app.use(authenticate);
    app.use("/billing/staff", billingStaffRouter(client, { maxAttempts: 5, windowSeconds }));
    // Detect accidental fallthrough to a generic route, rather than hiding it.
    app.use("/billing", (_req, res) => { res.status(418).end(); });
    return app;
  };
  const one = gateway(first);
  const two = gateway(second);
  const adjust = (app: express.Express, actor: string, target = randomUUID()) => request(app)
    .post(`/billing/staff/users/${target}/point-adjustments`)
    .set("Authorization", `Bearer ${token(actor)}`).set("Idempotency-Key", "same-key")
    .set("x-user-id", randomUUID()).set("x-user-role", "user")
    .send({ delta: "100", reason: "Test" });

  beforeAll(async () => {
    first.on("error", () => undefined);
    second.on("error", () => undefined);
    await Promise.all([first.connect(), second.connect()]);
    upstream = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        forwarded.push(req.headers);
        res.writeHead(201, { "content-type": "application/json", "idempotency-replayed": "true" });
        res.end(JSON.stringify({ data: { operationId: "fake-operation" } }));
      });
    });
    await new Promise<void>(resolve => upstream.listen(34576, resolve));
  });
  beforeEach(() => { forwarded.length = 0; });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    for (const client of [first, second, redis]) if (client.isOpen) await client.disconnect();
  });

  it("admits only five concurrent POSTs across instances and recipients, preserving JWT and key", async () => {
    const actor = randomUUID();
    const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => adjust(i % 2 ? one : two, actor)));
    expect(replies.filter(r => r.status === 201)).toHaveLength(5);
    expect(replies.filter(r => r.status === 429)).toHaveLength(5);
    expect(forwarded).toHaveLength(5);
    expect(forwarded.every(h => h["x-user-id"] === actor && h["x-user-role"] === "staff" && h["idempotency-key"] === "same-key")).toBe(true);
    for (const headers of forwarded) {
      expect((jwt.verify(headers.authorization!.slice(7), "test-secret") as jwt.JwtPayload).sub).toBe(actor);
    }
    expect(await first.get(`ratelimit:${bucket}:user:${actor}`)).toBe("10");
    expect(await first.pTTL(`ratelimit:${bucket}:user:${actor}`)).toBeGreaterThan(0);
    const blocked = replies.find(r => r.status === 429)!;
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(blocked.body.code).toBe("STAFF_POINT_ADJUSTMENT_RATE_LIMITED");
    expect((await adjust(two, randomUUID())).status).toBe(201);
    expect((await adjust(gateway(second), actor.toUpperCase())).status).toBe(429);
  });

  it("retains counters after constructing a new instance, expires them and allows same-key retries", async () => {
    const actor = randomUUID();
    const shortOne = gateway(first, 1);
    const shortTwo = gateway(second, 1);
    for (let i = 0; i < 5; i++) expect((await adjust(shortOne, actor)).status).toBe(201);
    expect((await adjust(shortTwo, actor)).status).toBe(429);
    const read = await request(shortTwo).get(`/billing/staff/users/${randomUUID()}/wallet`)
      .set("Authorization", `Bearer ${token(actor)}`);
    expect(read.status).toBe(201);
    expect(await second.get(`ratelimit:${bucket}:user:${actor}`)).toBe("6");
    await delay(Math.max(1, await first.pTTL(`ratelimit:${bucket}:user:${actor}`)) + 50);
    expect((await adjust(gateway(second, 1), actor)).status).toBe(201);
    expect(await first.get(`ratelimit:${bucket}:user:${actor}`)).toBe("1");
    expect(forwarded[forwarded.length - 1]["idempotency-key"]).toBe("same-key");
  });

  it("observes revocation written by another instance before any further forwarding", async () => {
    const actor = randomUUID();
    expect((await adjust(one, actor)).status).toBe(201);
    await first.set(`password_revoked:${actor}`, String(Math.floor(Date.now() / 1000)), { EX: 60 });
    expect((await adjust(two, actor)).status).toBe(401);
    expect(forwarded).toHaveLength(1);
    expect(await second.get(`ratelimit:${bucket}:user:${actor}`)).toBe("1");
  });

  it("rejects forged staff headers and fails closed when Redis is unavailable", async () => {
    const actor = randomUUID();
    const denied = await request(one).post(`/billing/staff/users/${randomUUID()}/point-adjustments`)
      .set("Authorization", `Bearer ${token(actor, "user")}`).set("x-user-role", "staff");
    expect(denied.status).toBe(403);
    expect(await first.get(`ratelimit:${bucket}:user:${actor}`)).toBeNull();
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await adjust(gateway(closed), actor);
      expect(response.status).toBe(503);
      expect(response.body.code).toBe("STAFF_SESSION_VERIFICATION_UNAVAILABLE");
      expect(forwarded).toHaveLength(0);
    } finally { log.mockRestore(); }
  });
});
