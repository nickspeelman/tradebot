import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import {
  calculateMemberResearchAllowance,
  createResearchQueue,
  enqueueResearch,
  reserveResearch,
  settleResearch,
} from "../../src/fund/research";

describe("member-directed research", () => {
  it("matches every allowance fixture", () => {
    for (const row of cases.memberResearch.cases) {
      expect(calculateMemberResearchAllowance({
        safeSpareNeurons: row.safeSpare,
        qualifyingCloses: row.qualifyingCloses,
        status: row.status as "eligible" | "paused" | "unverified" | "conserve",
      })).toBe(row.expectedNewlyAvailable);
    }
  });

  it("uses a single collective ceiling and preserves an idempotent reservation across restart", () => {
    let state = createResearchQueue("2026-12-18", 60, "eligible");
    state = enqueueResearch(state, {
      id: "founder-1", memberId: "founder", question: "Q1", anticipatedCommonBenefit: "B1",
      boundedCostNeurons: 40, intendedSharedResult: "R1", requestedAt: "2026-12-18T10:00:00Z",
    }, true);
    state = enqueueResearch(state, {
      id: "reviewer-1", memberId: "reviewer", question: "Q2", anticipatedCommonBenefit: "B2",
      boundedCostNeurons: 40, intendedSharedResult: "R2", requestedAt: "2026-12-18T10:01:00Z",
    }, true);
    const first = reserveResearch(state, "founder-1");
    expect(first.accepted).toBe(true);
    if (!first.accepted) throw new Error("unreachable");
    expect(reserveResearch(first.state, "founder-1")).toMatchObject({ accepted: true });
    expect(reserveResearch(first.state, "reviewer-1")).toMatchObject({ accepted: false, reason: "INSUFFICIENT_COLLECTIVE_CEILING" });
    const settled = settleResearch(first.state, "founder-1", 35);
    expect(settled.used).toBe(35);
    expect(settleResearch(settled, "founder-1", 35)).toBe(settled);
  });

  it("does not admit helpers or work during a pause", () => {
    const paused = createResearchQueue("2026-12-18", 60, "paused");
    expect(() => enqueueResearch(paused, {
      id: "h", memberId: "helper", question: "q", anticipatedCommonBenefit: "b", boundedCostNeurons: 1,
      intendedSharedResult: "r", requestedAt: "2026-12-18T10:00:00Z",
    }, false)).toThrow("MEMBERS_ONLY");
  });
});

