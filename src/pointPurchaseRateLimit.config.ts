export function positiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  maximum: number,
): number {
  const value = env[name];
  if (value === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > maximum) {
    throw new Error(`${name} debe ser un entero entre 1 y ${maximum}`);
  }
  return Number(value);
}

export function pointPurchaseRateLimitConfig(env: NodeJS.ProcessEnv) {
  return {
    maxAttempts: positiveInteger(env, "POINT_PURCHASE_RATE_LIMIT_MAX_ATTEMPTS", 5, 10000),
    windowSeconds: positiveInteger(env, "POINT_PURCHASE_RATE_LIMIT_WINDOW_SECONDS", 60, 86400),
  };
}
