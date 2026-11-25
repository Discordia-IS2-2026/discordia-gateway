import { Request, Response, NextFunction } from "express";
import { createClient } from "redis";
import { config } from "../config";
import type { AuthenticatedRequest } from "./authenticate";

export const redis = createClient({
  url: config.redisUrl,
  disableOfflineQueue: true,
  socket: {
    reconnectStrategy: (retries) => {
      if (retries > 10) return false;
      return Math.min(retries * 100, 3000); // backoff hasta 3s entre intentos
    },
  },
});

redis.connect().catch((err) => {
  console.error("No se pudo conectar a Redis", err);
});

let lastLoggedError = 0;
redis.on("error", (err) => {
  const now = Date.now();
  if (now - lastLoggedError > 10_000) {
    console.error("Error de Redis:", err.message);
    lastLoggedError = now;
  }
});

interface RateLimitOptions {
  windowSeconds: number;
  maxAttempts: number;
  /** Shared counter for resource routes, so changing IDs cannot bypass the limit. */
  bucket?: string;
  /** Opt-in: JWT actor, atomic counter and fail-closed; legacy IP limits stay unchanged. */
  scope?: "user";
  /** Optional domain messages; counters and legacy purchase responses stay identical. */
  errors?: {
    limitedCode: string;
    limitedDetail: string;
    unavailableCode: string;
    unavailableDetail: string;
  };
}

export interface AtomicRateLimitStore {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

// One Redis operation: a crash cannot leave an increment without expiry.
// Only one key, so this also works with Redis Cluster hash slots.
const userCounterScript = `
local attempts = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if attempts == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {attempts, ttl}
`;

const counterTimeoutMs = 1000;
async function boundedCount(store: AtomicRateLimitStore, key: string, windowSeconds: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      store.eval(userCounterScript, { keys: [key], arguments: [String(windowSeconds * 1000)] }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("RATE_LIMIT_TIMEOUT")), counterTimeoutMs);
      }),
    ]);
    if (!Array.isArray(result) || result.length !== 2 ||
      !Number.isSafeInteger(result[0]) || result[0] < 1 ||
      !Number.isSafeInteger(result[1]) || result[1] < 0) {
      throw new Error("INVALID_RATE_LIMIT_RESULT");
    }
    return { attempts: result[0] as number, ttlMs: result[1] as number };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function authenticatedLimit(
  req: AuthenticatedRequest, res: Response, next: NextFunction,
  options: RateLimitOptions, store: AtomicRateLimitStore,
) {
  const userId = req.user?.id;
  if (typeof userId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(userId)) {
    return res.status(401).json({ detail: "Identidad autenticada inválida" });
  }
  const key = `ratelimit:${options.bucket ?? req.path}:user:${userId.toLowerCase()}`;
  res.set("Cache-Control", "no-store");
  try {
    const { attempts, ttlMs } = await boundedCount(store, key, options.windowSeconds);
    if (attempts > options.maxAttempts) {
      res.set("Retry-After", String(Math.max(1, Math.ceil(ttlMs / 1000))));
      return res.status(429).type("application/problem+json").json({
        type: "about:blank", title: "Too Many Requests", status: 429,
        code: options.errors?.limitedCode ?? "POINT_PURCHASE_RATE_LIMITED",
        detail: options.errors?.limitedDetail ?? "Demasiados intentos de compra; esperá y reintentá con la misma Idempotency-Key",
        instance: req.path,
      });
    }
  } catch {
    // No raw Redis errors, URLs, JWTs, user IDs or purchase data in logs.
    console.error(options.errors?.unavailableCode ?? "POINT_PURCHASE_RATE_LIMIT_UNAVAILABLE");
    res.set("Retry-After", "1");
    return res.status(503).type("application/problem+json").json({
      type: "about:blank", title: "Service Unavailable", status: 503,
      code: options.errors?.unavailableCode ?? "POINT_PURCHASE_RATE_LIMIT_UNAVAILABLE",
      detail: options.errors?.unavailableDetail ?? "No se pudo verificar el límite de compras; reintentá con la misma Idempotency-Key",
      instance: req.path,
    });
  }
  return next();
}

// Segundos que faltan para que se libere el contador, desde el TTL de la clave:
// redondeado hacia arriba y como mínimo 1. Si la clave quedó sin expiración (el
// EXPIRE falló después del INCR) se la vuelve a poner, para que no bloquee para
// siempre; si Redis no contesta, se informa la ventana completa.
async function secondsUntilReset(key: string, windowSeconds: number): Promise<number> {
  try {
    const ttlMs = await redis.pTTL(key);
    if (ttlMs > 0) {
      return Math.max(1, Math.ceil(ttlMs / 1000));
    }
    if (ttlMs === -1) {
      await redis.expire(key, windowSeconds);
    }
  } catch (err) {
    console.error("rateLimit: no se pudo leer el TTL del contador", err);
  }
  return Math.max(1, Math.ceil(windowSeconds));
}

export function rateLimit(options: RateLimitOptions, store: AtomicRateLimitStore = redis) {
  const { windowSeconds, maxAttempts, bucket } = options;
  return async (req: Request, res: Response, next: NextFunction) => {
    if (options.scope === "user") return authenticatedLimit(req, res, next, options, store);
    const ip = req.ip ?? "unknown";
    // Path completo y sin barra final: montado con app.use, req.path es relativo al
    // punto de montaje ("/" para cualquier ruta montada) y dos rutas distintas
    // compartirían el contador.
    const path = bucket ?? (`${req.baseUrl ?? ""}${req.path}`.replace(/\/+$/, "") || "/");
    const key = `ratelimit:${path}:${ip}`;

    try {
      const attempts = await redis.incr(key);
      if (attempts === 1) {
        await redis.expire(key, windowSeconds);
      }

      if (attempts > maxAttempts) {
        const retryAfter = await secondsUntilReset(key, windowSeconds);
        res.set("Retry-After", String(retryAfter));
        return res.status(429).json({
          detail: "Demasiados intentos, intentá de nuevo más tarde",
        });
      }
    } catch (err) {
      
      console.error("rateLimit: Redis no disponible, dejando pasar el request", err);
    }

    next();
  };
}

export async function isRedisReady(): Promise<boolean> {
  try {
    await redis.ping();
    return true;
  } catch {
    return false;
  }
}
