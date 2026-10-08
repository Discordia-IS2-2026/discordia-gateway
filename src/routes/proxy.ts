import { createProxyMiddleware } from "http-proxy-middleware";
import { randomUUID } from "crypto";
import { Request, Response, NextFunction } from "express";
import { config } from "../config";
// Genera (o reusa) el trace-id y lo propaga como header hacia el servicio
// destino, para poder seguir una operación de punta a punta en los logs.
// Header opcional de servicio-a-servicio (ver config.internalServiceToken)
const internalHeaders = config.internalServiceToken ? { "x-internal-token": config.internalServiceToken } : undefined;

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

/* Sin `ws: true` a proposito: con esa opcion http-proxy-middleware se engancha
solo al evento "upgrade" en la primera request HTTP y proxea el WebSocket sin
autenticar 
El upgrade lo maneja routes/upgrade.ts, que valida el JWT antes de llamar 
a messagingProxy.upgrade. */
export const messagingProxy = createProxyMiddleware({
  target: config.services.messaging,
  changeOrigin: true,
  headers: internalHeaders,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});
