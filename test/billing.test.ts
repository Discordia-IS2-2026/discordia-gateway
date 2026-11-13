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
