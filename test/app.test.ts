import http from "http";
import request from "supertest";
import jwt from "jsonwebtoken";

// Mock de Redis, igual que en rateLimiter.test.ts -- Jest aisla los
// módulos por archivo de test, así que este mock no interfiere con el
// de rateLimiter.test.ts ni viceversa.
jest.mock("redis", () => {
  const client = {
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(undefined),
    ping: jest.fn().mockResolvedValue("PONG"),
    get: jest.fn().mockResolvedValue(null),
  };
  return { createClient: jest.fn(() => client) };
});

import { createClient } from "redis";
import { app } from "../src/app";

const redisMock = (createClient as unknown as jest.Mock)();

function signToken(rol: "user" | "staff", type: "access" | "refresh" = "access") {
  return jwt.sign({ sub: "test-user", rol, type }, "test-secret");
}

describe("discordia-gateway - app end-to-end", () => {
  // Servidores HTTP reales, mínimos, que hacen de discordia-users y
  // discordia-media falsos -- permiten confirmar qué path les llega
  // de verdad después de pasar por el proxy (el bug de pathRewrite
  // encontrado manualmente solo se puede probar así).
  let usersServer: http.Server;
  let mediaServer: http.Server;
  let lastUsersRequest: { method?: string; url?: string } = {};
  let lastMediaRequest: { method?: string; url?: string } = {};

  beforeAll((done) => {
    usersServer = http.createServer((req, res) => {
      lastUsersRequest = { method: req.method, url: req.url };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pathRecibido: req.url }));
    });
    mediaServer = http.createServer((req, res) => {
      lastMediaRequest = { method: req.method, url: req.url };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pathRecibido: req.url }));
    });

    usersServer.listen(34567, () =>
      mediaServer.listen(34568, done)
    );
  });

  afterAll((done) => {
    usersServer.close(() => mediaServer.close(done));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    redisMock.incr.mockResolvedValue(1);
    redisMock.ping.mockResolvedValue("PONG");
    redisMock.get.mockResolvedValue(null);
    lastUsersRequest = {};
  });

  describe("/livez y /readyz", () => {
    it("GET /livez responde 200 sin tocar Redis", async () => {
      const res = await request(app).get("/livez");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: "alive" });
      expect(redisMock.ping).not.toHaveBeenCalled();
    });

    it("GET /readyz responde 200 cuando Redis está disponible", async () => {
      const res = await request(app).get("/readyz");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: "ready" });
    });

    it("GET /readyz responde 503 cuando Redis falla", async () => {
      redisMock.ping.mockRejectedValueOnce(new Error("caído"));

      const res = await request(app).get("/readyz");

      expect(res.status).toBe(503);
      expect(res.body.reason).toBe("redis unreachable");
    });
  });

  describe("rutas protegidas", () => {
    it("GET /users/me sin token responde 401", async () => {
      const res = await request(app).get("/users/me");

      expect(res.status).toBe(401);
      expect(res.body).toEqual({ detail: "Token no provisto" });
    });

    it("GET /users/me con un refresh token responde 401 (confusión de tipos)", async () => {
      const token = signToken("user", "refresh");

      const res = await request(app)
        .get("/users/me")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(401);
    });

    it("GET /users/me con access token válido llega a discordia-users con el path completo", async () => {
      const token = signToken("user");

      const res = await request(app)
        .get("/users/me")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(200);
      //Confirma el fix del bug real: antes llegaba "/me", recortado
      //por Express al montar el proxy en "/users".
      expect(lastUsersRequest.url).toBe("/users/me");
    });
  });

  describe("revocación de access tokens (reset de contraseña en discordia-users)", () => {
    it("rechaza con 401 un token emitido antes de la marca password_revoked", async () => {
      const iat = Math.floor(Date.now() / 1000) - 60;
      const token = jwt.sign({ sub: "test-user", rol: "user", type: "access", iat }, "test-secret");
      redisMock.get.mockResolvedValueOnce(String(iat + 30));

      const res = await request(app)
        .get("/users/me")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(401);
      expect(redisMock.get).toHaveBeenCalledWith("password_revoked:test-user");
      expect(lastUsersRequest.url).toBeUndefined();
    });

    it("deja pasar un token emitido después de la marca", async () => {
      const iat = Math.floor(Date.now() / 1000);
      const token = jwt.sign({ sub: "test-user", rol: "user", type: "access", iat }, "test-secret");
      redisMock.get.mockResolvedValueOnce(String(iat - 30));

      const res = await request(app)
        .get("/users/me")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(200);
    });

    it("deja pasar (fail-open) si Redis falla al chequear la revocación", async () => {
      const token = signToken("user");
      redisMock.get.mockRejectedValueOnce(new Error("caído"));

      const res = await request(app)
        .get("/users/me")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(200);
    });
  });

  describe("rutas públicas y el proxy", () => {
    it("POST /auth/login no exige token y reenvía el path completo", async () => {
      const res = await request(app)
        .post("/auth/login")
        .send({ email: "a@a.com", password: "x" });

      expect(res.status).toBe(200);
      //Confirma el mismo fix del lado de "/auth".
      expect(lastUsersRequest.url).toBe("/auth/login");
    });

    it.each(["/auth/google", "/auth/google/username-check", "/auth/google/complete"])(
      "POST %s (login con Google) no exige token y reenvía el path completo",
      async (path) => {
        const res = await request(app).post(path).send({ id_token: "x" });

        expect(res.status).toBe(200);
        expect(lastUsersRequest.url).toBe(path);
      }
    );

    it("propaga el x-trace-id en la respuesta", async () => {
      const res = await request(app).get("/livez");

      expect(res.headers["x-trace-id"]).toBeDefined();
    });

    it("reusa el x-trace-id si la request ya lo trae", async () => {
      const res = await request(app)
        .get("/livez")
        .set("x-trace-id", "un-trace-id-de-prueba");

      expect(res.headers["x-trace-id"]).toBe("un-trace-id-de-prueba");
    });
  });

  describe("rate limiting en /auth/login", () => {
    it("deja pasar mientras no se supera el máximo", async () => {
      redisMock.incr.mockResolvedValue(5);

      const res = await request(app).post("/auth/login").send({});

      expect(res.status).toBe(200);
    });

    it("bloquea con 429 al superar el máximo de intentos", async () => {
      redisMock.incr.mockResolvedValue(11);

      const res = await request(app).post("/auth/login").send({});

      expect(res.status).toBe(429);
    });

    it("deja pasar (fail-open) si Redis falla durante el rate limit", async () => {
      redisMock.incr.mockRejectedValue(new Error("caído"));

      const res = await request(app).post("/auth/login").send({});

      expect(res.status).toBe(200);
    });
  });

  describe("rate limiting en /auth/google", () => {
    it("bloquea con 429 al superar el máximo de intentos", async () => {
      redisMock.incr.mockResolvedValue(31);

      const res = await request(app).post("/auth/google").send({});

      expect(res.status).toBe(429);
    });

    it("usa un contador distinto del de /auth/login", async () => {
      redisMock.incr.mockResolvedValue(1);

      await request(app).post("/auth/login").send({});
      await request(app).post("/auth/google/complete").send({});

      const keys = redisMock.incr.mock.calls.map(([key]: [string]) => key);
      expect(keys[keys.length - 2]).toMatch(/^ratelimit:\/auth\/login\//);
      expect(keys[keys.length - 1]).toMatch(/^ratelimit:\/auth\/google\/complete:/);
    });
  });

  describe("POST /admin/users/:id/suspend (acción de staff)", () => {
    it("con rol staff proxea a discordia-users con el path completo", async () => {
      const token = signToken("staff");

      const res = await request(app)
        .post("/admin/users/11111111-1111-1111-1111-111111111111/suspend")
        .set("Authorization", `Bearer ${token}`)
        .send({ reason: "violó los términos" });

      expect(res.status).toBe(200);
      expect(lastUsersRequest).toEqual({
        method: "POST",
        url: "/admin/users/11111111-1111-1111-1111-111111111111/suspend",
      });
    });

    it("bloquea con 403 a un usuario sin rol staff y no llega al servicio (CA3)", async () => {
      const token = signToken("user");

      const res = await request(app)
        .post("/admin/users/11111111-1111-1111-1111-111111111111/suspend")
        .set("Authorization", `Bearer ${token}`)
        .send({ reason: "violó los términos" });

      expect(res.status).toBe(403);
      expect(lastUsersRequest).toEqual({});
    });

    it("sin token responde 401", async () => {
      const res = await request(app)
        .post("/admin/users/11111111-1111-1111-1111-111111111111/suspend")
        .send({ reason: "violó los términos" });

      expect(res.status).toBe(401);
    });
  });

  describe("revocación de sesiones (CA2: suspensión)", () => {
    it("invalida un access token emitido en el mismo segundo que la revocación", async () => {
      const iat = 1700000000;
      const token = jwt.sign(
        { sub: "test-user", rol: "user", type: "access", iat },
        "test-secret"
      );
      redisMock.get.mockResolvedValueOnce(String(iat));

      const res = await request(app)
        .get("/users/me")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(401);
    });
  });

  describe("/admin/ping y requireStaff", () => {
    it("permite el acceso con rol staff", async () => {
      const token = signToken("staff");

      const res = await request(app)
        .get("/admin/ping")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
    });

    it("bloquea con 403 a un usuario sin rol staff", async () => {
      const token = signToken("user");

      const res = await request(app)
        .get("/admin/ping")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(403);
    });
  });

  describe("GET /admin/users (listado de usuarios para staff)", () => {
    it("con rol staff proxea a discordia-users con el path y los query params completos", async () => {
      const token = signToken("staff");

      const res = await request(app)
        .get("/admin/users?q=ana&status=active&limit=50")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(lastUsersRequest.url).toBe("/admin/users?q=ana&status=active&limit=50");
    });

    it("bloquea con 403 al rol user antes de llegar al servicio", async () => {
      const token = signToken("user");

      const res = await request(app)
        .get("/admin/users")
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(403);
      expect(lastUsersRequest.url).toBeUndefined();
    });

    it("sin token responde 401", async () => {
      const res = await request(app).get("/admin/users");

      expect(res.status).toBe(401);
      expect(lastUsersRequest.url).toBeUndefined();
    });
  });

  describe("CORS (bug real: discordia-backoffice le pega directo al Gateway, a diferencia de discordia-web que pasa por el proxy de Vite)", () => {
    it("responde el preflight OPTIONS de un origen permitido sin 405", async () => {
      const res = await request(app)
        .options("/auth/login")
        .set("Origin", "http://localhost:5174")
        .set("Access-Control-Request-Method", "POST");

      expect(res.status).not.toBe(405);
      expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5174");
    });

    it("la respuesta real también trae el header de origen permitido", async () => {
      const res = await request(app)
        .post("/auth/login")
        .set("Origin", "http://localhost:5174")
        .send({});

      expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5174");
    });

    it("un origen no incluido en la lista no recibe el header de CORS", async () => {
      const res = await request(app)
        .options("/auth/login")
        .set("Origin", "http://evil.example.com")
        .set("Access-Control-Request-Method", "POST");

      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });
  });
});
