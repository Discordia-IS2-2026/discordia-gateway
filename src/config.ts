import { pointPurchaseRateLimitConfig } from "./pointPurchaseRateLimit.config";
import { staffPointAdjustmentRateLimitConfig } from "./staffPointAdjustmentRateLimit.config";

function parseTrustProxy(raw: string | undefined): boolean | number | string {
  if (!raw || raw === "false") return false;
  if (raw === "true") return true;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  jwtSecret: process.env.JWT_SECRET ?? (() => {
    throw new Error("JWT_SECRET no está definido");
  })(),
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  pointPurchaseRateLimit: pointPurchaseRateLimitConfig(process.env),
  staffPointAdjustmentRateLimit: staffPointAdjustmentRateLimitConfig(process.env),
  services: {
    users: process.env.USERS_SERVICE_URL ?? "http://localhost:8000",
    media: process.env.MEDIA_SERVICE_URL ?? "http://localhost:8001",
    servers: process.env.SERVERS_SERVICE_URL ?? "http://localhost:4020",
    messaging: process.env.MESSAGING_SERVICE_URL ?? "http://localhost:4030",
    notifications: process.env.NOTIFICATIONS_SERVICE_URL ?? "http://localhost:4040",
    voice: process.env.VOICE_SERVICE_URL ?? "http://localhost:4041",
    presence: process.env.PRESENCE_SERVICE_URL ?? "http://localhost:4050",
    billing: process.env.BILLING_SERVICE_URL ?? "http://localhost:4060",
    music: process.env.MUSIC_SERVICE_URL ?? "http://localhost:4055",
  },

  // Detras del balanceador de un PaaS, req.ip seria la IP del PROXY: el rate limit por
  // IP agruparia a todos los usuarios en un mismo contador. Con trust proxy, Express
  // toma la IP real de x-forwarded-for.
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),

  // Si esta definido, el gateway lo manda en x-internal-token a cada servicio. Permite
  // que los servicios rechacen requests que no vengan del gateway aunque tengan URL
  // publica
  internalServiceToken: process.env.INTERNAL_SERVICE_TOKEN || undefined,

  // Debe superar el idle timeout del balanceador, o este reusa una conexion que el
  // gateway ya cerro y el usuario ve 502 intermitentes.
  keepAliveTimeoutMs: Number(process.env.KEEP_ALIVE_TIMEOUT_MS ?? 65_000),

  corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? "http://localhost:5173,http://localhost:5174")
    .split(",")
    .map((origin) => origin.trim()),
};



// Rutas que NO requieren JWT: registro, login (también con Google), refresh y recupero de
// contraseña son el punto de entrada antes de tener (o al renovar) un token.
// /auth/login/2fa es el segundo paso del login con 2FA: el mfa_token viaja en el
// body (no en Authorization) y discordia-users lo valida. Las de /auth/2fa/*
// (activar, desactivar...) NO son públicas: exigen un access token como el resto.
// Nombres de path según el contrato real de discordia-users.
export const publicRoutes = [
  "/auth/register",
  "/auth/login",
  "/auth/login/2fa",
  "/auth/refresh",
  "/auth/password/forgot",
  "/auth/password/reset",
  // Login con Google: el ID token de Google (o el signup token) reemplaza al JWT.
  "/auth/google",
  "/auth/google/username-check",
  "/auth/google/complete",
  // Callback OAuth de Spotify: lo abre el navegador al volver de Spotify, sin JWT.
  // discordia-users lo autentica con el `state` de un solo uso que guardó en Redis.
  "/users/connections/spotify/callback",
];
