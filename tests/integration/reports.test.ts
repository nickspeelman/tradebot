import { describe, expect, it } from "vitest";
import briefingJson from "../../examples/briefing.json";
import {
  REPORT_PERIODS,
  buildPeriodReport,
  buildReportArchive,
  calculateMarketComparison,
  type BriefingFixture,
  type ReportPeriod
} from "../../src/reports/index.js";

const fixture = briefingJson as unknown as BriefingFixture;

const expectedChanges: Record<ReportPeriod, string> = {
  day: "48.58",
  week: "40.58",
  month: "54.58",
  quarter: "45.08",
  year: "203.08"
};

describe("deterministic five-period briefing archive", () => {
  it("builds every period from the same source ledger", () => {
    const archive = buildReportArchive(fixture);
    expect(archive.generatedFrom).toBe("examples/briefing.json");
    expect(Object.keys(archive.reports)).toEqual(REPORT_PERIODS);
    for (const period of REPORT_PERIODS) {
      const report = archive.reports[period];
      expect(report.economicChangeUsd).toBe(expectedChanges[period]);
      expect(report.endingEconomicUsd).toBe("100203.08");
      expect(report.endingGrossUsd).toBe("100222.30");
      expect(report.sourceIds).toContain("R29");
      expect(report.governance.closedMotionResult).toBe("2–1 adopted after close");
      expect(report.governance.openBallotProtected).toBe(true);
      expect(report.fixtureLabel).toContain("Synthetic offline demonstration");
    }
  });

  it("is byte-for-byte deterministic for unchanged input", () => {
    const first = JSON.stringify(buildReportArchive(fixture));
    const second = JSON.stringify(buildReportArchive(structuredClone(fixture)));
    expect(second).toBe(first);
  });

  it("changes a dependent summary when a source economic level changes", () => {
    const changed = structuredClone(fixture);
    const ending = changed.marketComparison.levels.at(-1);
    if (!ending) throw new Error("fixture must include an ending level");
    ending.economicUsd = "100204.08";
    const original = buildPeriodReport(fixture, "day");
    const revised = buildPeriodReport(changed, "day");
    expect(revised.economicChangeUsd).toBe("49.58");
    expect(revised.market.rows.find((row) => row.reference === "cash")?.leadUsd).toBe("49.58");
    expect(revised.economicChangeUsd).not.toBe(original.economicChangeUsd);
  });

  it("keeps changed course, guardrail block and unresolved sacrifice distinct", () => {
    const day = buildPeriodReport(fixture, "day");
    expect(day.cases.find((item) => item.id === "R29")?.decision).toBe("REVISE");
    expect(day.cases.find((item) => item.id === "R29")?.unresolved).toContain("Ledger preferred dormancy");
    expect(day.cases.find((item) => item.id === "R31")?.decision).toBe("HOLD");
    expect(day.cases.find((item) => item.id === "R32")?.development).toContain("coordinator rejected");
    expect(day.cases.find((item) => item.id === "R32")?.development).not.toContain("reconsidered");
  });
});

describe("private market comparisons", () => {
  it.each(REPORT_PERIODS)("matches all fixed references for %s", (period) => {
    const result = calculateMarketComparison(fixture, period);
    const expected = briefingJson.expected.comparisons[period];
    expect(result.cooperativeReturnPct).toBe(expected.cooperativePct);
    expect(result.rows).toHaveLength(5);
    for (const reference of ["cash", "SPY", "IWM", "QQQ", "DIA"] as const) {
      const row = result.rows.find((item) => item.reference === reference);
      expect(row).toBeDefined();
      expect(row?.returnPct).toBe(expected.references[reference].returnPct);
      expect(row?.endingUsd).toBe(expected.references[reference].endingUsd);
      expect(row?.leadPp).toBe(expected.references[reference].gapPp);
      expect(row?.leadUsd).toBe(expected.references[reference].gapUsd);
    }
  });

  it("shows a positive account result behind SPY and ahead of a falling proxy", () => {
    const day = calculateMarketComparison(fixture, "day");
    expect(Number(day.cooperativeReturnPct)).toBeGreaterThan(0);
    expect(Number(day.rows.find((row) => row.reference === "SPY")?.leadPp)).toBeLessThan(0);
    expect(Number(day.rows.find((row) => row.reference === "IWM")?.leadPp)).toBeGreaterThan(0);
  });

  it("rebases every chart series to exactly 100 at the matched opening", () => {
    for (const period of REPORT_PERIODS) {
      const first = calculateMarketComparison(fixture, period).series[0];
      expect(first).toEqual({
        boundary: calculateMarketComparison(fixture, period).matchedStart,
        cooperative: "100.0000",
        cash: "100.0000",
        SPY: "100.0000",
        IWM: "100.0000",
        QQQ: "100.0000",
        DIA: "100.0000"
      });
    }
  });
});
