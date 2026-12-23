import { describe, expect, it } from "vitest";
import { effectiveResourceCeiling, utcDailyPeriod, WORKERS_AI_DAILY_HARD_CEILING } from "../../src/worker/resource-policy";

describe("resource period and owner ceiling policy", () => {
  it("uses the provider's UTC daily boundary rather than the New York civil date", () => {
    expect(utcDailyPeriod(new Date("2026-12-22T01:30:00Z"))).toBe("2026-12-22");
    expect(utcDailyPeriod(new Date("2026-12-22T23:59:59Z"))).toBe("2026-12-22");
    expect(utcDailyPeriod(new Date("2026-12-23T00:00:00Z"))).toBe("2026-12-23");
  });

  it("uses a valid owner reduction and never accepts a ceiling above the hard limit", () => {
    expect(effectiveResourceCeiling(undefined, WORKERS_AI_DAILY_HARD_CEILING)).toBe(2_500);
    expect(effectiveResourceCeiling(900, WORKERS_AI_DAILY_HARD_CEILING)).toBe(900);
    expect(() => effectiveResourceCeiling(2_501, WORKERS_AI_DAILY_HARD_CEILING)).toThrow("RESOURCE_OWNER_CEILING_INVALID");
    expect(() => effectiveResourceCeiling(0, WORKERS_AI_DAILY_HARD_CEILING)).toThrow("RESOURCE_OWNER_CEILING_INVALID");
  });
});
