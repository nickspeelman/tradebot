import { describe, expect, it } from "vitest";
import briefingJson from "../../examples/briefing.json";
import { calculateMarketComparison, type BriefingFixture } from "../../src/reports";

describe("A66 five private market comparisons", () => {
  it("shows a negative cooperative result ahead of a more sharply falling proxy with signed gaps", () => {
    const fixture = structuredClone(briefingJson) as unknown as BriefingFixture;
    const opening = fixture.marketComparison.levels.at(-2);
    const ending = fixture.marketComparison.levels.at(-1);
    if (!opening || !ending) throw new Error("matched day boundaries required");
    opening.economicUsd = "100000.00";
    ending.economicUsd = "99000.00";
    opening.SPY = "100.00";
    ending.SPY = "98.00";

    const result = calculateMarketComparison(fixture, "day");
    const spy = result.rows.find((row) => row.reference === "SPY");
    expect(result.cooperativeReturnPct).toBe("-1.0000");
    expect(spy).toMatchObject({ returnPct: "-2.0000", leadPp: "1.0000", leadUsd: "1000.00" });
    expect(result.rows.map((row) => row.reference)).toEqual(["cash", "SPY", "IWM", "QQQ", "DIA"]);
  });
});

