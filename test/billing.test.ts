import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";

jest.mock("redis", () => ({
  createClient: () => ({
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    get: jest.fn().mockResolvedValue(null),
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(1),
    pTTL: jest.fn().mockResolvedValue(60000),
    ping: jest.fn().mockResolvedValue("PONG"),
    eval: jest.fn().mockResolvedValue([1, 60000]),
  }),
}));
import { app } from "../src/app";
import { redis } from "../src/middleware/rateLimiter";

describe("Billing through Gateway", () => {
  let server: http.Server;
  const received: {
    path?: string;
    method?: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }[] = [];
  const user = "f597a546-7de1-4d17-936e-06293cb1f814";
  const token = jwt.sign(
    { sub: user, rol: "user", type: "access" },
    "test-secret",
  );
  beforeAll((done) => {
    server = http
      .createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          received.push({
            path: req.url,
            method: req.method,
            headers: req.headers,
            body,
          });
          if (req.method === "GET" && req.url?.startsWith("/billing/me/point-purchases?")) {
            const invalid = new URL(req.url, "http://billing").searchParams.get("status") === "invalid";
            res.writeHead(invalid ? 400 : 200, {
              "content-type": invalid ? "application/problem+json" : "application/json",
              "cache-control": "no-store",
            });
            res.end(JSON.stringify(invalid
              ? { type: "about:blank", status: 400, code: "INVALID_REQUEST" }
              : { data: [], nextCursor: null }));
            return;
          }
          if (req.url?.includes("/billing/users/")) {
            if (
              req.url === "/billing/users/premium-badges" &&
              req.method === "POST"
            ) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  data: JSON.parse(body).userIds.map((userId: string) => ({
                    userId,
                    premium: true,
                  })),
                }),
              );
              return;
            }
            const status = req.url.includes("33333333-") ? 503 : 200;
            res.writeHead(status, {
              "content-type":
                status === 503
                  ? "application/problem+json"
                  : "application/json",
            });
            res.end(
              JSON.stringify(
                status === 503
                  ? {
                      type: "about:blank",
                      status: 503,
                      code: "BILLING_UNAVAILABLE",
                    }
                  : { data: { userId: req.url.split("/")[3], premium: true } },
              ),
            );
            return;
          }
          res.writeHead(req.url?.endsWith("cancel") ? 202 : 200, {
            "content-type": "application/json",
          });
          res.end(
            JSON.stringify({
              data: { cancellation: { status: "PENDING_VERIFICATION" } },
            }),
          );
        });
      })
      .listen(34576, done);
  });
  afterAll((done) => {
    server.close(done);
  });
  beforeEach(() => {
    received.length = 0;
    (redis.eval as jest.Mock).mockReset().mockResolvedValue([1, 60000]);
  });
  it("routes the own-purchases listing with filters/cursor, validated identity and no purchase-write quota", async () => {
    const path = "/billing/me/point-purchases?status=PENDING_PAYMENT&limit=20&cursor=opaque_cursor";
    expect((await request(app).get(path).set("x-user-id", user)).status).toBe(401);
    expect((await request(app).get(path).set("Authorization", "Bearer invalid")).status).toBe(401);
    expect(received).toHaveLength(0);
    const response = await request(app).get(path)
      .set("Authorization", `Bearer ${token}`).set("x-user-id", "forged");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: [], nextCursor: null });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(received[0].path).toBe(path);
    expect(received[0].method).toBe("GET");
    expect(received[0].headers["x-user-id"]).toBe(user);
    expect(redis.eval).not.toHaveBeenCalled();
    const invalid = await request(app).get("/billing/me/point-purchases?status=invalid")
      .set("Authorization", `Bearer ${token}`);
    expect(invalid.status).toBe(400);
    expect(invalid.type).toBe("application/problem+json");
    expect(invalid.body.code).toBe("INVALID_REQUEST");
  });
  it("limits only point purchase POSTs by validated JWT actor, independent of forged headers/IP/key/body", async () => {
    const counts = new Map<string, number>();
    const counter = redis.eval as jest.Mock;
    counter.mockImplementation(async (_script, options: { keys: string[] }) => {
      const key = options.keys[0];
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return [count, 1234];
    });
    const buy = (key: string, auth = token) => request(app)
      .post("/billing/me/point-purchases")
      .set("Authorization", `Bearer ${auth}`)
      .set("x-user-id", "forged-user")
      .set("x-forwarded-for", `192.0.2.${key.length}`)
      .set("Idempotency-Key", key)
      .send({ packageId: "package", userId: "forged-body" });
    for (let i = 0; i < 5; i++) expect((await buy(`key-${i}`)).status).toBe(200);
    expect(received).toHaveLength(5);
    expect(received[0].headers["x-user-id"]).toBe(user);
    expect(received[0].headers["idempotency-key"]).toBe("key-0");
    expect(JSON.parse(received[0].body)).toEqual({ packageId: "package", userId: "forged-body" });
    const blocked = await buy("different-key");
    expect(blocked.status).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("2");
    expect(blocked.headers["access-control-expose-headers"]).toBe("Retry-After");
    expect(blocked.headers["cache-control"]).toBe("no-store");
    expect(blocked.type).toBe("application/problem+json");
    expect(blocked.body.code).toBe("POINT_PURCHASE_RATE_LIMITED");
    expect(received).toHaveLength(5);
    expect(new Set(counter.mock.calls.map((call) => call[1].keys[0]))).toEqual(
      new Set([`ratelimit:billing-point-purchases:user:${user}`]),
    );
    const otherToken = jwt.sign({ sub: "22222222-2222-4222-8222-222222222222", rol: "user", type: "access" }, "test-secret");
    expect((await buy("key-0", otherToken)).status).toBe(200);
  });

  it("counts same-key retries but keeps them intact; reads, recovery queries and Premium bypass the purchase limiter", async () => {
    const counter = redis.eval as jest.Mock;
    for (let i = 0; i < 2; i++) {
      const response = await request(app).post("/billing/me/point-purchases")
        .set("Authorization", `Bearer ${token}`).set("Idempotency-Key", "same-key")
        .send({ packageId: "package" });
      expect(response.status).toBe(200);
      expect(received[i].headers["idempotency-key"]).toBe("same-key");
    }
    expect(counter).toHaveBeenCalledTimes(2);
    counter.mockClear();
    counter.mockRejectedValue(new Error("must not run"));
    for (const path of ["/billing/point-packages", "/billing/me/point-purchases/purchase-id", "/billing/me/wallet", "/billing/me/wallet/movements?cursor=1", "/billing/me/point-purchases", "/billing/me/premium/benefits"]) {
      expect((await request(app).get(path).set("Authorization", `Bearer ${token}`)).status).toBe(200);
    }
    expect((await request(app).post("/billing/me/premium/subscriptions").set("Authorization", `Bearer ${token}`).send({})).status).toBe(200);
    expect((await request(app).post("/billing/me/premium/subscription/cancel").set("Authorization", `Bearer ${token}`).send({})).status).toBe(202);
    expect(counter).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated and invalid actor requests before consuming a purchase quota", async () => {
    for (const auth of [undefined, "invalid", jwt.sign({ sub: user, type: "refresh" }, "test-secret"), jwt.sign({ type: "access" }, "test-secret")]) {
      const req = request(app).post("/billing/me/point-purchases").set("x-user-id", user);
      if (auth) req.set("Authorization", `Bearer ${auth}`);
      expect((await req.send({ userId: user })).status).toBe(401);
    }
    expect(redis.eval).not.toHaveBeenCalled();
    expect(received).toHaveLength(0);
  });

  it("fails closed if the purchase counter fails; Billing is not called and the client can retry the same key", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      (redis.eval as jest.Mock).mockRejectedValueOnce(new Error("private redis details"));
      const send = () => request(app).post("/billing/me/point-purchases")
        .set("Authorization", `Bearer ${token}`).set("Idempotency-Key", "same-key").send({ packageId: "package" });
      const response = await send();
      expect(response.status).toBe(503);
      expect(response.headers["retry-after"]).toBe("1");
      expect(response.body.code).toBe("POINT_PURCHASE_RATE_LIMIT_UNAVAILABLE");
      expect(JSON.stringify(response.body)).not.toContain("private redis details");
      expect(received).toHaveLength(0);
      expect((await send()).status).toBe(200);
      expect(received[0].headers["idempotency-key"]).toBe("same-key");
      expect(log).toHaveBeenCalledWith("POINT_PURCHASE_RATE_LIMIT_UNAVAILABLE");
    } finally { log.mockRestore(); }
  });
  it.each([
    "/billing/plans",
    "/billing/me/premium/subscription",
    "/billing/me/premium/benefits",
    "/billing/users/22222222-2222-4222-8222-222222222222/premium-badge",
  ])("authenticates %s and replaces forged identity", async (path) => {
    expect(
      (
        await request(app)
          .get(path)
          .set("Authorization", `Bearer ${token}`)
          .set("x-user-id", "forged")
      ).status,
    ).toBe(200);
    expect(received[0].path).toBe(path);
    expect(received[0].headers["x-user-id"]).toBe(user);
  });
  it.each([
    undefined,
    "Bearer invalid",
    `Bearer ${jwt.sign({ sub: user, type: "refresh" }, "test-secret")}`,
  ])(
    "rejects missing/invalid/refresh authentication",
    async (authorization) => {
      const req = request(app).get("/billing/plans");
      if (authorization) req.set("Authorization", authorization);
      expect((await req).status).toBe(401);
      expect(received).toHaveLength(0);
    },
  );
  it.each([
    "/billing/me/premium/subscriptions",
    "/billing/me/premium/subscription/cancel",
  ])("preserves body and idempotency key for %s", async (path) => {
    const response = await request(app)
      .post(path)
      .set("Authorization", `Bearer ${token}`)
      .set("Idempotency-Key", "stable-key")
      .send({ planId: "local-plan", payerEmail: "payer@example.com" });
    expect(response.status).toBe(path.endsWith("cancel") ? 202 : 200);
    expect(received[0].method).toBe("POST");
    expect(received[0].headers["idempotency-key"]).toBe("stable-key");
    expect(JSON.parse(received[0].body)).toEqual({
      planId: "local-plan",
      payerEmail: "payer@example.com",
    });
  });
  it("never proxies callbacks, with or without JWT", async () => {
    for (const authorization of [undefined, `Bearer ${token}`]) {
      const req = request(app).post(
        "/billing/webhooks/mercadopago?data.id=123",
      );
      if (authorization) req.set("Authorization", authorization);
      expect((await req.send({})).status).toBe(404);
    }
    expect(received).toHaveLength(0);
  });
  it("authenticates batch reads, forwards their body and replaces forged headers", async () => {
    const userIds = ["22222222-2222-4222-8222-222222222222"];
    const path = "/billing/users/premium-badges";
    expect(
      (await request(app).post(path).set("x-user-id", user).send({ userIds }))
        .status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post(path)
          .set("Authorization", "Bearer invalid")
          .send({ userIds })
      ).status,
    ).toBe(401);
    expect(received).toHaveLength(0);
    const response = await request(app)
      .post(path)
      .set("Authorization", `Bearer ${token}`)
      .set("x-user-id", "forged")
      .send({ userIds });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      data: [{ userId: userIds[0], premium: true }],
    });
    expect(received[0].headers["x-user-id"]).toBe(user);
    expect(JSON.parse(received[0].body)).toEqual({ userIds });
  });
  it("rate limits batch reads using the same shared bucket", async () => {
    const incr = redis.incr as jest.Mock;
    incr.mockClear();
    await request(app)
      .get("/billing/users/22222222-2222-4222-8222-222222222222/premium-badge")
      .set("Authorization", `Bearer ${token}`);
    incr.mockResolvedValueOnce(61);
    const response = await request(app)
      .post("/billing/users/premium-badges")
      .set("Authorization", `Bearer ${token}`)
      .send({ userIds: [user] });
    expect(response.status).toBe(429);
    expect(incr.mock.calls[0][0]).toBe(incr.mock.calls[1][0]);
    expect(received).toHaveLength(1);
  });
  it("requires a valid JWT for public badges even with a forged identity header", async () => {
    for (const authorization of [undefined, "Bearer invalid"]) {
      const req = request(app)
        .get(
          "/billing/users/22222222-2222-4222-8222-222222222222/premium-badge",
        )
        .set("x-user-id", user);
      if (authorization) req.set("Authorization", authorization);
      expect((await req).status).toBe(401);
    }
    expect(received).toHaveLength(0);
  });
  it("preserves Billing Problem Details", async () => {
    const response = await request(app)
      .get("/billing/users/33333333-3333-4333-8333-333333333333/premium-badge")
      .set("Authorization", `Bearer ${token}`);
    expect(response.status).toBe(503);
    expect(response.type).toBe("application/problem+json");
    expect(response.body.code).toBe("BILLING_UNAVAILABLE");
  });
  it("rate limits public badges using one bucket across target IDs", async () => {
    const incr = redis.incr as jest.Mock;
    incr.mockClear();
    for (const id of [
      "22222222-2222-4222-8222-222222222222",
      "44444444-4444-4444-8444-444444444444",
    ]) {
      await request(app)
        .get(`/billing/users/${id}/premium-badge`)
        .set("Authorization", `Bearer ${token}`);
    }
    expect(incr.mock.calls[0][0]).toBe(incr.mock.calls[1][0]);
    incr.mockResolvedValueOnce(61);
    const response = await request(app)
      .get("/billing/users/22222222-2222-4222-8222-222222222222/premium-badge")
      .set("Authorization", `Bearer ${token}`);
    expect(response.status).toBe(429);
    expect(response.headers["retry-after"]).toBe("60");
    expect(received).toHaveLength(2);
  });
});
