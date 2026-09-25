import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";

jest.mock("redis", () => {
  const client = {
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(undefined),
    ping: jest.fn().mockResolvedValue("PONG"),
  };
  return { createClient: jest.fn(() => client) };
});

import { app } from "../src/app";

function signToken(sub: string, rol: "user" | "staff" = "user") {
  return jwt.sign({ sub, rol, type: "access" }, "test-secret");
}

describe("Ruteo hacia discordia-servers y discordia-messaging", () => {
  let serversServer: http.Server;
  let messagingServer: http.Server;
  let lastServersRequest: { url?: string; headers?: http.IncomingHttpHeaders } = {};
  let lastMessagingRequest: { url?: string; headers?: http.IncomingHttpHeaders } = {};

  beforeAll((done) => {
    serversServer = http.createServer((req, res) => {
      lastServersRequest = { url: req.url, headers: req.headers };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pathRecibido: req.url }));
    });
    messagingServer = http.createServer((req, res) => {
      lastMessagingRequest = { url: req.url, headers: req.headers };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pathRecibido: req.url }));
    });

    serversServer.listen(34569, () => messagingServer.listen(34570, done));
  });

  afterAll((done) => {
    serversServer.close(() => messagingServer.close(done));
  });

  it("GET /servers/me llega a discordia-servers con el path completo", async () => {
    const token = signToken("user-abc");

    const res = await request(app).get("/servers/me").set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(lastServersRequest.url).toBe("/servers/me");
  });

  it("GET /channels/:id/messages llega a discordia-messaging con el path completo", async () => {
    const token = signToken("user-abc");

    const res = await request(app)
      .get("/channels/11111111-1111-1111-1111-111111111111/messages")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(lastMessagingRequest.url).toBe(
      "/channels/11111111-1111-1111-1111-111111111111/messages",
    );
  });

  it("sin token, ni /servers ni /channels llegan a los servicios reales (401 antes de rutear)", async () => {
    const res = await request(app).get("/servers/me");

    expect(res.status).toBe(401);
  });

  describe("injectUserId -- cierre del hueco de suplantacion", () => {
    it("pisa un x-user-id que el cliente haya mandado a mano, con el id real del JWT", async () => {
      const token = signToken("usuario-verdadero");

      await request(app)
        .get("/servers/me")
        .set("Authorization", `Bearer ${token}`)
        .set("x-user-id", "usuario-suplantado"); // intento de spoofing

      expect(lastServersRequest.headers?.["x-user-id"]).toBe("usuario-verdadero");
    });

    it("lo mismo para discordia-messaging", async () => {
      const token = signToken("usuario-verdadero");

      await request(app)
        .get("/channels/11111111-1111-1111-1111-111111111111/messages")
        .set("Authorization", `Bearer ${token}`)
        .set("x-user-id", "usuario-suplantado");

      expect(lastMessagingRequest.headers?.["x-user-id"]).toBe("usuario-verdadero");
    });

    it("sin ningun x-user-id mandado por el cliente, igual llega el real", async () => {
      const token = signToken("otro-usuario");

      await request(app).get("/servers/me").set("Authorization", `Bearer ${token}`);

      expect(lastServersRequest.headers?.["x-user-id"]).toBe("otro-usuario");
    });
  });
});
