import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";

jest.mock("redis", () => ({
  createClient: () => ({
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    get: jest.fn().mockResolvedValue(null),
    ping: jest.fn().mockResolvedValue("PONG"),
  }),
}));
import { app } from "../src/app";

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
});
