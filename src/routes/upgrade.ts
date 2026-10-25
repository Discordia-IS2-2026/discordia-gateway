import { IncomingMessage } from "http";
import { Duplex } from "stream";
import jwt from "jsonwebtoken";
import { config } from "../config";
import { isTokenRevoked } from "../middleware/revocation";
import { messagingProxy, notificationsProxy, presenceProxy, voiceProxy } from "./proxy";

// Los eventos "upgrade" no pasan por los middlewares de Express, asi que
// el WebSocket necesita su propia autenticacion. Un navegador no puede
// mandar headers en un WebSocket: el access token llega como ?token=...
// (o como Authorization: Bearer para clientes que si pueden).
function extractToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  const url = new URL(req.url ?? "/", "http://gateway");
  const queryToken = url.searchParams.get("token");

  // Quita el JWT de la URL antes de reenviar el upgrade al servicio.
  if (queryToken !== null) {
    url.searchParams.delete("token");
    req.url = url.pathname + url.search;
  }

  if (header?.startsWith("Bearer ")) {
    return header.slice("Bearer ".length);
  }
  return queryToken ?? undefined;
}

async function verifyAccessToken(token: string): Promise<string | null> {
  try {
    const payload = jwt.verify(token, config.jwtSecret) as {
      sub: string;
      type: "access" | "refresh";
      iat?: number;
    };

    if (payload.type !== "access" || (await isTokenRevoked(payload.sub, payload.iat))) {
      return null;
    }
    return payload.sub;
  } catch {
    return null;
  }
}

// Path del socket de presencia de voz (Socket.IO de discordia-voice).
export const VOICE_SOCKET_PATH = "/voice-socket";
// Path del socket de presencia de usuario (Socket.IO de discordia-presence).
export const PRESENCE_SOCKET_PATH = "/presence-socket";

// Las rutas permitidas se validan antes de elegir el proxy: cada Socket.IO tiene
// su propio path (/socket.io -> messaging, /notifications/socket.io ->
// notifications, /voice-socket -> voice, /presence-socket -> presence).
function upgradeTarget(path: string) {
  if (path === VOICE_SOCKET_PATH || path === `${VOICE_SOCKET_PATH}/`) return voiceProxy;
  if (path === PRESENCE_SOCKET_PATH || path === `${PRESENCE_SOCKET_PATH}/`) return presenceProxy;
  if (path === "/notifications/socket.io" || path === "/notifications/socket.io/") return notificationsProxy;
  if (path === "/socket.io" || path === "/socket.io/") return messagingProxy;
  return null;
}

function reject(socket: Duplex): void {
  socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  socket.destroy();
}

export async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
  const token = extractToken(req);
  const userId = token ? await verifyAccessToken(token) : null;

  if (!userId) {
    return reject(socket);
  }

  // Pisa cualquier x-user-id que haya mandado el cliente (mismo criterio que injectUserId).
  req.headers["x-user-id"] = userId;
  const path = new URL(req.url ?? "/", "http://gateway").pathname;
  const target = upgradeTarget(path);

  if (!target) {
    socket.end(
      "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
    return;
  }

  target.upgrade?.(req as never, socket as never, head);
}
