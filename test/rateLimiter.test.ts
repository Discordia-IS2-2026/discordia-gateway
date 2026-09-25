jest.mock("redis", () => {
  const client = {
    connect: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
    ping: jest.fn().mockResolvedValue("PONG"),
  };
  return { createClient: jest.fn(() => client) };
});

import { createClient } from "redis";
import { rateLimit, isRedisReady } from "../src/middleware/rateLimiter";

const redisMock = (createClient as unknown as jest.Mock)();

function mockReqRes() {
  const req: any = { ip: "1.2.3.4", path: "/auth/login" };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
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
