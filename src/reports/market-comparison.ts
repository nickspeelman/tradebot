import { asInternal, formatInternal, formatScaled, ratioPercent, ratioValue } from "./decimal.js";
import { resolvePeriodWindow } from "./periods.js";
import {
  MARKET_REFERENCES,
  type BriefingFixture,
  type ComparisonRow,
  type FundReference,
  type MarketComparison,
  type MarketReference,
  type RebasedPoint,
  type ReportPeriod
} from "./types.js";

const LABELS: Record<MarketReference, string> = {
  cash: "Cash (modeled 0% yield)",
  SPY: "S&P 500 (SPY)",
  IWM: "Russell 2000 (IWM)",
  QQQ: "Nasdaq-100 (QQQ)",
  DIA: "Dow Jones Industrial Average (DIA)"
};

function percentDifference(
  cooperativeEnd: bigint,
  cooperativeStart: bigint,
  referenceEnd: bigint,
  referenceStart: bigint
): string {
  const places = 4;
  const scale = 10n ** BigInt(places);
  const cooperative = ((cooperativeEnd - cooperativeStart) * 100n * scale * referenceStart);
  const reference = ((referenceEnd - referenceStart) * 100n * scale * cooperativeStart);
  const denominator = cooperativeStart * referenceStart;
  const numerator = cooperative - reference;
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  const rounded = (absolute + denominator / 2n) / denominator;
  return formatScaled(negative ? -rounded : rounded, places, places);
}

function normalized(current: bigint, opening: bigint): string {
  return formatInternal(ratioValue(asInternal("100"), current, opening), 4);
}

function buildSeries(input: BriefingFixture, period: ReportPeriod): RebasedPoint[] {
  const window = resolvePeriodWindow(input, period);
  const openingEconomic = asInternal(window.opening.economicUsd);
  const openingByFund: Record<FundReference, bigint> = {
    SPY: asInternal(window.opening.SPY),
    IWM: asInternal(window.opening.IWM),
    QQQ: asInternal(window.opening.QQQ),
    DIA: asInternal(window.opening.DIA)
  };
  return window.included.map((level) => ({
    boundary: level.boundary,
    cooperative: normalized(asInternal(level.economicUsd), openingEconomic),
    cash: "100.0000",
    SPY: normalized(asInternal(level.SPY), openingByFund.SPY),
    IWM: normalized(asInternal(level.IWM), openingByFund.IWM),
    QQQ: normalized(asInternal(level.QQQ), openingByFund.QQQ),
    DIA: normalized(asInternal(level.DIA), openingByFund.DIA)
  }));
}

export function calculateMarketComparison(input: BriefingFixture, period: ReportPeriod): MarketComparison {
  const window = resolvePeriodWindow(input, period);
  const openingEconomic = asInternal(window.opening.economicUsd);
  const endingEconomic = asInternal(window.ending.economicUsd);

  const rows: ComparisonRow[] = MARKET_REFERENCES.map((reference) => {
    const openingLevel = reference === "cash" ? asInternal("1") : asInternal(window.opening[reference]);
    const endingLevel = reference === "cash" ? asInternal("1") : asInternal(window.ending[reference]);
    const hypotheticalEnding = ratioValue(openingEconomic, endingLevel, openingLevel);
    return {
      reference,
      label: LABELS[reference],
      openingLevel: formatInternal(openingLevel, reference === "cash" ? 2 : 4),
      endingLevel: formatInternal(endingLevel, reference === "cash" ? 2 : 4),
      returnPct: ratioPercent(endingLevel, openingLevel, 4),
      endingUsd: formatInternal(hypotheticalEnding, 2),
      leadPp: percentDifference(endingEconomic, openingEconomic, endingLevel, openingLevel),
      leadUsd: formatInternal(endingEconomic - hypotheticalEnding, 2),
      available: true
    };
  });

  return {
    period,
    matchedStart: window.opening.boundary,
    matchedEnd: window.ending.boundary,
    openingEconomicUsd: formatInternal(openingEconomic, 2),
    endingEconomicUsd: formatInternal(endingEconomic, 2),
    cooperativeReturnPct: ratioPercent(endingEconomic, openingEconomic, 4),
    rows,
    series: buildSeries(input, period),
    method: input.marketComparison.method,
    asOf: input.marketComparison.asOfClose
  };
}
