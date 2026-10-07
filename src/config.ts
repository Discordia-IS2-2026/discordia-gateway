export const config = {
  port: Number(process.env.PORT ?? 3000),
  jwtSecret: process.env.JWT_SECRET ?? (() => {
    throw new Error("JWT_SECRET no está definido");
  })(),
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  services: {
    users: process.env.USERS_SERVICE_URL ?? "http://localhost:8000",
    media: process.env.MEDIA_SERVICE_URL ?? "http://localhost:8001",
    servers: process.env.SERVERS_SERVICE_URL ?? "http://localhost:4020",
    messaging: process.env.MESSAGING_SERVICE_URL ?? "http://localhost:4030",
    notifications: process.env.NOTIFICATIONS_SERVICE_URL ?? "http://localhost:4040",
  },

  corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? "http://localhost:5173,http://localhost:5174")
    .split(",")
    .map((origin) => origin.trim()),
};



// Rutas que NO requieren JWT: registro, login, refresh y recupero de
// contraseña son el punto de entrada antes de tener (o al renovar) un token.
// Nombres de path según el contrato real de discordia-users.
export const publicRoutes = [
  "/auth/register",
  "/auth/login",
  "/auth/refresh",
  "/auth/password/forgot",
  "/auth/password/reset",
];
