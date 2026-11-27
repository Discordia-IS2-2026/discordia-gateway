import type { Response, NextFunction } from "express";
import type { AuthenticatedRequest } from "./authenticate";
import { redis } from "./rateLimiter";

export interface RevocationStore {
  get(key: string): Promise<string | null>;
}

/** Opt-in fail-closed policy. Does not change legacy revocation behavior. */
export function requireStaffSession(store: RevocationStore = redis) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "no-store");
    const actor = req.user?.id;
    const issuedAt = req.tokenIssuedAt;
    const expiresAt = req.tokenExpiresAt;
    const now = Math.floor(Date.now() / 1000);
    if (typeof actor !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(actor) ||
      !Number.isSafeInteger(issuedAt) || issuedAt! < 0 || issuedAt! > now ||
      !Number.isSafeInteger(expiresAt) || expiresAt! <= now || expiresAt! <= issuedAt!) {
      return res.status(401).json({ detail: "Identidad autenticada inválida" });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const revokedAt = await Promise.race([
        store.get(`password_revoked:${actor.toLowerCase()}`),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("REVOCATION_TIMEOUT")), 1000);
        }),
      ]);
      if (revokedAt !== null) {
        if (!/^[0-9]+$/.test(revokedAt) || !Number.isSafeInteger(Number(revokedAt))) {
          throw new Error("INVALID_REVOCATION_MARKER");
        }
        if (issuedAt! <= Number(revokedAt)) {
          return res.status(401).json({ detail: "Token inválido o expirado" });
        }
      }
    } catch {
      console.error("STAFF_SESSION_VERIFICATION_UNAVAILABLE");
      res.set("Retry-After", "1");
      return res.status(503).type("application/problem+json").json({
        type: "about:blank", title: "Service Unavailable", status: 503,
        code: "STAFF_SESSION_VERIFICATION_UNAVAILABLE",
        detail: "No se pudo verificar la sesión administrativa; reintentá más tarde",
        instance: req.originalUrl.split("?")[0],
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    return next();
  };
}
