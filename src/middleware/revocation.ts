import { Response, NextFunction } from "express";
import { redis } from "./rateLimiter";
import { AuthenticatedRequest } from "./authenticate";

// discordia-users escribe password_revoked:{user_id} = <epoch en segundos>
// al resetear la contraseña. Un access token emitido antes de esa marca ya
// no vale, aunque su firma y expiracion sigan siendo validas.
export async function isTokenRevoked(
  userId: string,
  issuedAt: number | undefined
): Promise<boolean> {
  if (issuedAt === undefined) {
    return false;
  }

  try {
    const revokedAt = await redis.get(`password_revoked:${userId}`);
    return revokedAt !== null && issuedAt <= Number(revokedAt);
  } catch (err) {
    console.error("isTokenRevoked: Redis no disponible, dejando pasar el request", err);
    return false;
  }
}

export async function checkRevocation(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  const userId = req.user?.id;
  if (userId && (await isTokenRevoked(userId, req.tokenIssuedAt))) {
    return res.status(401).json({ detail: "Token inválido o expirado" });
  }

  next();
}
