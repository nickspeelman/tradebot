import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import { PauseController, addElapsedHours } from "../../src/fund/pause";
import { ResearchPool, ResourceLedger, calculateResearchAllowance } from "../../src/fund/resources";

describe("resource ledger", () => {
  it("serializes paid reservations below the 95% routine stop", () => {
    const fixture = cases.concurrentPaidTasks;
    const scale = 1_000_000n;
    const ledger = new ResourceLedger(
      scale,
      { warningPct: 70, conservePct: 85, sleepPct: fixture.routineStopPct },
      930_000n,
    );
    expect(ledger.reserve("existing", 10_000n, "essential").accepted).toBe(true);
    const results = fixture.requestsUsd.map((request, index) =>
      ledger.reserve(`request-${index}`, BigInt(Math.round(Number(request) * Number(scale))), "essential"));
    expect(results.filter((result) => result.accepted)).toHaveLength(fixture.expectedAdmitted);
    expect(ledger.snapshot().actual + ledger.snapshot().reserved + ledger.snapshot().unknown).toBe(948_000n);
  });

  it("keeps timed-out exposure and posts usage once", () => {
    const ledger = new ResourceLedger(1000n);
    expect(ledger.reserve("turn", 100n).accepted).toBe(true);
    ledger.markUnknown("turn");
    expect(ledger.snapshot().unknown).toBe(100n);
    ledger.reconcile("turn", 80n);
    ledger.reconcile("turn", 80n);
    expect(ledger.snapshot().actual).toBe(80n);
  });
});

describe("member-directed research", () => {
  it("matches every allowance fixture", () => {
    for (const row of cases.memberResearch.cases) {
      const result = calculateResearchAllowance({
        safeSpareNeurons: row.safeSpare,
        qualifyingCloses: row.qualifyingCloses,
        status: row.status as "eligible" | "paused" | "unverified" | "conserve",
      });
      expect(result.available, row.name).toBe(row.expectedNewlyAvailable);
    }
  });

  it("allows only one of two simultaneous claims against a shared pool", () => {
    const fixture = cases.memberResearch.race;
    const pool = new ResearchPool(fixture.commonCeiling);
    const accepted = fixture.requests.map((amount, index) => pool.reserve(`r${index}`, `m${index}`, amount));
    expect(accepted.filter(Boolean)).toHaveLength(fixture.expectedAdmitted);
    expect(pool.getRemaining()).toBe(fixture.expectedRemaining);
  });
});

describe("owner pauses", () => {
  it("uses elapsed hours across DST", () => {
    const fixture = cases.pauseAcrossDst;
    expect(addElapsedHours(fixture.start, fixture.hours).getTime()).toBe(Date.parse(fixture.expectedResume));
  });

  it("keeps overlapping windows independent and reconciles once", () => {
    const pauses = new PauseController();
    pauses.pauseForElapsedHours("first", "2027-03-13T10:00:00-05:00", 48);
    const staleGeneration = pauses.currentGeneration();
    pauses.pauseUntil("second", "2027-03-15T10:30:00-04:00", "2027-03-15T13:00:00-04:00");
    expect(pauses.handleWake(staleGeneration, "2027-03-15T11:00:00-04:00").status).toBe("STALE");
    const generation = pauses.currentGeneration();
    expect(pauses.stateAt("2027-03-15T11:30:00-04:00").activeWindowIds).toEqual(["second"]);
    expect(pauses.handleWake(generation, "2027-03-15T11:30:00-04:00").status).toBe("STILL_PAUSED");
    expect(pauses.handleWake(generation, "2027-03-15T13:00:00-04:00")).toMatchObject({
      status: "RESUMED",
      reconcile: true,
      skipMissedWork: true,
    });
    expect(pauses.handleWake(generation, "2027-03-15T13:01:00-04:00").status).toBe("ALREADY_RECONCILED");
  });

  it("an expired timer cannot undo an indefinite pause", () => {
    const pauses = new PauseController();
    pauses.pauseForElapsedHours("short", "2027-01-01T00:00:00Z", 1);
    pauses.pauseIndefinitely("manual", "2027-01-01T00:30:00Z");
    expect(pauses.stateAt("2027-01-01T02:00:00Z")).toMatchObject({ paused: true, activeWindowIds: ["manual"] });
  });
});

