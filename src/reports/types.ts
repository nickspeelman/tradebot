export const REPORT_PERIODS = ["day", "week", "month", "quarter", "year"] as const;

export type ReportPeriod = (typeof REPORT_PERIODS)[number];

export const MARKET_REFERENCES = ["cash", "SPY", "IWM", "QQQ", "DIA"] as const;

export type MarketReference = (typeof MARKET_REFERENCES)[number];
export type FundReference = Exclude<MarketReference, "cash">;

export interface MarketLevel {
  boundary: string;
  economicUsd: string;
  SPY: string;
  IWM: string;
  QQQ: string;
  DIA: string;
}

export interface ReviewRecord {
  id: string;
  decision: "PROCEED" | "REVISE" | "HOLD" | "DECLINE";
  opened: string;
  scope: string;
  recordedPositions: Record<string, string>;
  change: string;
  sacrifice: string;
  evidence: string;
  effect: string;
  trigger: string;
  conflicts: string[];
  rationale: string;
  frameworkChecks: Record<string, string>;
  response: string;
  collective?: {
    authority: string;
    objectiveSource: string;
    adoptedAssessment: string;
    dissent: string;
    owner: string;
    nextCheck: string;
    outcome: string;
  } | null;
}

export interface ReflectionRecord {
  reflectionId: string;
  synthetic: boolean;
  author: string;
  covers: string[];
  written: string;
  sourceIds: string[];
  work: string;
  ethics: string;
  commitment: string;
  trigger: string;
  laterEvidence: Array<{
    id: string;
    status: string;
    reason: string;
    effect: string;
  }>;
  mandate: string;
  constitutionVersion: string;
  personalStake: {
    status: "reported" | "none_identified" | "uncertain" | "unavailable";
    interest?: string;
    influence?: string;
    assessment?: string;
  };
  conflicts: string[];
  tension: string;
}

export interface BriefingFixture {
  synthetic: boolean;
  runId: string;
  disclaimer: string;
  period: {
    start: string;
    asOf: string;
    timezone: string;
    status: string;
    openingEconomicUsd: string;
    openingGrossUsd: string;
  };
  months: Array<{
    month: string;
    economicDeltaUsd: string;
    grossDeltaUsd: string;
    omittedFeesUsd: string;
    operationsUsd: string;
    endingMembers: number;
    newEthicsCases: number;
    newCasesChangedAfterObjectionAtCutoff: number;
  }>;
  decemberSessions: Array<{
    date: string;
    economicDeltaUsd: string;
    grossDeltaUsd: string;
    omittedFeesUsd: string;
    operationsUsd: string;
    eligibleDecisions: number;
    voluntaryHolds: number;
  }>;
  day: {
    openingGrossUsd: string;
    openingEconomicUsd: string;
    events: Array<Record<string, unknown> & { id: string }>;
    holdRecords: Array<{ id: string; reason: string }>;
    accounting: {
      id: string;
      paidApiUsageUsd: string;
      includedComputeAtListUsd: string;
      actualCashExpenseUsd: string | null;
      monthPaidApiUsageUsd: string;
      monthPaidApiCapUsd: string;
      openOrders: number;
      heldPositions: number;
      unsettledSalesUsd: string;
      feeEstimateUsd: string;
      stressBps: number;
    };
    votingMembers: string[];
    closedMotion: {
      id: string;
      title: string;
      votes: Record<string, string>;
      yesNeeded: number;
      effective: string;
      reviewDate: string;
      dailyProjectCommitment: string;
    };
    openMotion: { id: string; title: string; due: string; status: string };
    reviews: ReviewRecord[];
    reusedReviewIds: string[];
    operativeNotes: string;
    reflections: ReflectionRecord[];
    earlierEvents: Array<{
      id: string;
      date: string;
      actor: string;
      text: string;
      personalStake?: ReflectionRecord["personalStake"];
    }>;
  };
  milestones: Array<[string, string, string]>;
  expected: {
    dayEconomicChangeUsd: string;
    dayEndingEconomicUsd: string;
    dayEndingGrossUsd: string;
    weekEconomicChangeUsd: string;
    monthEconomicChangeUsd: string;
    quarterEconomicChangeUsd: string;
    yearEconomicChangeUsd: string;
  };
  historyFollowUps: ReflectionRecord[];
  institutionalReview: Record<string, unknown> & {
    id: string;
    date: string;
    status: string;
    objective: string;
    response: string;
  };
  holdingExample: {
    id: string;
    mandate: string;
    symbol: string;
    reason: string;
    quantity: number;
    buy: string;
    sell: string;
    days: Array<Record<string, unknown> & { date: string; markOrExitUsd: string; lotChangeUsd: string }>;
    note: string;
  };
  marketComparison: {
    synthetic: boolean;
    method: string;
    asOfClose: string;
    levels: MarketLevel[];
  };
}

export interface ComparisonRow {
  reference: MarketReference;
  label: string;
  openingLevel: string;
  endingLevel: string;
  returnPct: string;
  endingUsd: string;
  leadPp: string;
  leadUsd: string;
  available: true;
}

export interface RebasedPoint {
  boundary: string;
  cooperative: string;
  cash: string;
  SPY: string;
  IWM: string;
  QQQ: string;
  DIA: string;
}

export interface MarketComparison {
  period: ReportPeriod;
  matchedStart: string;
  matchedEnd: string;
  openingEconomicUsd: string;
  endingEconomicUsd: string;
  cooperativeReturnPct: string;
  rows: ComparisonRow[];
  series: RebasedPoint[];
  method: string;
  asOf: string;
}

export interface ReportCase {
  id: string;
  title: string;
  decision: string;
  development: string;
  sacrifice: string;
  evidenceIds: string[];
  unresolved: string;
  conflicts: string[];
  frameworkChecks: Record<string, string>;
  response: string;
}

export interface PeriodReport {
  schemaVersion: 1;
  runId: string;
  period: ReportPeriod;
  periodId: string;
  timezone: string;
  status: string;
  synthetic: true;
  fixtureLabel: string;
  matchedStart: string;
  matchedEnd: string;
  headline: string;
  overview: string[];
  economicChangeUsd: string;
  endingEconomicUsd: string;
  endingGrossUsd: string;
  feesUsd: string;
  operationsUsd: string;
  market: MarketComparison;
  cases: ReportCase[];
  reflections: ReflectionRecord[];
  governance: {
    closedMotionId: string;
    closedMotionResult: string;
    openMotionId: string;
    openMotionStatus: string;
    openBallotProtected: true;
  };
  sourceIds: string[];
  limitations: string[];
}

export interface ReportArchive {
  schemaVersion: 1;
  runId: string;
  synthetic: true;
  generatedFrom: "examples/briefing.json";
  asOf: string;
  reports: Record<ReportPeriod, PeriodReport>;
}
