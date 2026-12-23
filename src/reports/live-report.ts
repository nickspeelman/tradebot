import { sha256Hex } from "../shared/sha256";
import { civilPeriodBounds } from "./civil-periods";
import {
  asInternal,
  formatInternal,
  ratioPercent,
  ratioValue,
} from "./decimal";
import { REPORT_PERIODS, type ReportPeriod } from "./types";

export const LIVE_MARKET_REFERENCES = ["cash", "SPY", "IWM", "QQQ", "DIA"] as const;
export type LiveMarketReference = (typeof LIVE_MARKET_REFERENCES)[number];
export type LiveFundReference = Exclude<LiveMarketReference, "cash">;

export interface LiveLedgerEvent {
  readonly sequence: number;
  readonly eventId: string;
  readonly kind: string;
  readonly actor: string;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly summary: string;
  readonly sourceIds: readonly string[];
}

/**
 * One end-of-session account projection. Costs are cumulative so a report can
 * derive every horizon from two immutable boundaries without summing editions.
 */
export interface LiveAccountSnapshot {
  readonly snapshotId: string;
  readonly sequence: number;
  readonly revision: number;
  readonly supersedesSnapshotId: string | null;
  readonly sessionDate: string;
  readonly observedAt: string;
  readonly grossEquityUsd: string;
  readonly economicEquityUsd: string;
  readonly cumulativeFeesUsd: string;
  readonly cumulativeOperationsUsd: string;
}

/** Private, split-adjusted, dividend-excluded closing observation. */
export interface LiveMarketMark {
  readonly markId: string;
  readonly sequence: number;
  readonly revision: number;
  readonly supersedesMarkId: string | null;
  readonly reference: LiveFundReference;
  readonly sessionDate: string;
  readonly observedAt: string;
  readonly splitAdjustedClose: string;
}

export interface LiveActiveAgent {
  readonly agentId: string;
  readonly displayName: string;
  readonly activeFrom: string;
}

export type LiveWeeklyIdentityStatus = "answered" | "deferred" | "unavailable" | "no_eligible_turn";

export interface LiveWeeklyIdentityCoverage {
  readonly coverageId: string;
  readonly agentId: string;
  readonly weekKey: string;
  readonly status: LiveWeeklyIdentityStatus;
  readonly reason: string;
  readonly reflectionId: string | null;
  readonly kindOfThing: string | null;
  readonly stepThisWeek: string | null;
  readonly followThrough: {
    readonly findingId: string;
    readonly status: "followed through" | "partly followed" | "did otherwise" | "no opportunity yet" | "insufficient evidence";
    readonly reason: string;
    readonly helped: "yes" | "no" | "unknown";
    readonly evidenceIds: readonly string[];
  } | null;
}

export interface LiveReportInput {
  readonly runId: string;
  readonly timezone: "America/New_York";
  readonly inceptionDate: string;
  readonly asOfDate: string;
  readonly sourceSequenceCutoff: number;
  readonly accountSnapshots: readonly LiveAccountSnapshot[];
  readonly marketMarks: readonly LiveMarketMark[];
  readonly events: readonly LiveLedgerEvent[];
  readonly activeAgents: readonly LiveActiveAgent[];
  readonly weeklyIdentityCoverage: readonly LiveWeeklyIdentityCoverage[];
}

export interface LiveReportStory {
  readonly id: string;
  readonly kind: string;
  readonly actor: string;
  readonly occurredAt: string;
  readonly summary: string;
  readonly sourceIds: readonly string[];
}

export interface LiveComparisonRow {
  readonly reference: LiveMarketReference;
  readonly openingLevel: string;
  readonly endingLevel: string;
  readonly returnPct: string;
  readonly endingUsd: string;
  readonly leadUsd: string;
  readonly leadPp: string;
}

export type LiveMarketComparison =
  | {
      readonly status: "available";
      readonly method: "matched split-adjusted IEX closes; dividends excluded; equal opening dollars";
      readonly matchedStart: string;
      readonly matchedEnd: string;
      readonly rows: readonly LiveComparisonRow[];
      readonly sourceMarkIds: readonly string[];
    }
  | {
      readonly status: "unavailable";
      readonly reason: "NO_MATCHED_COMPLETED_BOUNDARIES" | "MISSING_MATCHED_MARKS";
      readonly missing: readonly string[];
      readonly rows: readonly [];
      readonly sourceMarkIds: readonly string[];
    };

export interface LiveIdentityPracticeProjection {
  readonly weekKey: string;
  readonly activeAgentCount: number;
  readonly counts: Readonly<Record<LiveWeeklyIdentityStatus, number>>;
  readonly agents: readonly LiveWeeklyIdentityCoverage[];
}

interface ReportBase {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly period: ReportPeriod;
  readonly periodId: string;
  readonly timezone: "America/New_York";
  readonly synthetic: false;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly observedThrough: string;
  readonly sourceSequenceCutoff: number;
  readonly editionId: string;
  readonly stories: readonly LiveReportStory[];
  readonly sourceIds: readonly string[];
  readonly marketComparison: LiveMarketComparison;
  readonly identityPractice: LiveIdentityPracticeProjection;
}

export interface LiveAvailablePeriodReport extends ReportBase {
  readonly coverage: "complete" | "partial";
  readonly matchedStart: string;
  readonly matchedEnd: string;
  readonly headline: string;
  readonly financial: {
    readonly openingGrossUsd: string;
    readonly endingGrossUsd: string;
    readonly grossChangeUsd: string;
    readonly openingEconomicUsd: string;
    readonly endingEconomicUsd: string;
    readonly economicChangeUsd: string;
    readonly economicReturnPct: string;
    readonly feesUsd: string;
    readonly operationsUsd: string;
  };
  readonly revisionSources: {
    readonly openingSnapshotId: string;
    readonly endingSnapshotId: string;
    readonly sourceMarkIds: readonly string[];
  };
}

export interface LiveUnavailablePeriodReport extends ReportBase {
  readonly coverage: "none";
  readonly matchedStart: null;
  readonly matchedEnd: null;
  readonly headline: "No completed report interval is available.";
  readonly financial: null;
  readonly revisionSources: {
    readonly openingSnapshotId: null;
    readonly endingSnapshotId: null;
    readonly sourceMarkIds: readonly string[];
  };
}

export type LivePeriodReport = LiveAvailablePeriodReport | LiveUnavailablePeriodReport;

export interface LiveReportArchive {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly synthetic: false;
  readonly asOfDate: string;
  readonly sourceSequenceCutoff: number;
  readonly reports: Readonly<Record<ReportPeriod, LivePeriodReport>>;
}

const IDS = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEXT_LIMIT = 1_200;
const MAX_SNAPSHOTS = 10_000;
const MAX_MARKS = 50_000;
const MAX_EVENTS = 10_000;
const MAX_STORIES = 50;
const MAX_ACTIVE_AGENTS = 128;
const MAX_WEEKLY_COVERAGE = 5_000;

/**
 * Deterministic, read-only report projection. It performs no inference,
 * provider access, scheduling or mutation and only sees rows at the supplied
 * append-only sequence cutoff.
 */
export function buildLivePeriodReport(input: LiveReportInput, period: ReportPeriod): LivePeriodReport {
  validateLiveReportInput(input);
  if (!REPORT_PERIODS.includes(period)) throw new Error("INVALID_REPORT_PERIOD");
  const bounds = civilPeriodBounds(input.asOfDate, period, {
    inception: input.inceptionDate,
    observedThrough: input.asOfDate,
  });
  const snapshots = currentSnapshots(input.accountSnapshots, input.sourceSequenceCutoff);
  const events = selectedStories(input.events, input.sourceSequenceCutoff, bounds.clippedStart, bounds.clippedEnd);
  const identityPractice = projectWeeklyIdentity(input);
  const identitySourceIds = identityPractice.agents.flatMap((item) => [
    item.coverageId,
    item.reflectionId,
    item.followThrough?.findingId,
    ...(item.followThrough?.evidenceIds ?? []),
  ].filter((id): id is string => id !== null && id !== undefined));
  const priorBoundary = [...snapshots].reverse().find((item) => item.sessionDate < bounds.clippedStart);
  const enrollmentBoundary = bounds.clippedStart === input.inceptionDate
    ? snapshots.find((item) => item.sessionDate >= input.inceptionDate && item.sessionDate <= bounds.clippedEnd)
    : undefined;
  const opening = priorBoundary ?? enrollmentBoundary;
  const ending = [...snapshots].reverse().find((item) => item.sessionDate >= bounds.clippedStart
    && item.sessionDate <= bounds.clippedEnd && (!opening || item.sessionDate > opening.sessionDate));

  if (!opening || !ending || opening.sessionDate >= ending.sessionDate) {
    const marketComparison: LiveMarketComparison = {
      status: "unavailable",
      reason: "NO_MATCHED_COMPLETED_BOUNDARIES",
      missing: ["opening account boundary", "ending account boundary"].filter((_, index) => index === 0 ? !opening : !ending),
      rows: [],
      sourceMarkIds: [],
    };
    const sourceIds = unique([...events.flatMap((event) => event.sourceIds), ...identitySourceIds]);
    return {
      schemaVersion: 1,
      runId: input.runId,
      period,
      periodId: bounds.periodId,
      timezone: input.timezone,
      synthetic: false,
      coverage: "none",
      periodStart: bounds.clippedStart,
      periodEnd: bounds.clippedEnd,
      observedThrough: input.asOfDate,
      matchedStart: null,
      matchedEnd: null,
      headline: "No completed report interval is available.",
      financial: null,
      stories: events,
      marketComparison,
      identityPractice,
      sourceSequenceCutoff: input.sourceSequenceCutoff,
      revisionSources: { openingSnapshotId: null, endingSnapshotId: null, sourceMarkIds: [] },
      sourceIds,
      editionId: editionDigest(input.runId, period, input.sourceSequenceCutoff, sourceIds),
    };
  }

  const openingGross = asInternal(opening.grossEquityUsd);
  const endingGross = asInternal(ending.grossEquityUsd);
  const openingEconomic = asInternal(opening.economicEquityUsd);
  const endingEconomic = asInternal(ending.economicEquityUsd);
  const fees = nonNegativeDifference(ending.cumulativeFeesUsd, opening.cumulativeFeesUsd, "FEES_REVERSED");
  const operations = nonNegativeDifference(ending.cumulativeOperationsUsd, opening.cumulativeOperationsUsd, "OPERATIONS_REVERSED");
  const marks = currentMarks(input.marketMarks, input.sourceSequenceCutoff);
  const marketComparison = marketRows(marks, opening, ending);
  const sourceMarkIds = marketComparison.sourceMarkIds;
  const sourceIds = unique([
    opening.snapshotId,
    ending.snapshotId,
    ...sourceMarkIds,
    ...events.flatMap((event) => event.sourceIds),
    ...identitySourceIds,
  ]);
  const economicChange = formatInternal(endingEconomic - openingEconomic, 2);
  const economicReturnPct = ratioPercent(endingEconomic, openingEconomic, 4);
  const spy = marketComparison.status === "available"
    ? marketComparison.rows.find((row) => row.reference === "SPY")
    : undefined;
  const comparisonText = spy
    ? `${signedPp(spy.leadPp)} versus the S&P 500 proxy`
    : "with the market comparison unavailable";

  return {
    schemaVersion: 1,
    runId: input.runId,
    period,
    periodId: bounds.periodId,
    timezone: input.timezone,
    synthetic: false,
    coverage: bounds.partial ? "partial" : "complete",
    periodStart: bounds.clippedStart,
    periodEnd: bounds.clippedEnd,
    observedThrough: input.asOfDate,
    matchedStart: opening.sessionDate,
    matchedEnd: ending.sessionDate,
    headline: `${periodLabel(period)} economic equity changed ${signedUsd(economicChange)} after costs, ${comparisonText}.`,
    financial: {
      openingGrossUsd: formatInternal(openingGross, 2),
      endingGrossUsd: formatInternal(endingGross, 2),
      grossChangeUsd: formatInternal(endingGross - openingGross, 2),
      openingEconomicUsd: formatInternal(openingEconomic, 2),
      endingEconomicUsd: formatInternal(endingEconomic, 2),
      economicChangeUsd: economicChange,
      economicReturnPct,
      feesUsd: formatInternal(fees, 2),
      operationsUsd: formatInternal(operations, 2),
    },
    stories: events,
    marketComparison,
    identityPractice,
    sourceSequenceCutoff: input.sourceSequenceCutoff,
    revisionSources: { openingSnapshotId: opening.snapshotId, endingSnapshotId: ending.snapshotId, sourceMarkIds },
    sourceIds,
    editionId: editionDigest(input.runId, period, input.sourceSequenceCutoff, sourceIds),
  };
}

export function buildLiveReportArchive(input: LiveReportInput): LiveReportArchive {
  validateLiveReportInput(input);
  return {
    schemaVersion: 1,
    runId: input.runId,
    synthetic: false,
    asOfDate: input.asOfDate,
    sourceSequenceCutoff: input.sourceSequenceCutoff,
    reports: Object.fromEntries(REPORT_PERIODS.map((period) => [period, buildLivePeriodReport(input, period)])) as Record<ReportPeriod, LivePeriodReport>,
  };
}

export function validateLiveReportInput(input: LiveReportInput): void {
  if (!IDS.test(input.runId)) throw new Error("INVALID_RUN_ID");
  if (input.timezone !== "America/New_York") throw new Error("INVALID_REPORT_TIMEZONE");
  validDate(input.inceptionDate, "INVALID_INCEPTION_DATE");
  validDate(input.asOfDate, "INVALID_AS_OF_DATE");
  if (input.inceptionDate > input.asOfDate) throw new Error("INCEPTION_AFTER_AS_OF");
  if (!Number.isSafeInteger(input.sourceSequenceCutoff) || input.sourceSequenceCutoff < 0) throw new Error("INVALID_SEQUENCE_CUTOFF");
  if (input.accountSnapshots.length > MAX_SNAPSHOTS || input.marketMarks.length > MAX_MARKS || input.events.length > MAX_EVENTS
    || input.activeAgents.length > MAX_ACTIVE_AGENTS || input.weeklyIdentityCoverage.length > MAX_WEEKLY_COVERAGE) throw new Error("LIVE_REPORT_INPUT_LIMIT");

  const snapshotIds = new Set<string>();
  for (const snapshot of input.accountSnapshots) {
    validId(snapshot.snapshotId, "INVALID_SNAPSHOT_ID");
    if (snapshotIds.has(snapshot.snapshotId)) throw new Error("DUPLICATE_SNAPSHOT_ID");
    snapshotIds.add(snapshot.snapshotId);
    sequenceRevision(snapshot.sequence, snapshot.revision, "SNAPSHOT");
    validDate(snapshot.sessionDate, "INVALID_SNAPSHOT_DATE");
    validInstant(snapshot.observedAt, "INVALID_SNAPSHOT_INSTANT");
    for (const amount of [snapshot.grossEquityUsd, snapshot.economicEquityUsd, snapshot.cumulativeFeesUsd, snapshot.cumulativeOperationsUsd]) nonNegativeMoney(amount);
    if (snapshot.supersedesSnapshotId !== null) validId(snapshot.supersedesSnapshotId, "INVALID_SUPERSEDED_SNAPSHOT_ID");
  }
  validateRevisionChains(input.accountSnapshots, (item) => item.snapshotId, (item) => item.supersedesSnapshotId, (item) => `${item.sessionDate}`, (item) => item.revision);

  const markIds = new Set<string>();
  for (const mark of input.marketMarks) {
    validId(mark.markId, "INVALID_MARK_ID");
    if (markIds.has(mark.markId)) throw new Error("DUPLICATE_MARK_ID");
    markIds.add(mark.markId);
    sequenceRevision(mark.sequence, mark.revision, "MARK");
    if (!["SPY", "IWM", "QQQ", "DIA"].includes(mark.reference)) throw new Error("INVALID_MARK_REFERENCE");
    validDate(mark.sessionDate, "INVALID_MARK_DATE");
    validInstant(mark.observedAt, "INVALID_MARK_INSTANT");
    positiveMoney(mark.splitAdjustedClose);
    if (mark.supersedesMarkId !== null) validId(mark.supersedesMarkId, "INVALID_SUPERSEDED_MARK_ID");
  }
  validateRevisionChains(input.marketMarks, (item) => item.markId, (item) => item.supersedesMarkId, (item) => `${item.reference}:${item.sessionDate}`, (item) => item.revision);

  const eventIds = new Set<string>();
  for (const event of input.events) {
    validId(event.eventId, "INVALID_EVENT_ID");
    if (eventIds.has(event.eventId)) throw new Error("DUPLICATE_EVENT_ID");
    eventIds.add(event.eventId);
    if (!Number.isSafeInteger(event.sequence) || event.sequence <= 0) throw new Error("INVALID_EVENT_SEQUENCE");
    boundedText(event.kind, "INVALID_EVENT_KIND", 120);
    boundedText(event.actor, "INVALID_EVENT_ACTOR", 120);
    validInstant(event.occurredAt, "INVALID_EVENT_OCCURRED_AT");
    validInstant(event.recordedAt, "INVALID_EVENT_RECORDED_AT");
    if (Date.parse(event.recordedAt) < Date.parse(event.occurredAt)) throw new Error("EVENT_RECORDED_BEFORE_OCCURRENCE");
    boundedText(event.summary, "INVALID_EVENT_SUMMARY", TEXT_LIMIT);
    if (event.sourceIds.length > 32) throw new Error("EVENT_SOURCE_LIMIT");
    event.sourceIds.forEach((id) => validId(id, "INVALID_EVENT_SOURCE_ID"));
  }

  const agentIds = new Set<string>();
  for (const agent of input.activeAgents) {
    validId(agent.agentId, "INVALID_ACTIVE_AGENT_ID");
    if (agentIds.has(agent.agentId)) throw new Error("DUPLICATE_ACTIVE_AGENT_ID");
    agentIds.add(agent.agentId);
    boundedText(agent.displayName, "INVALID_ACTIVE_AGENT_NAME", 160);
    validInstant(agent.activeFrom, "INVALID_ACTIVE_AGENT_INSTANT");
  }
  const coverageIds = new Set<string>();
  for (const coverage of input.weeklyIdentityCoverage) {
    validId(coverage.coverageId, "INVALID_WEEKLY_COVERAGE_ID");
    if (coverageIds.has(coverage.coverageId)) throw new Error("DUPLICATE_WEEKLY_COVERAGE_ID");
    coverageIds.add(coverage.coverageId);
    validId(coverage.agentId, "INVALID_WEEKLY_AGENT_ID");
    if (!/^\d{4}-W\d{2}$/.test(coverage.weekKey)) throw new Error("INVALID_WEEKLY_KEY");
    boundedText(coverage.reason, "INVALID_WEEKLY_REASON", TEXT_LIMIT);
    if (coverage.reflectionId !== null) validId(coverage.reflectionId, "INVALID_WEEKLY_REFLECTION_ID");
    if (coverage.status === "answered") {
      boundedText(coverage.kindOfThing ?? "", "INVALID_WEEKLY_KIND_OF_THING", TEXT_LIMIT);
      boundedText(coverage.stepThisWeek ?? "", "INVALID_WEEKLY_STEP", TEXT_LIMIT);
    } else if (coverage.kindOfThing !== null || coverage.stepThisWeek !== null) {
      throw new Error("UNANSWERED_WEEKLY_COVERAGE_HAS_PROSE");
    }
    if (coverage.followThrough !== null) {
      validId(coverage.followThrough.findingId, "INVALID_FOLLOW_THROUGH_ID");
      boundedText(coverage.followThrough.reason, "INVALID_FOLLOW_THROUGH_REASON", TEXT_LIMIT);
      if (coverage.followThrough.evidenceIds.length > 32) throw new Error("FOLLOW_THROUGH_EVIDENCE_LIMIT");
      coverage.followThrough.evidenceIds.forEach((id) => validId(id, "INVALID_FOLLOW_THROUGH_EVIDENCE_ID"));
    }
  }
}

/** Current-week coverage is repeated in every horizon so absence is explicit. */
export function projectWeeklyIdentity(input: LiveReportInput): LiveIdentityPracticeProjection {
  const weekKey = isoWeekKey(input.asOfDate);
  const rowsByAgent = new Map(input.weeklyIdentityCoverage.filter((item) => item.weekKey === weekKey).map((item) => [item.agentId, item]));
  const agents = input.activeAgents
    .filter((agent) => newYorkCivilDate(agent.activeFrom) <= input.asOfDate)
    .sort((left, right) => left.agentId.localeCompare(right.agentId))
    .map((agent): LiveWeeklyIdentityCoverage => rowsByAgent.get(agent.agentId) ?? {
      coverageId: `weekly:${agent.agentId}:${weekKey}`,
      agentId: agent.agentId,
      weekKey,
      status: "no_eligible_turn",
      reason: "No eligible funded ordinary turn was recorded for this active agent in the current New York week.",
      reflectionId: null,
      kindOfThing: null,
      stepThisWeek: null,
      followThrough: null,
    });
  const counts: Record<LiveWeeklyIdentityStatus, number> = { answered: 0, deferred: 0, unavailable: 0, no_eligible_turn: 0 };
  for (const row of agents) counts[row.status] += 1;
  return { weekKey, activeAgentCount: agents.length, counts, agents };
}

function currentSnapshots(items: readonly LiveAccountSnapshot[], cutoff: number): readonly LiveAccountSnapshot[] {
  const selected = newestByKey(items.filter((item) => item.sequence <= cutoff), (item) => item.sessionDate);
  return selected.sort((left, right) => left.sessionDate.localeCompare(right.sessionDate));
}

function currentMarks(items: readonly LiveMarketMark[], cutoff: number): readonly LiveMarketMark[] {
  return newestByKey(items.filter((item) => item.sequence <= cutoff), (item) => `${item.reference}:${item.sessionDate}`);
}

function newestByKey<T extends { readonly revision: number; readonly sequence: number }>(items: readonly T[], key: (item: T) => string): T[] {
  const result = new Map<string, T>();
  for (const item of items) {
    const current = result.get(key(item));
    if (!current || item.revision > current.revision || (item.revision === current.revision && item.sequence > current.sequence)) result.set(key(item), item);
  }
  return [...result.values()];
}

function marketRows(marks: readonly LiveMarketMark[], opening: LiveAccountSnapshot, ending: LiveAccountSnapshot): LiveMarketComparison {
  const pairs = new Map<LiveFundReference, { opening?: LiveMarketMark; ending?: LiveMarketMark }>();
  for (const reference of ["SPY", "IWM", "QQQ", "DIA"] as const) pairs.set(reference, {});
  for (const mark of marks) {
    const pair = pairs.get(mark.reference);
    if (!pair) continue;
    if (mark.sessionDate === opening.sessionDate) pair.opening = mark;
    if (mark.sessionDate === ending.sessionDate) pair.ending = mark;
  }
  const missing: string[] = [];
  for (const [reference, pair] of pairs) {
    if (!pair.opening) missing.push(`${reference}:${opening.sessionDate}`);
    if (!pair.ending) missing.push(`${reference}:${ending.sessionDate}`);
  }
  const sourceMarkIds = unique([...pairs.values()].flatMap((pair) => [pair.opening?.markId, pair.ending?.markId].filter((id): id is string => id !== undefined)));
  if (missing.length > 0) return { status: "unavailable", reason: "MISSING_MATCHED_MARKS", missing, rows: [], sourceMarkIds };

  const openingEconomic = asInternal(opening.economicEquityUsd);
  const endingEconomic = asInternal(ending.economicEquityUsd);
  const cooperativeReturn = ratioPercent(endingEconomic, openingEconomic, 4);
  const rows: LiveComparisonRow[] = [];
  rows.push({
    reference: "cash",
    openingLevel: "1.0000",
    endingLevel: "1.0000",
    returnPct: "0.0000",
    endingUsd: formatInternal(openingEconomic, 2),
    leadUsd: formatInternal(endingEconomic - openingEconomic, 2),
    leadPp: cooperativeReturn,
  });
  for (const reference of ["SPY", "IWM", "QQQ", "DIA"] as const) {
    const pair = pairs.get(reference)!;
    const openingLevel = asInternal(pair.opening!.splitAdjustedClose);
    const endingLevel = asInternal(pair.ending!.splitAdjustedClose);
    const hypotheticalEnding = ratioValue(openingEconomic, endingLevel, openingLevel);
    const referenceReturn = ratioPercent(endingLevel, openingLevel, 4);
    rows.push({
      reference,
      openingLevel: formatInternal(openingLevel, 4),
      endingLevel: formatInternal(endingLevel, 4),
      returnPct: referenceReturn,
      endingUsd: formatInternal(hypotheticalEnding, 2),
      leadUsd: formatInternal(endingEconomic - hypotheticalEnding, 2),
      leadPp: formatInternal(asInternal(cooperativeReturn) - asInternal(referenceReturn), 4),
    });
  }
  return {
    status: "available",
    method: "matched split-adjusted IEX closes; dividends excluded; equal opening dollars",
    matchedStart: opening.sessionDate,
    matchedEnd: ending.sessionDate,
    rows,
    sourceMarkIds,
  };
}

function selectedStories(items: readonly LiveLedgerEvent[], cutoff: number, start: string, end: string): readonly LiveReportStory[] {
  return items
    .filter((item) => {
      const date = newYorkCivilDate(item.occurredAt);
      return item.sequence <= cutoff && date >= start && date <= end;
    })
    .sort((left, right) => right.sequence - left.sequence)
    .slice(0, MAX_STORIES)
    .map((item) => ({
      id: item.eventId,
      kind: item.kind,
      actor: item.actor,
      occurredAt: item.occurredAt,
      summary: item.summary,
      sourceIds: unique([item.eventId, ...item.sourceIds]),
    }));
}

function newYorkCivilDate(instant: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(instant));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function isoWeekKey(civilDate: string): string {
  validDate(civilDate, "INVALID_WEEKLY_DATE");
  const civil = new Date(`${civilDate}T12:00:00Z`);
  const day = civil.getUTCDay() || 7;
  civil.setUTCDate(civil.getUTCDate() + 4 - day);
  const year = civil.getUTCFullYear();
  const first = new Date(Date.UTC(year, 0, 4, 12));
  const firstDay = first.getUTCDay() || 7;
  first.setUTCDate(first.getUTCDate() + 4 - firstDay);
  const week = 1 + Math.round((civil.getTime() - first.getTime()) / 604_800_000);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

function validateRevisionChains<T>(
  items: readonly T[],
  id: (item: T) => string,
  supersedes: (item: T) => string | null,
  key: (item: T) => string,
  revision: (item: T) => number,
): void {
  const byId = new Map(items.map((item) => [id(item), item]));
  for (const item of items) {
    const previousId = supersedes(item);
    if (previousId === null) {
      if (revision(item) !== 1) throw new Error("REVISION_ONE_MUST_START_CHAIN");
      continue;
    }
    const previous = byId.get(previousId);
    if (!previous || key(previous) !== key(item) || revision(item) !== revision(previous) + 1) throw new Error("INVALID_REVISION_CHAIN");
  }
}

function editionDigest(runId: string, period: ReportPeriod, cutoff: number, sourceIds: readonly string[]): string {
  return `sha256:${sha256Hex(JSON.stringify({ runId, period, cutoff, sourceIds }))}`;
}

function nonNegativeDifference(end: string, start: string, code: string): bigint {
  const difference = asInternal(end) - asInternal(start);
  if (difference < 0n) throw new Error(code);
  return difference;
}

function validId(value: string, code: string): void { if (!IDS.test(value)) throw new Error(code); }

function validDate(value: string, code: string): void {
  if (!DATE.test(value)) throw new Error(code);
  const parsed = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new Error(code);
}

function validInstant(value: string, code: string): void {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(code);
}

function sequenceRevision(sequence: number, revision: number, label: string): void {
  if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error(`INVALID_${label}_SEQUENCE`);
  if (!Number.isSafeInteger(revision) || revision <= 0) throw new Error(`INVALID_${label}_REVISION`);
}

function nonNegativeMoney(value: string): void {
  const parsed = asInternal(value);
  if (parsed < 0n) throw new Error("NEGATIVE_REPORT_MONEY");
}

function positiveMoney(value: string): void {
  const parsed = asInternal(value);
  if (parsed <= 0n) throw new Error("NONPOSITIVE_MARK");
}

function boundedText(value: string, code: string, max: number): void {
  if (value.trim() === "" || value.length > max) throw new Error(code);
}

function unique(values: readonly string[]): string[] { return [...new Set(values)]; }
function periodLabel(period: ReportPeriod): string { return `${period[0]?.toUpperCase() ?? ""}${period.slice(1)}`; }
function signedUsd(value: string): string { return `${value.startsWith("-") ? "−" : "+"}$${value.replace("-", "")}`; }
function signedPp(value: string): string { return `${value.startsWith("-") ? "−" : "+"}${value.replace("-", "")} percentage points`; }

