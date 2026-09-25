import { Response, NextFunction } from "express";
import { AuthenticatedRequest } from "./authenticate";

/*Sobreescribe el header sin importar lo que el
  cliente haya mandado, asignar el
  valor real ya pisa cualquier intento de suplantacion.*/
export function injectUserId(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ detail: "Token no provisto" });
  }

  req.headers["x-user-id"] = req.user.id;
  next();
}
