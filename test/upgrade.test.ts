import http from "http";
import { AddressInfo } from "net";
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

import { createClient } from "redis";

const redisMock = (createClient as unknown as jest.Mock)();

// Puerto propio: servicesProxy.test.ts ya usa 34570 para su messaging falso
// y Jest corre los archivos de test en paralelo.
const MESSAGING_PORT = 34571;

function signToken(overrides: Record<string, unknown> = {}) {
  return jwt.sign({ sub: "user-ws-1", rol: "user", type: "access", ...overrides }, "test-secret");
}

describe("WebSocket upgrade hacia discordia-messaging", () => {
  let gateway: http.Server;
  let messaging: http.Server;
  let servers: http.Server;
  let serversReceived: { url?: string; headers?: http.IncomingHttpHeaders } | null = null;
  let received: { url?: string; headers?: http.IncomingHttpHeaders } | null = null;
  let allReceived: http.IncomingHttpHeaders[] = [];

  beforeAll(async () => {
    process.env.MESSAGING_SERVICE_URL = `http://localhost:${MESSAGING_PORT}`;
    process.env.SERVERS_SERVICE_URL = `http://localhost:${MESSAGING_PORT + 1}`;
    const { handleUpgrade } = await import("../src/routes/upgrade");
    const { app } = await import("../src/app");

    messaging = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    messaging.on("upgrade", (req, socket) => {
      received = { url: req.url, headers: req.headers };
      allReceived.push(req.headers);
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
      );
      socket.end();
    });
    await new Promise<void>((resolve) => messaging.listen(MESSAGING_PORT, resolve));
    servers = http.createServer((_req, res) => res.end('{}'));
    servers.on('upgrade', (req, socket) => {
      serversReceived = { url: req.url, headers: req.headers };
      socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    await new Promise<void>((resolve) => servers.listen(MESSAGING_PORT + 1, resolve));

    gateway = http.createServer(app);
    gateway.on("upgrade", (req, socket, head) => {
      handleUpgrade(req, socket, head).catch(() => socket.destroy());
    });
    await new Promise<void>((resolve) => gateway.listen(0, resolve));
  });

  afterAll(async () => {
    await new Promise((resolve) => gateway.close(resolve));
    await new Promise((resolve) => messaging.close(resolve));
    await new Promise((resolve) => servers.close(resolve));
  });

  const lastUpstream = () => received;

  beforeEach(() => {
    received = null;
    allReceived = [];
    serversReceived = null;
    redisMock.get.mockResolvedValue(null);
  });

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

  it("rechaza con 401 un upgrade sin token y no llega a mensajería", async () => {
    expect(await tryUpgrade("/socket.io/?channelId=c1")).toBe(401);
    expect(received).toBeNull();
  });

  it('routes order subscriptions to servers with verified identity and strips the query token', async () => {
    expect(await tryUpgrade(`/servers/socket.io/?serverId=s1&EIO=4&token=${signToken()}`)).toBe(101);
    expect(serversReceived?.url).toBe('/servers/socket.io/?serverId=s1&EIO=4');
    expect(serversReceived?.headers?.['x-user-id']).toBe('user-ws-1');
    expect(received).toBeNull();
  });

  it('rejects unauthenticated order subscriptions before reaching servers', async () => {
    expect(await tryUpgrade('/servers/socket.io/?serverId=s1')).toBe(401);
    expect(serversReceived).toBeNull();
  });

  it("rechaza con 401 un token inválido", async () => {
    expect(await tryUpgrade("/socket.io/?channelId=c1&token=basura")).toBe(401);
    expect(received).toBeNull();
  });

  it("rechaza con 401 un refresh token usado como access token", async () => {
    const token = signToken({ type: "refresh" });
    expect(await tryUpgrade(`/socket.io/?channelId=c1&token=${token}`)).toBe(401);
    expect(received).toBeNull();
  });

  it("rechaza con 401 un token emitido antes de un reset de contraseña", async () => {
    const iat = Math.floor(Date.now() / 1000) - 60;
    const token = signToken({ iat });
    redisMock.get.mockResolvedValueOnce(String(iat + 30));

    expect(await tryUpgrade(`/socket.io/?channelId=c1&token=${token}`)).toBe(401);
    expect(redisMock.get).toHaveBeenCalledWith("password_revoked:user-ws-1");
    expect(received).toBeNull();
  });

  it("con token válido en la query: 101, x-user-id del JWT, y el token no llega a mensajería", async () => {
    const token = signToken();

    const status = await tryUpgrade(`/socket.io/?channelId=c1&EIO=4&token=${token}`, {
      "x-user-id": "intento-de-suplantacion",
    });

    expect(status).toBe(101);
    expect(received?.headers?.["x-user-id"]).toBe("user-ws-1");
    expect(received?.url).toBe("/socket.io/?channelId=c1&EIO=4");
    expect(received?.url).not.toContain(token);
  });

  it("acepta el token por header Authorization (clientes que sí pueden mandarlo)", async () => {
    const status = await tryUpgrade("/socket.io/?channelId=c1", {
      Authorization: `Bearer ${signToken()}`,
    });

    expect(status).toBe(101);
    expect(received?.headers?.["x-user-id"]).toBe("user-ws-1");
  });

  // Regresion: con `ws: true`, http-proxy-middleware se engancha solo al evento
  // "upgrade" tras la primera request HTTP normal y proxea SIN autenticar (y
  // ademas deja como no-op al proxy.upgrade() manual). Es una carrera, asi que
  // se verifica que llegue UN solo upgrade a mensajería y que traiga la identidad.
  it("después de una request HTTP normal al proxy, el upgrade sigue autenticado y llega una sola vez", async () => {
    const httpStatus = await new Promise<number>((resolve, reject) => {
      http
        .get(
          {
            port: (gateway.address() as AddressInfo).port,
            path: "/channels/c1/messages",
            headers: { Authorization: `Bearer ${signToken()}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        )
        .on("error", reject);
    });
    expect(httpStatus).toBe(200);
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    expect(await tryUpgrade("/socket.io/?channelId=c1")).toBe(401);
    await wait(150);
    expect(allReceived).toHaveLength(0);

    expect(await tryUpgrade(`/socket.io/?channelId=c1&token=${signToken()}`)).toBe(101);
    await wait(150);
    expect(allReceived).toHaveLength(1);
    expect(allReceived[0]["x-user-id"]).toBe("user-ws-1");
  });
});
