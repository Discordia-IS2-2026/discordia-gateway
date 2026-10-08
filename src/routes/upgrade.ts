import { IncomingMessage } from "http";
import { Duplex } from "stream";
import jwt from "jsonwebtoken";
import { config } from "../config";
import { isTokenRevoked } from "../middleware/revocation";
import { messagingProxy, voiceProxy } from "./proxy";

// Path del socket de presencia de voz (Socket.IO de discordia-voice). El resto de
// los upgrades son del socket de mensajeria (/socket.io).
export const VOICE_SOCKET_PATH = "/voice-socket";

function proxyFor(req: IncomingMessage) {
  const { pathname } = new URL(req.url ?? "/", "http://gateway");
  return pathname === VOICE_SOCKET_PATH || pathname.startsWith(`${VOICE_SOCKET_PATH}/`) ? voiceProxy : messagingProxy;
}

// Los eventos "upgrade" no pasan por los middlewares de Express, asi que
// el WebSocket necesita su propia autenticacion. Un navegador no puede
// mandar headers en un WebSocket: el access token llega como ?token=...
// (o como Authorization: Bearer para clientes que si pueden).
function extractToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  const url = new URL(req.url ?? "/", "http://gateway");
  const queryToken = url.searchParams.get("token");

  // El JWT no tiene por que llegar a discordia-messaging ni a sus logs.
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
  proxyFor(req).upgrade?.(req as never, socket as never, head);
}
