import { Response, NextFunction } from "express";
import { AuthenticatedRequest } from "./authenticate";

/**
 * Pasa a los servicios el rol del JWT (`x-user-role`) y, si es una cuenta de
 * servicio, `x-user-bot: true` (messaging solo deja que un bot ponga botones en
 * sus mensajes). Siempre pisa lo que haya mandado el cliente.
 */
export function injectUserRole(req: AuthenticatedRequest, _res: Response, next: NextFunction) {
  if (req.user) {
    req.headers["x-user-role"] = req.user.rol;
  } else {
    delete req.headers["x-user-role"];
  }
  if (req.user?.bot) {
    req.headers["x-user-bot"] = "true";
  } else {
    delete req.headers["x-user-bot"];
  }

  next();
}
