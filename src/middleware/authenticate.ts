import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { config, publicRoutes } from "../config";

export interface AuthenticatedRequest extends Request {
  /** `bot`: cuenta de servicio (claim `bot` del access token, p. ej. el bot de música). */
  user?: { id: string; rol: "user" | "staff"; bot?: boolean };
  tokenIssuedAt?: number;
  tokenExpiresAt?: number;
}

export function authenticate(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  if (publicRoutes.includes(req.path)) {
    return next();
  }

  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return res.status(401).json({ detail: "Token no provisto" });
  }

  const token = header.slice("Bearer ".length);

  try {
    const payload = jwt.verify(token, config.jwtSecret) as {
      sub: string;
      rol: "user" | "staff";
      type: "access" | "refresh";
      iat?: number;
      bot?: boolean;
      exp?: number;
    };

    if (payload.type !== "access") {
      return res.status(401).json({ detail: "Token inválido o expirado" });
    }

    req.user = { id: payload.sub, rol: payload.rol, ...(payload.bot === true ? { bot: true } : {}) };
    req.tokenIssuedAt = payload.iat;
    req.tokenExpiresAt = payload.exp;
    next();
  } catch (err) {
    return res.status(401).json({ detail: "Token inválido o expirado" });
  }
}

export function requireStaff(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  if (req.user?.rol !== "staff") {
    return res.status(403).json({ detail: "Requiere rol de staff" });
  }
  next();
}
