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
    pTTL: jest.fn().mockResolvedValue(240_000),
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

/** Como lo emite discordia-users en el primer paso del login con 2FA: sin rol. */
function signMfaToken() {
  return jwt.sign({ sub: "test-user", type: "mfa", jti: "un-jti" }, "test-secret", {
    expiresIn: 300,
  });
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
  let lastMediaUserId: string | string[] | undefined;

  beforeAll((done) => {
    usersServer = http.createServer((req, res) => {
      lastUsersRequest = { method: req.method, url: req.url };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ pathRecibido: req.url }));
    });
    mediaServer = http.createServer((req, res) => {
      lastMediaRequest = { method: req.method, url: req.url };
      lastMediaUserId = req.headers["x-user-id"];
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

    it("GET /users/connections/spotify/callback (vuelta de Spotify) no exige token y conserva la query", async () => {
      const res = await request(app).get("/users/connections/spotify/callback?code=abc&state=xyz");

      expect(res.status).toBe(200);
      expect(lastUsersRequest.url).toBe("/users/connections/spotify/callback?code=abc&state=xyz");
    });

    it("el resto de /users/connections sigue exigiendo token", async () => {
      const res = await request(app).post("/users/connections/spotify/start");

      expect(res.status).toBe(401);
    });

    it("bloquea con 429 el callback de Spotify al superar el máximo", async () => {
      redisMock.incr.mockResolvedValue(31);

      const res = await request(app).get("/users/connections/spotify/callback?state=x");

      expect(res.status).toBe(429);
      redisMock.incr.mockResolvedValue(1);
    });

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
      expect(res.headers["retry-after"]).toBe("240");
    });

    it.each([
      ["/auth/login", 300],
      ["/auth/login/2fa", 300],
      ["/auth/password/forgot", 3600],
    ])("el Retry-After de %s sale del TTL de su clave y no supera la ventana (%is)", async (path, windowSeconds) => {
      redisMock.incr.mockResolvedValue(11);
      redisMock.pTTL.mockResolvedValueOnce(windowSeconds * 1000 - 1);

      const res = await request(app).post(path).send({});

      expect(res.status).toBe(429);
      expect(redisMock.pTTL).toHaveBeenCalledWith(expect.stringMatching(`^ratelimit:${path}:`));
      expect(res.headers["retry-after"]).toBe(String(windowSeconds));
    });

    it("deja pasar (fail-open) si Redis falla durante el rate limit", async () => {
      redisMock.incr.mockRejectedValue(new Error("caído"));

      const res = await request(app).post("/auth/login").send({});

      expect(res.status).toBe(200);
    });
  });

  describe("2FA (SCRUM-49)", () => {
    it("POST /auth/login/2fa es pública: sin Authorization llega a discordia-users con el path completo", async () => {
      const res = await request(app)
        .post("/auth/login/2fa")
        .send({ mfa_token: "x", code: "123456" });

      expect(res.status).toBe(200);
      expect(lastUsersRequest).toEqual({ method: "POST", url: "/auth/login/2fa" });
    });

    it("POST /auth/2fa/setup sin token responde 401 y no llega a discordia-users", async () => {
      const res = await request(app).post("/auth/2fa/setup").send({ password: "x" });

      expect(res.status).toBe(401);
      expect(res.body).toEqual({ detail: "Token no provisto" });
      expect(lastUsersRequest).toEqual({});
    });

    it.each(["/auth/2fa/setup", "/auth/2fa/confirm", "/auth/2fa/recovery-codes", "/auth/2fa/disable"])(
      "%s con access token llega a discordia-users con el path completo",
      async (path) => {
        const res = await request(app)
          .post(path)
          .set("Authorization", `Bearer ${signToken("user")}`)
          .send({});

        expect(res.status).toBe(200);
        expect(lastUsersRequest).toEqual({ method: "POST", url: path });
      }
    );

    it.each([
      ["GET", "/users/me"],
      ["POST", "/auth/2fa/setup"],
      ["GET", "/servers"],
      ["GET", "/read-states"],
    ])("un mfa_token como Bearer en %s %s responde 401 (solo sirve para /auth/login/2fa)", async (method, path) => {
      const req = method === "GET" ? request(app).get(path) : request(app).post(path).send({});

      const res = await req.set("Authorization", `Bearer ${signMfaToken()}`);

      expect(res.status).toBe(401);
      expect(lastUsersRequest).toEqual({});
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
      // La clave usa el path completo sin barra final.
      expect(keys[keys.length - 2]).toMatch(/^ratelimit:\/auth\/login:/);
      expect(keys[keys.length - 1]).toMatch(/^ratelimit:\/auth\/google\/complete:/);
    });
  });

  describe("rate limiting por IP: un contador por ruta", () => {
    // Las claves son ratelimit:<path>:<ip>; la IP puede tener ":" (::ffff:127.0.0.1).
    const keysIncremented = () =>
      redisMock.incr.mock.calls.map(([key]: [string]) => key.match(/^ratelimit:(\/[^:]*):/)?.[1]);

    it("/auth/login/2fa tiene su propio contador y se cuenta una sola vez", async () => {
      await request(app).post("/auth/login/2fa").send({});

      expect(keysIncremented()).toEqual(["/auth/login/2fa"]);
    });

    it("/auth/login, /auth/login/2fa y /auth/password/forgot no comparten contador", async () => {
      await request(app).post("/auth/login").send({});
      await request(app).post("/auth/login/2fa").send({});
      await request(app).post("/auth/password/forgot").send({});

      // Antes, montados con app.use, login y forgot usaban la misma clave ("ratelimit:/:<ip>").
      expect(keysIncremented()).toEqual([
        "/auth/login",
        "/auth/login/2fa",
        "/auth/password/forgot",
      ]);
    });

    it("bloquea /auth/login/2fa con 429 al superar 10 intentos y no llega a discordia-users", async () => {
      redisMock.incr.mockResolvedValue(11);

      redisMock.pTTL.mockResolvedValueOnce(239_500);

      const res = await request(app).post("/auth/login/2fa").send({});

      expect(res.status).toBe(429);
      // Ventana de /auth/login/2fa: 5 min. Quedan 239,5 s -> 240.
      expect(res.headers["retry-after"]).toBe("240");
      expect(Number(res.headers["retry-after"])).toBeLessThanOrEqual(300);
      expect(lastUsersRequest).toEqual({});
      expect(redisMock.expire).not.toHaveBeenCalled();
    });

    it("le pone a /auth/login/2fa una ventana de 5 minutos", async () => {
      redisMock.incr.mockResolvedValue(1);

      await request(app).post("/auth/login/2fa").send({});

      expect(redisMock.expire).toHaveBeenCalledWith(
        expect.stringMatching(/^ratelimit:\/auth\/login\/2fa:/),
        300
      );
    });

    it("las rutas sin límite propio, como /auth/2fa/setup, no tocan el contador", async () => {
      await request(app)
        .post("/auth/2fa/setup")
        .set("Authorization", `Bearer ${signToken("user")}`)
        .send({});

      expect(redisMock.incr).not.toHaveBeenCalled();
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

  describe("/media", () => {
    beforeEach(() => {
      lastMediaRequest = {};
    });

    it("POST /media/presign con token llega a discordia-media con el path completo", async () => {
      const res = await request(app)
        .post("/media/presign")
        .set("Authorization", `Bearer ${signToken("user")}`)
        .send({ purpose: "attachment", content_type: "image/png", size_bytes: 10 });

      expect(res.status).toBe(200);
      expect(lastMediaRequest).toEqual({ method: "POST", url: "/media/presign" });
    });

    it("POST /media/presign le pasa a media quién sube (x-user-id) y no confía en el del cliente", async () => {
      await request(app)
        .post("/media/presign")
        .set("Authorization", `Bearer ${signToken("user")}`)
        .set("x-user-id", "falso-del-cliente")
        .send({ purpose: "attachment", content_type: "image/png", size_bytes: 10 });

      expect(lastMediaUserId).toBe("test-user");
    });

    it("DELETE /media/* no llega a discordia-media: borrar archivos es solo interno", async () => {
      const res = await request(app)
        .delete("/media/attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png")
        .set("Authorization", `Bearer ${signToken("user")}`);

      expect(res.status).toBe(404);
      expect(lastMediaRequest).toEqual({});
    });

    it("POST /media/copy no llega a discordia-media: copiar adjuntos es solo interno", async () => {
      const res = await request(app)
        .post("/media/copy")
        .set("Authorization", `Bearer ${signToken("user")}`)
        .send({ object_key: "attachment/0f8fad5b-d9cb-469f-a165-70867728950e.png" });

      expect(res.status).toBe(404);
      expect(lastMediaRequest).toEqual({});
    });

    it("DELETE /media/* tampoco pasa para staff", async () => {
      const res = await request(app)
        .delete("/media/avatar/algo.png")
        .set("Authorization", `Bearer ${signToken("staff")}`);

      expect(res.status).toBe(404);
      expect(lastMediaRequest).toEqual({});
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
