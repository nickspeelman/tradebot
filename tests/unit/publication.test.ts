import { describe, expect, it } from "vitest";
import { buildSanitizedPublicProjection } from "../../src/worker/publication";

describe("sanitized public projection", () => {
  it("publishes only allowlisted aggregate ledger fields", () => {
    const value = buildSanitizedPublicProjection({
      status: "RUNNING",
      asOf: "2027-01-05T21:02:00.000Z",
      economicEquityUsd: "100012.34",
      grossEquityUsd: "100012.42",
      cumulativeFeesUsd: "0.03",
      cumulativeOperationsUsd: "0.05",
      completedSessions: 2,
    });
    expect(value).toMatchObject({ enabled: true, simulation: true, economicEquityUsd: "100012.34", sessions: 2 });
    expect(JSON.stringify(value)).not.toMatch(/agent|ballot|prompt|credential/i);
  });

  it("refuses publication without a completed reconciled session", () => {
    expect(() => buildSanitizedPublicProjection({
      status: "NOT_STARTED",
      asOf: "2027-01-05T21:02:00.000Z",
      economicEquityUsd: "100000.00",
      grossEquityUsd: "100000.00",
      cumulativeFeesUsd: "0.00",
      cumulativeOperationsUsd: "0.00",
      completedSessions: 0,
    })).toThrow(/COMPLETED_SESSION/);
  });
});
