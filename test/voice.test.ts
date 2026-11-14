import http from "http";
import { AddressInfo } from "net";
import request from "supertest";
import jwt from "jsonwebtoken";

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

import { app } from "../src/app";
import { handleUpgrade } from "../src/routes/upgrade";

// El puerto 34574 es el de VOICE_SERVICE_URL (ver env.setup.ts). Los demás tests
// usan 34567-34573 y Jest corre los archivos en paralelo.
const VOICE_PORT = 34574;
const CHANNEL_ID = "c8a318c8-74d3-465f-9d28-f76542e81103";

function signToken(overrides: Record<string, unknown> = {}) {
  return jwt.sign({ sub: "user-voz-1", rol: "user", type: "access", ...overrides }, "test-secret");
}

describe("Ruteo hacia discordia-voice", () => {
  let voice: http.Server;
  let gateway: http.Server;
  let voiceRequests: { method?: string; url?: string; headers: http.IncomingHttpHeaders }[] = [];
  let voiceUpgrades: { url?: string; headers: http.IncomingHttpHeaders }[] = [];
  // Cuerpo que devuelve el siguiente request a voice (por defecto, { ok: true }).
  let nextVoiceBody: unknown = null;

  beforeAll(async () => {
    voice = http.createServer((req, res) => {
      voiceRequests.push({ method: req.method, url: req.url, headers: req.headers });
      const body = nextVoiceBody ?? { ok: true };
      nextVoiceBody = null;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
    voice.on("upgrade", (req, socket) => {
      voiceUpgrades.push({ url: req.url, headers: req.headers });
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      socket.end();
    });
    await new Promise<void>((resolve) => voice.listen(VOICE_PORT, resolve));

    gateway = http.createServer(app);
    gateway.on("upgrade", (req, socket, head) => {
      handleUpgrade(req, socket, head).catch(() => socket.destroy());
    });
    await new Promise<void>((resolve) => gateway.listen(0, resolve));
  });

  afterAll(async () => {
    await new Promise((resolve) => gateway.close(resolve));
    await new Promise((resolve) => voice.close(resolve));
  });

  beforeEach(() => {
    voiceRequests = [];
    voiceUpgrades = [];
  });

  describe("REST /voice", () => {
    it("POST /voice/channels/:id/join llega a voice con el path completo y el Authorization original", async () => {
      const token = signToken();

      const res = await request(app)
        .post(`/voice/channels/${CHANNEL_ID}/join`)
        .set("Authorization", `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(voiceRequests).toHaveLength(1);
      expect(voiceRequests[0].method).toBe("POST");
      expect(voiceRequests[0].url).toBe(`/voice/channels/${CHANNEL_ID}/join`);
      // Voz verifica el JWT por su cuenta: tiene que recibir el mismo token.
      expect(voiceRequests[0].headers.authorization).toBe(`Bearer ${token}`);
    });

    it("la respuesta de join de un miembro aislado (timedOutUntil) llega sin cambios", async () => {
      const join = {
        url: "ws://livekit:7880",
        token: "lk-token",
        room: `voice:${CHANNEL_ID}`,
        identity: "user-voz-1",
        expiresInSeconds: 300,
        channel: { id: CHANNEL_ID, serverId: "44444444-4444-4444-8444-444444444444" },
        timedOutUntil: "2026-11-14T12:10:00.000Z",
      };
      nextVoiceBody = join;

      const res = await request(app)
        .post(`/voice/channels/${CHANNEL_ID}/join`)
        .set("Authorization", `Bearer ${signToken()}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(join);
    });

    it("manda x-internal-token a voice cuando INTERNAL_SERVICE_TOKEN está definido", async () => {
      await request(app)
        .post(`/voice/channels/${CHANNEL_ID}/leave`)
        .set("Authorization", `Bearer ${signToken()}`);

      expect(voiceRequests[0].headers["x-internal-token"]).toBe("test-internal-token");
    });

    it.each([
      ["sin token", undefined],
      ["con token inválido", "Bearer basura"],
      ["con refresh token", `Bearer ${signToken({ type: "refresh" })}`],
    ])("%s responde 401 y no llega a voice", async (_name, authorization) => {
      const req = request(app).post(`/voice/channels/${CHANNEL_ID}/join`);
      if (authorization) req.set("Authorization", authorization);

      const res = await req;

      expect(res.status).toBe(401);
      expect(voiceRequests).toHaveLength(0);
    });

    it("el webhook de LiveKit NO es alcanzable por el gateway (responde 404 sin llegar a voice)", async () => {
      const res = await request(app)
        .post("/voice/webhooks/livekit")
        .set("Authorization", `Bearer ${signToken()}`)
        .send({ event: "participant_joined" });

      expect(res.status).toBe(404);
      expect(voiceRequests).toHaveLength(0);
    });

    it("el webhook tampoco es alcanzable sin token", async () => {
      const res = await request(app).post("/voice/webhooks/livekit").send({});

      expect(res.status).toBe(401);
      expect(voiceRequests).toHaveLength(0);
    });
  });

  describe("WebSocket /voice-socket", () => {
    function tryUpgrade(path: string, headers: Record<string, string> = {}): Promise<number> {
      return new Promise((resolve, reject) => {
        const req = http.request({
          port: (gateway.address() as AddressInfo).port,
          path,
          headers: { Connection: "Upgrade", Upgrade: "websocket", ...headers },
        });
        req.on("upgrade", (_res, socket) => {
          socket.destroy();
          resolve(101);
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    }

    const VOICE_WS = "/voice-socket/?EIO=4&transport=websocket";

    it("/voice-socket va a voice con el x-user-id del JWT y sin el token en la URL", async () => {
      const status = await tryUpgrade(`${VOICE_WS}&token=${signToken()}`, {
        "x-user-id": "intento-de-suplantacion",
      });

      expect(status).toBe(101);
      expect(voiceUpgrades).toHaveLength(1);
      expect(voiceUpgrades[0].headers["x-user-id"]).toBe("user-voz-1");
      expect(voiceUpgrades[0].url).toBe(VOICE_WS);
    });

    it("acepta el token por header Authorization", async () => {
      const status = await tryUpgrade(VOICE_WS, { Authorization: `Bearer ${signToken()}` });

      expect(status).toBe(101);
      expect(voiceUpgrades).toHaveLength(1);
    });

    it("rechaza con 401 un upgrade sin token y no llega a voice", async () => {
      expect(await tryUpgrade(VOICE_WS)).toBe(401);
      expect(voiceUpgrades).toHaveLength(0);
    });

    it("rechaza con 404 un path que no es de ningún socket conocido", async () => {
      expect(await tryUpgrade(`/voice-socket-x/?token=${signToken()}`)).toBe(404);
      expect(voiceUpgrades).toHaveLength(0);
    });
  });
});
