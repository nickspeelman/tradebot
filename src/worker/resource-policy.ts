export const WORKERS_AI_DAILY_HARD_CEILING = 2_500;

/** Cloudflare daily allowances reset at 00:00 UTC, never at the market-local date. */
export function utcDailyPeriod(date: Date = new Date()): string {
  if (!Number.isFinite(date.getTime())) throw new Error("RESOURCE_PERIOD_DATE_INVALID");
  return date.toISOString().slice(0, 10);
}

export function effectiveResourceCeiling(configured: number | null | undefined, hardCeiling: number): number {
  if (!Number.isSafeInteger(hardCeiling) || hardCeiling <= 0) throw new Error("RESOURCE_HARD_CEILING_INVALID");
  if (configured === null || configured === undefined) return hardCeiling;
  if (!Number.isSafeInteger(configured) || configured <= 0 || configured > hardCeiling) throw new Error("RESOURCE_OWNER_CEILING_INVALID");
  return configured;
}
