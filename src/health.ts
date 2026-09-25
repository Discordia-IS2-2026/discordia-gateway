import { Router } from "express";
import { isRedisReady } from "./middleware/rateLimiter";

export const healthRouter = Router();

// Solo confirma que el proceso Node responde. No debe depender de nada externo.
healthRouter.get("/livez", (_req, res) => {
  res.status(200).json({ status: "alive" });
});

// Valida la dependencia crítica del gateway: Redis (necesario para rate limiting).
healthRouter.get("/readyz", async (_req, res) => {
  const redisOk = await isRedisReady();
  if (!redisOk) {
    return res.status(503).json({ status: "not ready", reason: "redis unreachable" });
  }
  res.status(200).json({ status: "ready" });
});
