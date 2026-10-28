jest.mock("redis", () => {
  const client = {
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
    pTTL: jest.fn(),
    ping: jest.fn().mockResolvedValue("PONG"),
  };
  return { createClient: jest.fn(() => client) };
});

import { createClient } from "redis";
import { rateLimit, isRedisReady } from "../src/middleware/rateLimiter";

const redisMock = (createClient as unknown as jest.Mock)();

function mockReqRes() {
  const req: any = { ip: "1.2.3.4", path: "/auth/login" };
  const res: any = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
    set: jest.fn().mockReturnThis(),
  };
  const next = jest.fn();
  return { req, res, next };
}

describe("rateLimit", () => {
  beforeEach(() => jest.clearAllMocks());

  it("deja pasar el primer intento y le pone expiración a la clave", async () => {
    redisMock.incr.mockResolvedValueOnce(1);
    const middleware = rateLimit({ windowSeconds: 300, maxAttempts: 10 });
    const { req, res, next } = mockReqRes();

    await middleware(req, res, next);

    expect(redisMock.expire).toHaveBeenCalledWith(
      "ratelimit:/auth/login:1.2.3.4",
      300
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("bloquea con 429 al superar el máximo de intentos", async () => {
    redisMock.incr.mockResolvedValueOnce(11);
    const middleware = rateLimit({ windowSeconds: 300, maxAttempts: 10 });
    const { req, res, next } = mockReqRes();

    await middleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(429);
    expect(next).not.toHaveBeenCalled();
  });

  describe("Retry-After en el 429", () => {
    const blocked = async (pttl: () => Promise<number>, windowSeconds = 300) => {
      redisMock.incr.mockResolvedValueOnce(11);
      redisMock.pTTL.mockImplementationOnce(pttl);
      const middleware = rateLimit({ windowSeconds, maxAttempts: 10 });
      const { req, res, next } = mockReqRes();
      await middleware(req, res, next);
      expect(res.status).toHaveBeenCalledWith(429);
      expect(next).not.toHaveBeenCalled();
      const header = res.set.mock.calls.find(([name]: [string]) => name === "Retry-After");
      return { retryAfter: Number(header?.[1]), res };
    };

    it("son los segundos que le quedan a la clave, redondeados hacia arriba", async () => {
      const { retryAfter } = await blocked(() => Promise.resolve(123_400));

      expect(redisMock.pTTL).toHaveBeenCalledWith("ratelimit:/auth/login:1.2.3.4");
      expect(retryAfter).toBe(124);
    });

    it("es coherente con la ventana: entre 1 y windowSeconds", async () => {
      for (const ttlMs of [300_000, 299_001, 150_000, 1_000, 1]) {
        const { retryAfter } = await blocked(() => Promise.resolve(ttlMs));
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(300);
        expect(retryAfter).toBe(Math.ceil(ttlMs / 1000));
      }
    });

    it("con menos de un segundo de TTL informa 1", async () => {
      const { retryAfter } = await blocked(() => Promise.resolve(200));

      expect(retryAfter).toBe(1);
    });

    it("si la clave quedó sin expiración se la vuelve a poner e informa la ventana", async () => {
      const { retryAfter } = await blocked(() => Promise.resolve(-1));

      expect(redisMock.expire).toHaveBeenCalledWith("ratelimit:/auth/login:1.2.3.4", 300);
      expect(retryAfter).toBe(300);
    });

    it("si la clave ya expiró informa la ventana", async () => {
      const { retryAfter } = await blocked(() => Promise.resolve(-2), 60);

      expect(redisMock.expire).not.toHaveBeenCalled();
      expect(retryAfter).toBe(60);
    });

    it("si no se puede leer el TTL sigue bloqueando e informa la ventana", async () => {
      const { retryAfter, res } = await blocked(() => Promise.reject(new Error("caído")));

      expect(retryAfter).toBe(300);
      expect(res.json).toHaveBeenCalledWith({
        detail: "Demasiados intentos, intentá de nuevo más tarde",
      });
    });

    it("no se manda cuando el request pasa", async () => {
      redisMock.incr.mockResolvedValueOnce(10);
      const middleware = rateLimit({ windowSeconds: 300, maxAttempts: 10 });
      const { req, res, next } = mockReqRes();

      await middleware(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.set).not.toHaveBeenCalled();
      expect(redisMock.pTTL).not.toHaveBeenCalled();
    });
  });

  it("deja pasar el request si Redis falla (fail-open), en vez de colgarse", async () => {
    redisMock.incr.mockRejectedValueOnce(new Error("Redis caído"));
    const middleware = rateLimit({ windowSeconds: 300, maxAttempts: 10 });
    const { req, res, next } = mockReqRes();

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe("isRedisReady", () => {
  beforeEach(() => jest.clearAllMocks());

  it("devuelve true cuando Redis responde al ping", async () => {
    redisMock.ping.mockResolvedValueOnce("PONG");
    await expect(isRedisReady()).resolves.toBe(true);
  });

  it("devuelve false cuando Redis no responde", async () => {
    redisMock.ping.mockRejectedValueOnce(new Error("timeout"));
    await expect(isRedisReady()).resolves.toBe(false);
  });
});
