import { pointPurchaseRateLimitConfig } from "../src/pointPurchaseRateLimit.config";

describe("point purchase limiter configuration", () => {
  it("defaults to five requests per minute and accepts explicit positive limits", () => {
    expect(pointPurchaseRateLimitConfig({})).toEqual({ maxAttempts: 5, windowSeconds: 60 });
    expect(pointPurchaseRateLimitConfig({ POINT_PURCHASE_RATE_LIMIT_MAX_ATTEMPTS: "10", POINT_PURCHASE_RATE_LIMIT_WINDOW_SECONDS: "120" }))
      .toEqual({ maxAttempts: 10, windowSeconds: 120 });
  });
  it.each(["", "0", "-1", "1.5", "NaN", " 5", "01", "100000", "secret-value"])("rejects invalid configuration without logging values: %p", (value) => {
    for (const name of ["POINT_PURCHASE_RATE_LIMIT_MAX_ATTEMPTS", "POINT_PURCHASE_RATE_LIMIT_WINDOW_SECONDS"]) {
      expect(() => pointPurchaseRateLimitConfig({ [name]: value })).toThrow(name);
      try { pointPurchaseRateLimitConfig({ [name]: value }); }
      catch (error) { expect((error as Error).message).not.toContain("secret-value"); }
    }
  });
});
