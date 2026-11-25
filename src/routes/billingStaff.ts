import { Router, type RequestHandler } from "express";
import { requireStaff } from "../middleware/authenticate";
import { requireStaffSession, type RevocationStore } from "../middleware/staffSession";
import { rateLimit, redis, type AtomicRateLimitStore } from "../middleware/rateLimiter";
import { injectUserId } from "../middleware/injectUserId";
import { injectUserRole } from "../middleware/injectUserRole";
import { billingProxy } from "./proxy";
import { config } from "../config";

/** Refuse ambiguous Billing paths, never rewrite a financial POST or its identity.
 * Query encoding is unaffected. Encoded root prefixes cannot match any proxy.
 */
export const canonicalBillingPath: RequestHandler = (req, res, next) => {
  const rawPath = req.originalUrl.split("?")[0];
  if (!/^\/billing(?:[\\/;]|$)/i.test(req.path)) return next();
  if (!/^\/billing(?:\/|$)/.test(rawPath) ||
    /[%\\;#]|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(rawPath) ||
    (/^\/billing\/staff(?:\/|$)/i.test(rawPath) && !/^\/billing\/staff(?:\/|$)/.test(rawPath))) {
    return res.status(400).set("Cache-Control", "no-store").json({
      detail: "Ruta de Billing no canónica",
      code: "INVALID_BILLING_PATH",
    });
  }
  return next();
};

/** Terminal staff subtree: no fallthrough to the generic /billing proxy. */
export function billingStaffRouter(
  store: AtomicRateLimitStore & RevocationStore = redis,
  limits = config.staffPointAdjustmentRateLimit,
) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.append("Access-Control-Expose-Headers", "Idempotency-Replayed");
    next();
  });
  router.use(requireStaff, requireStaffSession(store));
  router.post("/users/:userId/point-adjustments", rateLimit({
    ...limits, scope: "user", bucket: "billing-staff-point-adjustments",
    errors: {
      limitedCode: "STAFF_POINT_ADJUSTMENT_RATE_LIMITED",
      limitedDetail: "Demasiados ajustes; esperá y reintentá con la misma Idempotency-Key",
      unavailableCode: "STAFF_POINT_ADJUSTMENT_RATE_LIMIT_UNAVAILABLE",
      unavailableDetail: "No se pudo verificar el límite de ajustes; reintentá con la misma Idempotency-Key",
    },
  }, store));
  router.use(injectUserRole, injectUserId, billingProxy);
  // Even if a future proxy filter calls next(), never enter the generic proxy.
  router.use((_req, res) => { res.status(404).json({ detail: "Ruta no encontrada" }); });
  return router;
}
