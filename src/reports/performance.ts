import { asInternal, formatInternal, ratioPercent } from "./decimal.js";

export interface PerformancePathResult {
  readonly opening: string;
  readonly closing: string;
  readonly totalReturnPct: string;
  readonly peak: string;
  readonly troughAfterPeak: string;
  readonly maxDrawdownPct: string;
  readonly peakIndex: number;
  readonly troughIndex: number;
}

/**
 * Calculates close-to-close total return and the worst fall from an earlier
 * running peak. Missing observations are not converted to zero: callers must
 * withhold the statistic instead of passing an incomplete path.
 */
export function calculatePerformancePath(levels: readonly string[]): PerformancePathResult {
  if (levels.length < 2) throw new Error("PERFORMANCE_PATH_REQUIRES_TWO_LEVELS");
  const parsed = levels.map((level) => asInternal(level));
  if (parsed.some((level) => level <= 0n)) throw new Error("PERFORMANCE_PATH_LEVEL_INVALID");

  let runningPeak = parsed[0]!;
  let runningPeakIndex = 0;
  let maxNumerator = 0n;
  let maxDenominator = runningPeak;
  let peakIndex = 0;
  let troughIndex = 0;

  parsed.forEach((level, index) => {
    if (level > runningPeak) {
      runningPeak = level;
      runningPeakIndex = index;
      return;
    }
    const numerator = runningPeak - level;
    // Compare numerator / runningPeak without floating point.
    if (numerator * maxDenominator > maxNumerator * runningPeak) {
      maxNumerator = numerator;
      maxDenominator = runningPeak;
      peakIndex = runningPeakIndex;
      troughIndex = index;
    }
  });

  return {
    opening: formatInternal(parsed[0]!, 8),
    closing: formatInternal(parsed.at(-1)!, 8),
    totalReturnPct: ratioPercent(parsed.at(-1)!, parsed[0]!, 4),
    peak: formatInternal(parsed[peakIndex]!, 8),
    troughAfterPeak: formatInternal(parsed[troughIndex]!, 8),
    maxDrawdownPct: ratioPercent(maxDenominator - maxNumerator, maxDenominator, 4),
    peakIndex,
    troughIndex,
  };
}
