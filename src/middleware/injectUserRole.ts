import { Response, NextFunction } from "express";
import { AuthenticatedRequest } from "./authenticate";


export function injectUserRole(req: AuthenticatedRequest, _res: Response, next: NextFunction) {
  
    if (req.user) {
        req.headers["x-user-role"] = req.user.rol;
    }
    else {
        delete req.headers["x-user-role"];
    }

  next();
}