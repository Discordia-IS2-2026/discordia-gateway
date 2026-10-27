import { Request, Response, NextFunction } from "express";
import { createClient } from "redis";
import { config } from "../config";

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
}

export function rateLimit({ windowSeconds, maxAttempts }: RateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip ?? "unknown";
    // Path completo y sin barra final: montado con app.use, req.path es relativo al
    // punto de montaje ("/" para cualquier ruta montada) y dos rutas distintas
    // compartirían el contador.
    const path = `${req.baseUrl ?? ""}${req.path}`.replace(/\/+$/, "") || "/";
    const key = `ratelimit:${path}:${ip}`;

    try {
      const attempts = await redis.incr(key);
      if (attempts === 1) {
        await redis.expire(key, windowSeconds);
      }

      if (attempts > maxAttempts) {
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
