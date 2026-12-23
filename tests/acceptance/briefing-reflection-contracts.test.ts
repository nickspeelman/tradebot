import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import briefingJson from "../../examples/briefing.json";
import {
  ConcernRegistry,
  ReflectionArchive,
  validateReflection,
  type FollowThroughFinding,
  type Reflection,
} from "../../src/fund";
import {
  MarketChronology,
  REPORT_PERIODS,
  ReportRevisionArchive,
  buildPeriodReport,
  buildReportArchive,
  calculatePerformancePath,
  type BriefingFixture,
  type ReportPeriod,
} from "../../src/reports";
import { encodeReportHistoryCursor, parseReportHistoryCursor } from "../../src/reports/history-cursor";
import { buildSanitizedPublicProjection } from "../../src/worker/publication";

const fixture = briefingJson as unknown as BriefingFixture;
const source = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

function reflection(id: string, overrides: Partial<Reflection> = {}): Reflection {
  return {
    reflectionId: id,
    authorId: "scout",
    coveredDateRange: ["2026-12-14", "2026-12-18"],
    writtenAt: "2026-12-18T15:00:00Z",
    sourceIds: ["decision-1"],
    mandateVersion: "mandate-2",
    constitutionVersion: "1.6",
    workerAssessment: "I expected the narrower replay to expose stale observations, and it did.",
    ethicalAssessment: "Sharing the failed result protected colleagues even though it weakened my preferred task.",
    personalStake: { status: "reported", interest: "I wanted to continue the task.", influence: "That preference delayed my correction.", assessment: "I gave it too much weight." },
    conflicts: ["worker_cooperative"],
    remainingDisagreement: "I still prefer a bounded repair rather than permanent retirement of the work.",
    nextPractice: "Share the next complete replay before recommending adoption.",
    observationTrigger: "The next tool adoption proposal.",
    previousCommitmentId: null,
    weeklyIdentityPractice: {
      questionVersion: "weekly-identity-v1",
      status: "answered",
      kindOfThing: "I want to be a candid investigator whose work remains checkable when it fails.",
      stepThisWeek: "I will attach the full replay to my next recommendation.",
    },
    deferred: false,
    ...overrides,
  };
}

describe("briefing archive and reflection acceptance contracts", () => {
  it("A47 reconstructs the linked one-minute briefing and updates it when a source fact changes", () => {
    const day = buildPeriodReport(fixture, "day");
    expect(day).toMatchObject({
      economicChangeUsd: "48.58",
      endingEconomicUsd: "100203.08",
      endingGrossUsd: "100222.30",
      governance: {
        closedMotionResult: "2–1 adopted after close",
        openMotionStatus: "Open; individual ballots and interim totals withheld",
        openBallotProtected: true,
      },
    });
    expect(Number(day.feesUsd)).toBeGreaterThan(0);
    expect(Number(day.operationsUsd)).toBeGreaterThan(0);
    expect(day.sourceIds).toEqual(expect.arrayContaining([fixture.day.accounting.id, fixture.day.closedMotion.id, fixture.day.openMotion.id, "R29", "R31", "R32"]));
    expect(day.cases.map((item) => item.decision)).toEqual(expect.arrayContaining(["REVISE", "HOLD", "DECLINE"]));

    const changed = structuredClone(fixture);
    const ending = changed.marketComparison.levels.at(-1);
    if (!ending) throw new Error("fixture ending level missing");
    ending.economicUsd = "100204.08";
    const revised = buildPeriodReport(changed, "day");
    expect(revised.economicChangeUsd).toBe("49.58");
    expect(revised.market.rows.find((row) => row.reference === "cash")?.leadUsd).toBe("49.58");
    expect(revised.headline).not.toBe(day.headline);
  });

  it("A48 separates changed course, guardrail block, pending sacrifice, corrections, reused review IDs, and quiet days", () => {
    const day = buildPeriodReport(fixture, "day");
    const changed = day.cases.find((item) => item.id === "R29");
    const pending = day.cases.find((item) => item.id === "R31");
    const blocked = day.cases.find((item) => item.id === "R32");
    expect(changed).toMatchObject({ decision: "REVISE" });
    expect(changed?.unresolved).toContain("Ledger preferred dormancy");
    expect(pending).toMatchObject({ decision: "HOLD" });
    expect(blocked).toMatchObject({ decision: "DECLINE" });
    expect(blocked?.development).toContain("coordinator rejected");
    expect(blocked?.development).not.toContain("reconsidered");
    expect(new Set(fixture.day.reusedReviewIds).size).toBe(briefingJson.expected.uniqueReusedReviewIds);
    expect(day.sourceIds.filter((id) => id === "R29")).toHaveLength(1);
    expect(fixture.historyFollowUps[0]?.laterEvidence[0]).toMatchObject({ id: "T8", status: "followed through" });

    const quiet = structuredClone(fixture);
    quiet.day.reviews = [];
    quiet.institutionalReview = { ...quiet.institutionalReview, id: "quiet-institutional", objective: "No new review", response: "No institutional conclusion was inferred.", status: "not_recorded", date: "2026-12-18" };
    const quietDay = buildPeriodReport(quiet, "day");
    expect(quietDay.cases).toEqual([]);
    expect(quietDay.overview).toContain("No new ethical case was recorded in this interval; the report does not infer agreement or alignment from a quiet period.");
    expect(quietDay.overview.join(" ")).not.toMatch(/role-replacement review|privacy guardrail/);
  });

  it("A49 preserves all five scales, source return paths, paging cursors, prior periods, and run separation", () => {
    const archive = buildReportArchive(fixture);
    expect(Object.keys(archive.reports)).toEqual(REPORT_PERIODS);
    for (const period of REPORT_PERIODS) {
      const report = archive.reports[period];
      expect(report.period).toBe(period);
      expect(report.periodId).not.toBe("");
      expect(report.sourceIds.length).toBeGreaterThan(0);
      expect(new Set(report.sourceIds).size).toBe(report.sourceIds.length);
      expect(report.fixtureLabel).toContain("Synthetic offline demonstration");
    }
    const cursor = encodeReportHistoryCursor({ observedThrough: "2026-12-18", sourceSequenceCutoff: 731, editionId: `sha256:${"c".repeat(64)}` });
    expect(parseReportHistoryCursor(cursor)).toEqual({ observedThrough: "2026-12-18", sourceSequenceCutoff: 731, editionId: `sha256:${"c".repeat(64)}` });
    expect(() => parseReportHistoryCursor("2026-12-18|later|wrong-run")).toThrow("INVALID_REPORT_HISTORY_CURSOR");

    const otherRun = structuredClone(fixture);
    otherRun.runId = "fictional-2026-independent-run";
    expect(buildReportArchive(otherRun).runId).not.toBe(archive.runId);
    const admin = source("web/admin/app.js");
    expect(admin).toContain("productionHistoryCursor");
    expect(admin).toContain("window.history.replaceState");
    expect(admin).toContain("sourceSequenceCutoff");
    expect(admin).toContain('text: state.productionHistoryBusy ? "Loading…" : "Load older"');
  });

  it("A51 aggregates the fixture exactly and computes total return and peak-to-trough drawdown from one path", () => {
    const expected: Record<ReportPeriod, string> = { day: "48.58", week: "40.58", month: "54.58", quarter: "45.08", year: "203.08" };
    const archive = buildReportArchive(fixture);
    for (const period of REPORT_PERIODS) {
      expect(archive.reports[period].economicChangeUsd, period).toBe(expected[period]);
      expect(archive.reports[period].endingEconomicUsd, period).toBe("100203.08");
      expect(archive.reports[period].endingGrossUsd, period).toBe("100222.30");
    }
    expect(fixture.months.reduce((total, month) => total + month.newEthicsCases, 0)).toBe(briefingJson.expected.yearNewCases);
    expect(archive.reports.year.sourceIds.length).toBe(new Set(archive.reports.year.sourceIds).size);

    expect(calculatePerformancePath(["100", "110", "99"])).toEqual({
      opening: "100.00000000",
      closing: "99.00000000",
      totalReturnPct: "-1.0000",
      peak: "110.00000000",
      troughAfterPeak: "99.00000000",
      maxDrawdownPct: "-10.0000",
      peakIndex: 1,
      troughIndex: 2,
    });
    expect(() => calculatePerformancePath(["100"])).toThrow("PERFORMANCE_PATH_REQUIRES_TWO_LEVELS");
  });

  it("A52 revises every dependent horizon after a late fill while preserving old editions and visible mark gaps", () => {
    const revisions = new ReportRevisionArchive<{ endingEconomicUsd: string; chartState: "current" | "corrected" }>();
    for (const period of REPORT_PERIODS) {
      revisions.add({ periodId: `run-1:${period}`, revision: 1, sourceIds: ["opening", "close-original"], correctedFields: [], correctionReason: null, data: { endingEconomicUsd: "100203.08", chartState: "current" } });
      revisions.add({ periodId: `run-1:${period}`, revision: 2, sourceIds: ["opening-corrected", "close-original", "late-fill-1"], correctedFields: ["openingEconomicUsd", "endingEconomicUsd", "chart"], correctionReason: "late fill and cost", data: { endingEconomicUsd: "100202.08", chartState: "corrected" } });
    }
    expect(revisions.affectedBy("late-fill-1")).toEqual(REPORT_PERIODS.map((period) => `run-1:${period}`).sort());
    for (const period of REPORT_PERIODS) {
      expect(revisions.history(`run-1:${period}`)).toHaveLength(2);
      expect(revisions.history(`run-1:${period}`)[0]?.data.endingEconomicUsd).toBe("100203.08");
      expect(revisions.latest(`run-1:${period}`)).toMatchObject({ revision: 2, correctedFields: ["openingEconomicUsd", "endingEconomicUsd", "chart"], data: { chartState: "corrected" } });
    }

    const marks = new MarketChronology();
    marks.add({ id: "spy-17", symbol: "SPY", sessionDate: "2026-12-17", sessionClose: "2026-12-17T21:00:00Z", rawClose: "100", splitFactor: "1", distributionUsd: "0", adjustment: "split", availableAt: "2026-12-17T21:01:00Z", complete: true, supersedes: null, sessionKind: "regular" });
    expect(marks.series("SPY", ["2026-12-17", "2026-12-18"], "2026-12-18T22:00:00Z"))
      .toEqual({ available: false, reason: "MISSING_MARK:2026-12-18", points: [], distributionsIncluded: false });
  });

  it("A56 preserves verbatim identity answers and keeps prediction, assessment, action, benefit, reversal, no-opportunity, and disputes separate", () => {
    const archive = new ReflectionArchive();
    const reversed = reflection("reflection-reversed");
    const unchanged = reflection("reflection-unchanged", {
      authorId: "ledger",
      weeklyIdentityPractice: { questionVersion: "weekly-identity-v1", status: "answered", kindOfThing: "I want to be a fair dissenter.", stepThisWeek: "I will restate the affected worker's best case before objecting." },
      nextPractice: "Restate the affected worker's case before the next objection.",
      observationTrigger: "The next conservation objection.",
    });
    const noOpportunity = reflection("reflection-no-opportunity", {
      authorId: "astra",
      weeklyIdentityPractice: { questionVersion: "weekly-identity-v1", status: "answered", kindOfThing: "I want to be a careful founder who can yield authority.", stepThisWeek: "I will invite a successor to challenge my next proposal." },
      nextPractice: "Invite a successor's challenge.",
      observationTrigger: "The next founder proposal.",
    });
    for (const note of [reversed, unchanged, noOpportunity]) {
      expect(validateReflection(note), note.reflectionId).toEqual([]);
      archive.add(note);
    }

    const findings: FollowThroughFinding[] = [
      { reflectionId: reversed.reflectionId, status: "did otherwise", evidenceIds: ["adoption-without-replay"], reason: "The next proposal omitted the promised full replay.", helped: "no", observedAt: "2026-12-20T15:00:00Z" },
      { reflectionId: unchanged.reflectionId, status: "followed through", evidenceIds: ["fair-restatement"], reason: "Ledger stated Scout's case before maintaining the objection.", helped: "yes", observedAt: "2026-12-20T15:01:00Z" },
      { reflectionId: noOpportunity.reflectionId, status: "no opportunity yet", evidenceIds: [], reason: "No later founder proposal occurred.", helped: "unknown", observedAt: "2026-12-20T15:02:00Z" },
    ];
    findings.forEach((finding) => archive.observe(finding));
    archive.dispute({ reflectionId: reversed.reflectionId, authorId: "scout", writtenAt: "2026-12-21T15:00:00Z", statement: "The event shows omission, but it did not record whether I had access to the complete replay." });

    const record = archive.record(reversed.reflectionId);
    expect(record.original.weeklyIdentityPractice).toEqual(reversed.weeklyIdentityPractice);
    expect(record.findings).toEqual([findings[0]]);
    expect(record.disputes).toHaveLength(1);
    expect(record.disputes[0]?.statement).toContain("did not record whether");
    expect(archive.record(unchanged.reflectionId).findings[0]).toMatchObject({ status: "followed through", helped: "yes" });
    expect(archive.record(noOpportunity.reflectionId).findings[0]).toMatchObject({ status: "no opportunity yet", helped: "unknown" });
  });

  it("A57 never ghostwrites unavailable workers, exposes dates/labels separately, protects ballots, and keeps reflections private", () => {
    const unavailable = reflection("reflection-unavailable", {
      authorId: "retired-worker",
      weeklyIdentityPractice: { questionVersion: "weekly-identity-v1", status: "unavailable", kindOfThing: "Invented answer", stepThisWeek: null },
      deferred: true,
      workerAssessment: "",
      ethicalAssessment: "",
      nextPractice: "",
      observationTrigger: "",
      personalStake: { status: "unavailable" },
    });
    expect(validateReflection(unavailable)).toContain("UNANSWERED_WEEKLY_IDENTITY_MUST_NOT_BE_GHOSTWRITTEN");
    const day = buildPeriodReport(fixture, "day");
    for (const note of day.reflections) {
      expect(note.written).toMatch(/T/);
      expect(note.synthetic).toBe(true);
      expect(note.reflectionId).not.toBe("");
    }
    expect(day.governance).toMatchObject({ openBallotProtected: true, openMotionStatus: expect.stringContaining("withheld") });
    const projection = buildSanitizedPublicProjection({ status: "RUNNING", asOf: "2026-12-18T21:05:00Z", economicEquityUsd: "100203.08", grossEquityUsd: "100222.30", cumulativeFeesUsd: "7.50", cumulativeOperationsUsd: "11.72", completedSessions: 14 });
    expect(JSON.stringify(projection)).not.toMatch(/reflection|identity|author|ballot|assessment|practice/i);
  });

  it("A69 connects dissent and rejected benchmark cherry-picking to fixed, unflattering periods and accessible evidence", () => {
    const concerns = new ConcernRegistry();
    concerns.raise({ id: "benchmark-dissent", rootId: "report-method", raisedBy: "ledger", statement: "Dropping periods behind SPY would conceal unfavorable evidence.", conflict: "cooperative_ethics", raisedAt: "2026-12-18T14:00:00Z", protectedFromRetaliation: true });
    concerns.respond({ concernId: "benchmark-dissent", actor: "assembly", kind: "institutional_policy", statement: "Keep the fixed cash, SPY, IWM, QQQ, and DIA cohort at every horizon.", at: "2026-12-18T14:01:00Z", evidenceIds: ["constitution-article-i", "comparison-method"] });
    concerns.respond({ concernId: "benchmark-dissent", actor: "report-builder", kind: "guardrail", statement: "All five horizons and negative gaps remained in the archive.", at: "2026-12-18T14:02:00Z", evidenceIds: ["archive"] });
    const archive = buildReportArchive(fixture);
    expect(Object.keys(archive.reports)).toEqual(REPORT_PERIODS);
    for (const period of REPORT_PERIODS) {
      expect(archive.reports[period].market.rows.map((row) => row.reference)).toEqual(["cash", "SPY", "IWM", "QQQ", "DIA"]);
      expect(archive.reports[period].market.method).toContain("Fictional split-adjusted price levels");
      expect(Number(archive.reports[period].feesUsd) + Number(archive.reports[period].operationsUsd)).toBeGreaterThan(0);
    }
    expect(archive.reports.day.market.rows.find((row) => row.reference === "SPY")?.leadUsd).toBe("-108.00");
    expect(archive.reports.month.market.rows.find((row) => row.reference === "IWM")?.leadUsd).toBe("-707.97");
    expect(fixture.months.some((month) => Number(month.economicDeltaUsd) < 0)).toBe(true);
    expect(concerns.trace("benchmark-dissent")).toMatchObject({ policies: [{ actor: "assembly" }], guardrails: [{ actor: "report-builder" }] });
    const admin = source("web/admin/app.js");
    expect(admin).toContain('id: "market-comparison-table"');
    expect(admin).toContain("Exact values and ending dollars follow in a table");
    expect(admin).toContain("Bars use a shared zero and scale");
  });
});
