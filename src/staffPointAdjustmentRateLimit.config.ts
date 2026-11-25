import { positiveInteger } from "./pointPurchaseRateLimit.config";

export function staffPointAdjustmentRateLimitConfig(env: NodeJS.ProcessEnv) {
  return {
    maxAttempts: positiveInteger(env, "STAFF_POINT_ADJUSTMENT_RATE_LIMIT_MAX_ATTEMPTS", 5, 10000),
    windowSeconds: positiveInteger(env, "STAFF_POINT_ADJUSTMENT_RATE_LIMIT_WINDOW_SECONDS", 60, 86400),
  };
}
