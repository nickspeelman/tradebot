import { describe, expect, it } from "vitest";
import {
  buildLivePeriodReport,
  buildLiveReportArchive,
  type LiveAccountSnapshot,
  type LiveMarketMark,
  type LiveReportInput,
} from "../../src/reports/live-report";

const boundaries = [
  ["2025-12-31", "100000.00", "100000.00", "0.00", "0.00"],
  ["2026-09-30", "100080.00", "100050.00", "8.00", "22.00"],
  ["2026-11-30", "100150.00", "100100.00", "12.00", "38.00"],
  ["2026-12-20", "100220.00", "100150.00", "16.00", "54.00"],
  ["2026-12-21", "100270.00", "100190.00", "18.00", "62.00"],
  ["2026-12-22", "100300.00", "100200.00", "20.00", "80.00"],
] as const;

function snapshots(): LiveAccountSnapshot[] {
  return boundaries.map(([sessionDate, gross, economic, fees, operations], index) => ({
    snapshotId: `account:${sessionDate}:r1`,
    sequence: index + 1,
    revision: 1,
    supersedesSnapshotId: null,
    sessionDate,
    observedAt: `${sessionDate}T21:05:00Z`,
    grossEquityUsd: gross,
    economicEquityUsd: economic,
    cumulativeFeesUsd: fees,
    cumulativeOperationsUsd: operations,
  }));
}

function marks(): LiveMarketMark[] {
  const starts = { SPY: "500", IWM: "200", QQQ: "400", DIA: "390" } as const;
  return boundaries.flatMap(([sessionDate], boundaryIndex) => (Object.keys(starts) as (keyof typeof starts)[]).map((reference, referenceIndex) => ({
    markId: `mark:${reference}:${sessionDate}:r1`,
    sequence: 100 + boundaryIndex * 4 + referenceIndex,
    revision: 1,
    supersedesMarkId: null,
    reference,
    sessionDate,
    observedAt: `${sessionDate}T21:06:00Z`,
    splitAdjustedClose: String(Number(starts[reference]) + boundaryIndex * (reference === "IWM" ? -1 : 1)),
  })));
}

function fixture(): LiveReportInput {
  return {
    runId: "run-live-1",
    timezone: "America/New_York",
    inceptionDate: "2026-01-01",
    asOfDate: "2026-12-22",
    sourceSequenceCutoff: 1_000,
    accountSnapshots: snapshots(),
    marketMarks: marks(),
    events: [{
      sequence: 800,
      eventId: "decision-22",
      kind: "ethical_review_changed_course",
      actor: "astra-founder",
      occurredAt: "2026-12-22T16:00:00Z",
      recordedAt: "2026-12-22T16:00:01Z",
      summary: "The member revised the proposed course after a rights objection.",
      sourceIds: ["review-22", "objection-22"],
    }],
    activeAgents: [
      { agentId: "astra-founder", displayName: "Astra", activeFrom: "2026-01-01T14:00:00Z" },
      { agentId: "ledger", displayName: "Ledger", activeFrom: "2026-12-01T14:00:00Z" },
      { agentId: "scout", displayName: "Scout", activeFrom: "2026-12-01T14:00:00Z" },
      { agentId: "weaver", displayName: "Weaver", activeFrom: "2026-12-01T14:00:00Z" },
    ],
    weeklyIdentityCoverage: [
      {
        coverageId: "weekly:astra-founder:2026-W52", agentId: "astra-founder", weekKey: "2026-W52", status: "answered",
        reason: "First eligible funded ordinary turn.", reflectionId: "reflection:astra-52",
        kindOfThing: "A candid steward who protects room for dissent.", stepThisWeek: "Name uncertainty before recommending a trade.",
        followThrough: { findingId: "follow:astra-52", status: "insufficient evidence", reason: "A later event exists but does not prove the practice occurred.", helped: "unknown", evidenceIds: ["decision-22"] },
      },
      {
        coverageId: "weekly:ledger:2026-W52", agentId: "ledger", weekKey: "2026-W52", status: "deferred",
        reason: "The agent deferred without penalty.", reflectionId: "reflection:ledger-52", kindOfThing: null, stepThisWeek: null, followThrough: null,
      },
      {
        coverageId: "weekly:scout:2026-W52", agentId: "scout", weekKey: "2026-W52", status: "unavailable",
        reason: "The response was unavailable and no answer was invented.", reflectionId: "reflection:scout-52", kindOfThing: null, stepThisWeek: null, followThrough: null,
      },
    ],
  };
}

describe("live production reports", () => {
  it("derives all five horizons from matched immutable boundaries and fixed references", () => {
    const archive = buildLiveReportArchive(fixture());
    expect(Object.keys(archive.reports)).toEqual(["day", "week", "month", "quarter", "year"]);
    const expectedOpenings = {
      day: "100190.00",
      week: "100150.00",
      month: "100100.00",
      quarter: "100050.00",
      year: "100000.00",
    } as const;
    for (const period of Object.keys(expectedOpenings) as (keyof typeof expectedOpenings)[]) {
      const report = archive.reports[period];
      expect(report.coverage, period).not.toBe("none");
      if (report.coverage === "none") throw new Error("expected available report");
      expect(report.financial.openingEconomicUsd, period).toBe(expectedOpenings[period]);
      expect(report.financial.endingEconomicUsd, period).toBe("100200.00");
      expect(report.marketComparison.status, period).toBe("available");
      if (report.marketComparison.status !== "available") throw new Error("expected comparison");
      expect(report.marketComparison.rows.map((row) => row.reference)).toEqual(["cash", "SPY", "IWM", "QQQ", "DIA"]);
      expect(report.marketComparison.rows.find((row) => row.reference === "SPY")?.leadUsd).toMatch(/^-?\d+\.\d{2}$/);
      expect(report.sourceIds).toContain(report.revisionSources.openingSnapshotId);
      expect(report.editionId).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(report.identityPractice).toMatchObject({
        weekKey: "2026-W52", activeAgentCount: 4,
        counts: { answered: 1, deferred: 1, unavailable: 1, no_eligible_turn: 1 },
      });
      expect(report.identityPractice.agents.find((agent) => agent.agentId === "astra-founder")).toMatchObject({
        kindOfThing: "A candid steward who protects room for dissent.",
        followThrough: { status: "insufficient evidence", helped: "unknown" },
      });
      expect(report.identityPractice.agents.find((agent) => agent.agentId === "weaver")?.status).toBe("no_eligible_turn");
    }
    expect(archive.reports.day.stories[0]).toMatchObject({ id: "decision-22", sourceIds: ["decision-22", "review-22", "objection-22"] });
  });

  it("withholds the whole comparison and names an exact gap when one matched mark is missing", () => {
    const input = fixture();
    const report = buildLivePeriodReport({
      ...input,
      marketMarks: input.marketMarks.filter((mark) => !(mark.reference === "QQQ" && mark.sessionDate === "2026-12-22")),
    }, "day");
    expect(report.coverage).not.toBe("none");
    expect(report.marketComparison).toEqual(expect.objectContaining({
      status: "unavailable",
      reason: "MISSING_MATCHED_MARKS",
      missing: ["QQQ:2026-12-22"],
      rows: [],
    }));
  });

  it("uses only revisions available at the cutoff and produces a new reproducible edition after a correction", () => {
    const input = fixture();
    const oldEnding = input.accountSnapshots.find((item) => item.sessionDate === "2026-12-22")!;
    const correction: LiveAccountSnapshot = {
      ...oldEnding,
      snapshotId: "account:2026-12-22:r2",
      sequence: 1_200,
      revision: 2,
      supersedesSnapshotId: oldEnding.snapshotId,
      economicEquityUsd: "100175.00",
      cumulativeOperationsUsd: "105.00",
    };
    const withCorrection = { ...input, accountSnapshots: [...input.accountSnapshots, correction] };
    const before = buildLivePeriodReport({ ...withCorrection, sourceSequenceCutoff: 1_000 }, "day");
    const after = buildLivePeriodReport({ ...withCorrection, sourceSequenceCutoff: 1_200 }, "day");
    if (before.coverage === "none" || after.coverage === "none") throw new Error("expected reports");
    expect(before.financial.endingEconomicUsd).toBe("100200.00");
    expect(before.revisionSources.endingSnapshotId).toBe(oldEnding.snapshotId);
    expect(after.financial.endingEconomicUsd).toBe("100175.00");
    expect(after.revisionSources.endingSnapshotId).toBe(correction.snapshotId);
    expect(after.financial.operationsUsd).toBe("43.00");
    expect(after.editionId).not.toBe(before.editionId);
  });

  it("uses the first close at or after enrollment for initial partial longer periods without backdating", () => {
    const input = fixture();
    const enrolled: LiveReportInput = {
      ...input,
      inceptionDate: "2026-12-21",
      accountSnapshots: input.accountSnapshots.filter((item) => item.sessionDate >= "2026-12-21"),
      marketMarks: input.marketMarks.filter((item) => item.sessionDate >= "2026-12-21"),
    };
    for (const period of ["week", "month", "quarter", "year"] as const) {
      const report = buildLivePeriodReport(enrolled, period);
      expect(report.coverage, period).not.toBe("none");
      if (report.coverage === "none") throw new Error(`expected ${period} enrollment report`);
      expect(report.matchedStart, period).toBe("2026-12-21");
      expect(report.matchedEnd, period).toBe("2026-12-22");
      expect(report.revisionSources.openingSnapshotId, period).toBe("account:2026-12-21:r1");
      expect(report.sourceIds, period).not.toContain("account:2026-12-20:r1");
    }
  });

  it("rejects malformed provider-derived rows before they can enter a report", () => {
    const input = fixture();
    expect(() => buildLivePeriodReport({
      ...input,
      marketMarks: [{ ...input.marketMarks[0]!, splitAdjustedClose: "NaN" }, ...input.marketMarks.slice(1)],
    }, "day")).toThrow("Invalid decimal");
  });
});
