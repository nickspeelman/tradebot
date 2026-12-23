import { describe, expect, it } from "vitest";
import {
  completedSessionAtObservation,
  planSessionCloseReconciliation,
  resumeReconciliationAllowsRuntime,
  settlementDatesForTrades,
} from "../../src/fund/session-close";

const calendar = [
  { date: "2026-12-21", close: "16:00" },
  { date: "2026-12-22", close: "16:00" },
] as const;

describe("deterministic session-close reconciliation", () => {
  it("never labels an intraday account value as the preceding completed session", () => {
    expect(completedSessionAtObservation(calendar, "2026-12-22T20:59:59Z")).toBeNull();
    expect(completedSessionAtObservation(calendar, "2026-12-22T21:00:00Z")).toBe("2026-12-22");
    expect(completedSessionAtObservation(calendar, "2026-12-26T17:00:00Z")).toBeNull();
  });

  it("creates one stable inference-free job just after the provider's next close", () => {
    const clock = { timestamp: "2026-12-22T21:05:00Z", next_close: "2026-12-23T21:00:00Z" };
    const first = planSessionCloseReconciliation(clock, 7);
    const replay = planSessionCloseReconciliation(clock, 7);
    expect(first).toEqual(replay);
    expect(first).toEqual({
      jobId: "job:session-close:7:2026-12-23",
      sessionDate: "2026-12-23",
      dueAt: "2026-12-23T21:02:00.000Z",
    });
  });

  it("releases resumed work only after a successful check and a fresh RUNNING state", () => {
    expect(resumeReconciliationAllowsRuntime("RUNNING", true)).toBe(true);
    expect(resumeReconciliationAllowsRuntime("RUNNING", false)).toBe(false);
    expect(resumeReconciliationAllowsRuntime("SETUP_HOLD", true)).toBe(false);
    expect(resumeReconciliationAllowsRuntime("PAUSED", true)).toBe(false);
  });

  it("maps sell executions only through an explicit complete settlement calendar", () => {
    expect(settlementDatesForTrades([
      { date: "2026-12-22", settlement_date: "2026-12-23" },
      { date: "2026-12-23", settlement_date: "2026-12-24" },
    ], ["2026-12-22"])).toEqual(new Map([["2026-12-22", "2026-12-23"]]));
    expect(() => settlementDatesForTrades([], ["2026-12-22"])).toThrow("SETTLEMENT_TRADE_DATE_MISSING");
    expect(() => settlementDatesForTrades([
      { date: "2026-12-22", settlement_date: null },
    ], ["2026-12-22"])).toThrow("SETTLEMENT_DATE_UNVERIFIED");
    expect(() => settlementDatesForTrades([
      { date: "2026-12-22", settlement_date: "2026-12-22" },
    ], ["2026-12-22"])).toThrow("SETTLEMENT_DATE_NOT_AFTER_TRADE");
    expect(() => settlementDatesForTrades([
      { date: "2026-12-22", settlement_date: "2026-12-23" },
      { date: "2026-12-22", settlement_date: "2026-12-24" },
    ], ["2026-12-22"])).toThrow("SETTLEMENT_TRADE_DATE_DUPLICATE");
  });
});
