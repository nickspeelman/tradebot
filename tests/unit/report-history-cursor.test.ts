import { describe, expect, it } from "vitest";
import { encodeReportHistoryCursor, parseReportHistoryCursor } from "../../src/reports/history-cursor";

describe("report history cursor", () => {
  it("preserves the date, sequence and edition tie-breaker for same-date revisions", () => {
    const value = {
      observedThrough: "2026-12-22",
      sourceSequenceCutoff: 42,
      editionId: `sha256:${"a".repeat(64)}`,
    };
    expect(parseReportHistoryCursor(encodeReportHistoryCursor(value))).toEqual(value);
  });

  it("rejects date-only ambiguity and malformed edition identifiers", () => {
    expect(() => parseReportHistoryCursor("2026-12-22")).toThrow("INVALID_REPORT_HISTORY_CURSOR");
    expect(() => parseReportHistoryCursor("2026-12-22|42|edition-1")).toThrow("INVALID_REPORT_HISTORY_CURSOR");
  });
});
