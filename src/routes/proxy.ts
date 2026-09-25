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
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});

/*ws: true habilita que este mismo proxy tambien reenvie el upgrade de
WebSocket (la conexion de Socket.IO) hacia discordia-messaging, no
solo las requests HTTP normales de historial/reacciones.*/
export const messagingProxy = createProxyMiddleware({
  target: config.services.messaging,
  changeOrigin: true,
  ws: true,
  pathRewrite: (_path, req) => (req as Request).originalUrl,
});