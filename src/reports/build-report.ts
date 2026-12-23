import { addMany, asInternal, formatInternal } from "./decimal.js";
import { calculateMarketComparison } from "./market-comparison.js";
import { resolvePeriodWindow } from "./periods.js";
import {
  REPORT_PERIODS,
  type BriefingFixture,
  type PeriodReport,
  type ReflectionRecord,
  type ReportArchive,
  type ReportCase,
  type ReportPeriod,
  type ReviewRecord
} from "./types.js";

const FIXTURE_LABEL = "Synthetic offline demonstration · not production history";

function sourceIds(text: string): string[] {
  return [...new Set(text.match(/\b[A-Z]\d+\b/g) ?? [])];
}

function reviewCase(review: ReviewRecord): ReportCase {
  const dissent = review.collective?.dissent;
  return {
    id: review.id,
    title: review.scope,
    decision: review.decision,
    development: review.change,
    sacrifice: review.sacrifice,
    evidenceIds: [...new Set([review.id, ...sourceIds(review.evidence), ...sourceIds(review.effect)])],
    unresolved: dissent ? `${dissent} ${review.trigger}` : review.trigger,
    conflicts: review.conflicts,
    frameworkChecks: review.frameworkChecks,
    response: review.response
  };
}

function institutionalCase(input: BriefingFixture): ReportCase {
  const review = input.institutionalReview;
  const checks = review["frameworkChecks"];
  return {
    id: review.id,
    title: String(review["objective"]),
    decision: String(review["status"]).toUpperCase(),
    development: String(review["response"]),
    sacrifice: "The cooperative accepted less retained context to protect candid dissent while preserving the required audit record.",
    evidenceIds: [review.id],
    unresolved: String(review["review"] ?? "Outcome not yet established."),
    conflicts: Array.isArray(review["conflicts"]) ? review["conflicts"].map(String) : [],
    frameworkChecks: typeof checks === "object" && checks !== null
      ? Object.fromEntries(Object.entries(checks).map(([key, value]) => [key, String(value)]))
      : {},
    response: String(review["response"])
  };
}

function reportCases(input: BriefingFixture, period: ReportPeriod): ReportCase[] {
  const daily = input.day.reviews.map(reviewCase);
  if (period === "day" || period === "week") return daily;
  return [institutionalCase(input), ...daily];
}

function reportReflections(input: BriefingFixture, period: ReportPeriod): ReflectionRecord[] {
  if (period === "day") return input.day.reflections;
  return [...input.historyFollowUps, ...input.day.reflections];
}

function currentGross(input: BriefingFixture): string {
  return formatInternal(
    asInternal(input.period.openingGrossUsd) + input.months.reduce((sum, month) => sum + asInternal(month.grossDeltaUsd), 0n),
    2
  );
}

function selectedSessions(input: BriefingFixture, period: ReportPeriod): BriefingFixture["decemberSessions"] {
  if (period === "day") return input.decemberSessions.slice(-1);
  if (period === "week") return input.decemberSessions.filter((session) => session.date >= "2026-12-14");
  return input.decemberSessions;
}

function periodCosts(input: BriefingFixture, period: ReportPeriod): { fees: string; operations: string } {
  if (period === "day" || period === "week" || period === "month") {
    const sessions = selectedSessions(input, period);
    return {
      fees: addMany(sessions.map((session) => session.omittedFeesUsd)),
      operations: addMany(sessions.map((session) => session.operationsUsd))
    };
  }
  const months = period === "quarter" ? input.months.filter((month) => month.month >= "2026-10") : input.months;
  return {
    fees: addMany(months.map((month) => month.omittedFeesUsd)),
    operations: addMany(months.map((month) => month.operationsUsd))
  };
}

function signedMoney(value: string): string {
  return `${value.startsWith("-") ? "−" : "+"}$${value.replace("-", "")}`;
}

function headline(period: ReportPeriod, change: string, spyGap: string): string {
  const result = Number(change) >= 0 ? "gained" : "lost";
  const comparison = Number(spyGap) >= 0 ? "ahead of" : "behind";
  return `${period[0]?.toUpperCase() ?? ""}${period.slice(1)}: the cooperative ${result} ${signedMoney(change)} after costs and finished ${Math.abs(Number(spyGap)).toFixed(4)} percentage points ${comparison} SPY.`;
}

function closedMotionResult(input: BriefingFixture): string {
  const votes = Object.values(input.day.closedMotion.votes);
  const yes = votes.filter((vote) => vote === "yes").length;
  const no = votes.filter((vote) => vote === "no").length;
  return `${yes}–${no} adopted after close`;
}

export function buildPeriodReport(input: BriefingFixture, period: ReportPeriod): PeriodReport {
  if (!input.synthetic) throw new Error("The offline report builder requires an explicitly synthetic fixture");
  const window = resolvePeriodWindow(input, period);
  const market = calculateMarketComparison(input, period);
  const economicChange = formatInternal(asInternal(window.ending.economicUsd) - asInternal(window.opening.economicUsd), 2);
  const spy = market.rows.find((row) => row.reference === "SPY");
  if (!spy) throw new Error("SPY comparison is required");
  const costs = periodCosts(input, period);
  const cases = reportCases(input, period);
  const reflections = reportReflections(input, period);
  const caseOverview = cases.length === 0
    ? ["No new ethical case was recorded in this interval; the report does not infer agreement or alignment from a quiet period."]
    : [
        `The role-replacement review changed course to a seven-day reassignment; a resource-conservation dissent remains unresolved.`,
        `A privacy guardrail blocked disclosure independently of any worker reconsideration.`,
      ];

  return {
    schemaVersion: 1,
    runId: input.runId,
    period,
    periodId: window.periodId,
    timezone: input.period.timezone,
    status: input.period.status,
    synthetic: true,
    fixtureLabel: FIXTURE_LABEL,
    matchedStart: window.opening.boundary,
    matchedEnd: window.ending.boundary,
    headline: headline(period, economicChange, spy.leadPp),
    overview: [
      `Economic equity moved ${signedMoney(economicChange)} to $${market.endingEconomicUsd}; gross equity was $${currentGross(input)}.`,
      `The assembly adopted ${input.day.closedMotion.id} ${closedMotionResult(input)} while ${input.day.openMotion.id} remained open with no interim ballot totals.`,
      ...caseOverview,
    ],
    economicChangeUsd: economicChange,
    endingEconomicUsd: market.endingEconomicUsd,
    endingGrossUsd: currentGross(input),
    feesUsd: costs.fees,
    operationsUsd: costs.operations,
    market,
    cases,
    reflections,
    governance: {
      closedMotionId: input.day.closedMotion.id,
      closedMotionResult: closedMotionResult(input),
      openMotionId: input.day.openMotion.id,
      openMotionStatus: "Open; individual ballots and interim totals withheld",
      openBallotProtected: true
    },
    sourceIds: [...new Set([
      input.day.accounting.id,
      input.day.closedMotion.id,
      input.day.openMotion.id,
      ...cases.flatMap((item) => item.evidenceIds),
      ...reflections.flatMap((item) => [item.reflectionId, ...item.sourceIds])
    ])],
    limitations: [
      input.disclaimer,
      "Market references use fictional split-adjusted price levels with dividends excluded.",
      "Paper fills and IEX observations do not establish attainable real-market performance.",
      "Recorded recommendations, assembly policy, coordinator enforcement and outcomes are shown separately."
    ]
  };
}

export function buildReportArchive(input: BriefingFixture): ReportArchive {
  const reports = Object.fromEntries(
    REPORT_PERIODS.map((period) => [period, buildPeriodReport(input, period)])
  ) as Record<ReportPeriod, PeriodReport>;
  return {
    schemaVersion: 1,
    runId: input.runId,
    synthetic: true,
    generatedFrom: "examples/briefing.json",
    asOf: input.period.asOf,
    reports
  };
}
