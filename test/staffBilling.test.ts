import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { staffPointAdjustmentRateLimitConfig } from "../src/staffPointAdjustmentRateLimit.config";

jest.mock("redis", () => ({ createClient: () => ({
  connect: jest.fn().mockResolvedValue(undefined), on: jest.fn(),
  get: jest.fn().mockResolvedValue(null), eval: jest.fn().mockResolvedValue([1, 60000]),
  incr: jest.fn().mockResolvedValue(1), expire: jest.fn().mockResolvedValue(1),
  pTTL: jest.fn().mockResolvedValue(60000), ping: jest.fn().mockResolvedValue("PONG"),
}) }));

import { app } from "../src/app";
import { redis } from "../src/middleware/rateLimiter";

const actor = "11111111-1111-4111-8111-111111111111";
const recipient = "22222222-2222-4222-8222-222222222222";
const root = "/billing/staff/users";
const adjustment = `${root}/${recipient}/point-adjustments`;
const sign = (rol = "staff", sub = actor) => jwt.sign({ sub, rol, type: "access" }, "test-secret", { expiresIn: 300 });

describe("staff Billing security configuration", () => {
  it("defaults to five per minute and accepts independently configured limits", () => {
    expect(staffPointAdjustmentRateLimitConfig({})).toEqual({ maxAttempts: 5, windowSeconds: 60 });
    expect(staffPointAdjustmentRateLimitConfig({ STAFF_POINT_ADJUSTMENT_RATE_LIMIT_MAX_ATTEMPTS: "8", STAFF_POINT_ADJUSTMENT_RATE_LIMIT_WINDOW_SECONDS: "120" }))
      .toEqual({ maxAttempts: 8, windowSeconds: 120 });
  });
  it.each(["", "0", "-1", "01", " 5", "1.5", "NaN", "100001", "private-invalid-value"])("rejects invalid limits %s", (value) => {
    for (const key of ["STAFF_POINT_ADJUSTMENT_RATE_LIMIT_MAX_ATTEMPTS", "STAFF_POINT_ADJUSTMENT_RATE_LIMIT_WINDOW_SECONDS"]) {
      expect(() => staffPointAdjustmentRateLimitConfig({ [key]: value })).toThrow(key);
    }
  });
});

describe("staff Billing HTTP boundary", () => {
  let upstream: http.Server;
  let gateway: http.Server;
  let responseStatus = 201;
  const received: { path?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const get = redis.get as jest.Mock;
  const counter = redis.eval as jest.Mock;

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        received.push({ path: req.url, headers: req.headers, body });
        res.writeHead(responseStatus, {
          "content-type": responseStatus >= 400 ? "application/problem+json" : "application/json",
          "idempotency-replayed": "true",
        });
        res.end(JSON.stringify(responseStatus >= 400
          ? { type: "about:blank", status: responseStatus, code: "BILLING_BUSINESS_REJECTION" }
          : { data: { balanceAfter: "100", balanceKind: "AFTER_MOVEMENT" } }));
      });
    });
    await new Promise<void>(resolve => upstream.listen(34576, resolve));
    gateway = await new Promise<http.Server>(resolve => {
      const server = app.listen(0, () => resolve(server));
    });
  });
  afterAll(async () => {
    await Promise.all([gateway, upstream].map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
  });
  beforeEach(() => {
    received.length = 0;
    responseStatus = 201;
    get.mockReset().mockResolvedValue(null);
    counter.mockReset().mockResolvedValue([1, 60000]);
  });
  const send = (path = adjustment, token = sign(), key = "same-key") => request(app).post(path)
    .set("Authorization", `Bearer ${token}`).set("Idempotency-Key", key)
    .set("x-user-id", randomUUID()).set("x-user-role", "user")
    .set("x-forwarded-for", `192.0.2.${parseInt(randomUUID().slice(0, 2), 16)}`)
    .send({ delta: "100", reason: "Corrección" });

  it.each([`/billing/staff`, `/billing/staff/`, `${root}/${recipient}/wallet`, `${root}/${recipient}/wallet/movements`, adjustment, "/billing/staff/future-operation"])("requires staff for the entire subtree: %s", async path => {
    for (const method of ["get", "post", "put", "delete"] as const) {
      expect((await request(app)[method](path).set("Authorization", `Bearer ${sign("user")}`).set("x-user-role", "staff")).status).toBe(403);
    }
    expect(get).not.toHaveBeenCalled();
    expect(counter).not.toHaveBeenCalled();
    expect(received).toHaveLength(0);
  });

  it("preserves Bearer, idempotency and body; does not take actor identity from client headers", async () => {
    const token = sign();
    const response = await send(adjustment, token);
    expect(response.status).toBe(201);
    expect(received[0]).toEqual({
      path: adjustment,
      headers: expect.objectContaining({ authorization: `Bearer ${token}`, "idempotency-key": "same-key", "x-user-id": actor, "x-user-role": "staff" }),
      body: JSON.stringify({ delta: "100", reason: "Corrección" }),
    });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(`password_revoked:${actor}`);
    expect(response.headers["idempotency-replayed"]).toBe("true");
    expect(response.headers["access-control-expose-headers"]).toContain("Idempotency-Replayed");
  });

  it("keeps bot identity propagation and staff session checks together without trusting client bot headers", async () => {
    for (const bot of [true, false]) {
      const token = jwt.sign({ sub: actor, rol: "staff", type: "access", bot }, "test-secret", { expiresIn: 300 });
      const response = await send(adjustment, token).set("x-user-bot", bot ? "false" : "true");
      expect(response.status).toBe(201);
      const headers = received[received.length - 1].headers;
      expect(headers["x-user-bot"]).toBe(bot ? "true" : undefined);
      expect(headers["x-user-role"]).toBe("staff");
      expect(headers.authorization).toBe(`Bearer ${token}`);
    }
    expect(get).toHaveBeenCalledTimes(2);
    expect(counter).toHaveBeenCalledTimes(2);
  });

  it("shares one quota across recipients, forged identities, IPs, keys and concurrent requests", async () => {
    const counts = new Map<string, number>();
    counter.mockImplementation(async (_script, options: { keys: string[] }) => {
      const key = options.keys[0];
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return [n, 1234];
    });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => send(`${root}/${randomUUID()}/point-adjustments`, sign(), `key-${i}`)));
    expect(results.filter(r => r.status === 201)).toHaveLength(5);
    expect(results.filter(r => r.status === 429)).toHaveLength(3);
    expect(received).toHaveLength(5);
    for (const blocked of results.filter(r => r.status === 429)) {
      expect(blocked.headers["retry-after"]).toBe("2");
      expect(blocked.body.code).toBe("STAFF_POINT_ADJUSTMENT_RATE_LIMITED");
      expect(blocked.type).toBe("application/problem+json");
    }
    expect([...counts.keys()]).toEqual([`ratelimit:billing-staff-point-adjustments:user:${actor}`]);
    expect((await send(adjustment, sign("staff", randomUUID()))).status).toBe(201);
  });

  it("counts identical-key retries and trailing slash variants without changing the request", async () => {
    await send();
    await send(`${adjustment}/`);
    expect(counter).toHaveBeenCalledTimes(2);
    expect(counter.mock.calls[0][1].keys).toEqual(counter.mock.calls[1][1].keys);
    expect(received.map(r => r.headers["idempotency-key"])).toEqual(["same-key", "same-key"]);
    expect(received.map(r => r.path)).toEqual([adjustment, `${adjustment}/`]);
  });

  it("does not apply adjustment quota to reads, Premium or point purchases", async () => {
    for (const path of [`${root}/${recipient}/wallet`, `${root}/${recipient}/wallet/movements?limit=50&cursor=0`, "/billing/me/premium/benefits"]) {
      expect((await request(app).get(path).set("Authorization", `Bearer ${sign()}`)).status).toBe(201);
    }
    expect(counter).not.toHaveBeenCalled();
    await send("/billing/me/point-purchases", sign("user"));
    expect(counter.mock.calls[0][1].keys).toEqual([`ratelimit:billing-point-purchases:user:${actor}`]);
  });

  it("denies revoked sessions before counting or forwarding, including GETs", async () => {
    get.mockResolvedValue(String(Math.floor(Date.now() / 1000)));
    expect((await send()).status).toBe(401);
    expect((await request(app).get(`${root}/${recipient}/wallet`).set("Authorization", `Bearer ${sign()}`)).status).toBe(401);
    expect(counter).not.toHaveBeenCalled();
    expect(received).toHaveLength(0);
  });

  it("accepts a token issued after the revocation marker", async () => {
    get.mockResolvedValue(String(Math.floor(Date.now() / 1000) - 5));
    expect((await send()).status).toBe(201);
  });

  it("uses the existing JWT middleware without requiring a separate expiration property", async () => {
    const token = jwt.sign({ sub: actor, rol: "staff", type: "access" }, "test-secret");
    // Billing still independently validates its credentials; the Gateway must
    // preserve its existing JWT contract and propagate that upstream decision.
    responseStatus = 401;
    const response = await send(adjustment, token);
    expect(response.status).toBe(401);
    expect(response.body.code).toBe("BILLING_BUSINESS_REJECTION");
    expect(get).toHaveBeenCalledWith(`password_revoked:${actor}`);
    expect(received).toHaveLength(1);
    expect(received[0].headers.authorization).toBe(`Bearer ${token}`);
  });

  it.each(["not-a-timestamp", "", "1.5", "-1", "9007199254740992"])("fails closed for malformed Redis revocation %p", async value => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      get.mockResolvedValue(value);
      const reply = await send();
      expect(reply.status).toBe(503);
      expect(reply.body.code).toBe("STAFF_SESSION_VERIFICATION_UNAVAILABLE");
      expect(counter).not.toHaveBeenCalled();
      expect(received).toHaveLength(0);
    } finally { log.mockRestore(); }
  });

  it("fails closed on Redis outage and recovers on a same-key retry", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      get.mockRejectedValueOnce(new Error("private Redis credentials"));
      const response = await send();
      expect(response.status).toBe(503);
      expect(response.headers["retry-after"]).toBe("1");
      expect(JSON.stringify(response.body)).not.toContain("private Redis");
      expect(received).toHaveLength(0);
      expect(counter).not.toHaveBeenCalled();
      expect((await send()).status).toBe(201);
      expect(received[0].headers["idempotency-key"]).toBe("same-key");
    } finally { log.mockRestore(); }
  });

  it("fails closed if session verification hangs", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      get.mockImplementationOnce(() => new Promise(() => undefined));
      expect((await send()).status).toBe(503);
      expect(received).toHaveLength(0);
      expect(counter).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it("fails closed when the atomic quota query fails, without forwarding", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      counter.mockRejectedValueOnce(new Error("private store error"));
      const response = await send();
      expect(response.status).toBe(503);
      expect(response.body.code).toBe("STAFF_POINT_ADJUSTMENT_RATE_LIMIT_UNAVAILABLE");
      expect(response.headers["retry-after"]).toBe("1");
      expect(received).toHaveLength(0);
      expect((await send()).status).toBe(201);
    } finally { log.mockRestore(); }
  });

  it.each([
    undefined, "invalid", jwt.sign({ sub: actor, rol: "staff", type: "refresh" }, "test-secret"),
    jwt.sign({ sub: actor, rol: "staff", type: "access" }, "test-secret", { expiresIn: -1 }),
    jwt.sign({ sub: actor, rol: "staff", type: "access" }, "test-secret", { expiresIn: 300, noTimestamp: true }),
    jwt.sign({ sub: "not-a-uuid", rol: "staff", type: "access" }, "test-secret", { expiresIn: 300 }),
  ])("rejects invalid administrative JWT identity before Redis: %p", async token => {
    const req = request(app).post(adjustment).set("x-user-id", actor).set("x-user-role", "staff");
    if (token) req.set("Authorization", `Bearer ${token}`);
    expect((await req.send({})).status).toBe(401);
    expect(get).not.toHaveBeenCalled();
    expect(counter).not.toHaveBeenCalled();
    expect(received).toHaveLength(0);
  });

  it.each([400, 401, 403, 404, 409, 503])("preserves upstream HTTP %s and Problem Details", async status => {
    responseStatus = status;
    const response = await send();
    expect(response.status).toBe(status);
    expect(response.type).toBe("application/problem+json");
    expect(response.body.code).toBe("BILLING_BUSINESS_REJECTION");
  });

  it.each([
    "/billing/%73taff/users/id/point-adjustments", "/billing/staff%2Fusers/id/point-adjustments",
    "/billing//staff/users/id/point-adjustments", "/billing/x/../staff/users/id/point-adjustments",
    "/billing/staff/users/id/%70oint-adjustments", "/billing/staff;ignored/users/id/point-adjustments",
    "/billing\\staff/users/id/point-adjustments", "/BILLING/staff/users/id/point-adjustments",
    "/billing/STAFF/users/id/point-adjustments", "/billing/%2573taff/users/id/point-adjustments",
    "/bill%69ng/staff/users/id/point-adjustments", "/billing/.%2e/staff/users/id/point-adjustments",
    "http://localhost/billing/staff/users/id/point-adjustments",
  ])("never forwards alternative or encoded request target %s", async path => {
    // Raw request target: URL clients otherwise normalize dot segments first.
    const result = await new Promise<number>(resolve => {
      const req = http.request({
        port: (gateway.address() as import("net").AddressInfo).port, path, method: "POST",
        headers: { Authorization: `Bearer ${sign()}` },
      }, response => { response.resume(); resolve(response.statusCode!); });
      req.end();
    });
    expect([400, 404]).toContain(result);
    expect(received).toHaveLength(0);
    expect(counter).not.toHaveBeenCalled();
  });
});
