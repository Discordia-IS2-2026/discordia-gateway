import { createProxyMiddleware } from "http-proxy-middleware";
import { randomUUID } from "crypto";
import { Request, Response, NextFunction } from "express";
import { config } from "../config";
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
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

export const mediaProxy = createProxyMiddleware({
  target: config.services.media,
  changeOrigin: true,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

export const serversProxy = createProxyMiddleware({
  target: config.services.servers,
  changeOrigin: true,
  pathRewrite: (path, req) => (req as Request).originalUrl ?? path,
});

/* Sin `ws: true` a proposito: con esa opcion http-proxy-middleware se engancha
solo al evento "upgrade" en la primera request HTTP y proxea el WebSocket SIN
autenticar (y deja como no-op a proxy.upgrade). El upgrade lo maneja
routes/upgrade.ts, que valida el JWT antes de llamar a messagingProxy.upgrade. */
export const messagingProxy = createProxyMiddleware({
  target: config.services.messaging,
  changeOrigin: true,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

// Tambien sin `ws: true`, por el mismo motivo: su WebSocket
// (/notifications/socket.io) lo autentica y lo rutea routes/upgrade.ts.
export const notificationsProxy = createProxyMiddleware({
  target: config.services.notifications,
  changeOrigin: true,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});
