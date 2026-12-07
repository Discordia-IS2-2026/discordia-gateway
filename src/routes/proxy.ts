import { createProxyMiddleware } from "http-proxy-middleware";
import { randomUUID } from "crypto";
import { Request, Response, NextFunction } from "express";
import { config } from "../config";
// Header opcional de servicio-a-servicio (ver config.internalServiceToken)
const internalHeaders = config.internalServiceToken ? { "x-internal-token": config.internalServiceToken } : undefined;

// Genera (o reusa) el trace-id y lo propaga como header hacia el servicio
// destino, para poder seguir una operación de punta a punta en los logs.
export function attachTraceId(req: Request, res: Response, next: NextFunction) {
  const traceId = (req.headers["x-trace-id"] as string) ?? randomUUID();
  req.headers["x-trace-id"] = traceId;
  res.setHeader("x-trace-id", traceId);
  next();
}

export const usersProxy = createProxyMiddleware({
  target: config.services.users,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

export const mediaProxy = createProxyMiddleware({
  target: config.services.media,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

export const serversProxy = createProxyMiddleware({
  target: config.services.servers,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (path, req) => (req as Request).originalUrl ?? path,
});

export const billingProxy = createProxyMiddleware({
  target: config.services.billing,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
  // Cancellation may verify MP before and after its mutation; do not cut off
  // the synchronous path at a shorter timeout than Billing's provider budget.
  proxyTimeout: 150_000,
});

/* Sin `ws: true` a proposito: con esa opcion http-proxy-middleware se engancha
solo al evento "upgrade" en la primera request HTTP y proxea el WebSocket SIN
autenticar (y deja como no-op a proxy.upgrade). El upgrade lo maneja
routes/upgrade.ts, que valida el JWT antes de llamar a messagingProxy.upgrade. */
export const messagingProxy = createProxyMiddleware({
  target: config.services.messaging,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

// Tambien sin `ws: true`, por el mismo motivo: su WebSocket
// (/notifications/socket.io) lo autentica y lo rutea routes/upgrade.ts.
export const notificationsProxy = createProxyMiddleware({
  target: config.services.notifications,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

// Voz verifica el JWT por su cuenta (igual que users), por eso no pasa por
// injectUserId: recibe el Authorization original. El socket de presencia
// (/voice-socket) se autentica en routes/upgrade.ts, como el de messaging.
export const voiceProxy = createProxyMiddleware({
  target: config.services.voice,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

// Presencia: como voz, su WebSocket (/presence-socket) lo autentica y lo rutea
// routes/upgrade.ts. Sin `ws: true` por el mismo motivo que messagingProxy.
export const presenceProxy = createProxyMiddleware({
  target: config.services.presence,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

// Bot de música: la web crea la invitación y pide POST /music/join. El bot
// canjea el código con su propia cuenta y refresca su membresía. No expone
// WebSocket; el gateway valida el JWT antes de proxear.
export const musicProxy = createProxyMiddleware({
  target: config.services.music,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});
