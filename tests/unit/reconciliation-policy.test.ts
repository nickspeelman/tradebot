import { describe, expect, it } from "vitest";
import {
  assessBrokerActivityWindow,
  assessBrokerSafety,
  validateCumulativeFilledQuantity,
} from "../../src/fund/reconciliation";

describe("broker reconciliation policy", () => {
  it("accepts a deduplicated multi-partial cumulative fill and rejects divergence", () => {
    expect(validateCumulativeFilledQuantity([3, 2, 5], 10, 12)).toBe(10);
    expect(() => validateCumulativeFilledQuantity([3, 2], 6, 12)).toThrow("CUMULATIVE_FILL_MISMATCH");
    expect(() => validateCumulativeFilledQuantity([8, 5], 13, 12)).toThrow("CUMULATIVE_FILL_MISMATCH");
    expect(() => validateCumulativeFilledQuantity([3, -1], 2, 12)).toThrow("CUMULATIVE_FILL_INPUT_INVALID");
  });

  it("fails closed on corrections, busts, transfers and unowned fills", () => {
    const owned = new Set(["provider-order-1"]);
    for (const activity_type of ["FILL_CORRECTION", "FILL_BUST", "CASH", "TRANSFER"]) {
      const result = assessBrokerActivityWindow([
        { id: `activity-${activity_type}`, activity_type, order_id: "provider-order-1" },
      ], owned, null);
      expect(result.safe, activity_type).toBe(false);
      expect(result.interventions[0]).toMatchObject({ reason: "EXTERNAL_OR_UNSUPPORTED_ACCOUNT_ACTIVITY" });
    }
    expect(assessBrokerActivityWindow([
      { id: "activity-unowned", activity_type: "FILL", order_id: "foreign-order" },
    ], owned, null)).toMatchObject({ safe: false, interventions: [{ reason: "UNOWNED_ORDER_ACTIVITY" }] });
  });

  it("requires overlap when the bounded activity page is full", () => {
    const activities = Array.from({ length: 100 }, (_, index) => ({
      id: `activity-${index}`,
      activity_type: "FILL",
      order_id: "provider-order-1",
    }));
    const owned = new Set(["provider-order-1"]);
    expect(assessBrokerActivityWindow(activities, owned, null)).toMatchObject({ overlap: false, safe: false });
    expect(assessBrokerActivityWindow(activities, owned, "activity-101")).toMatchObject({ overlap: false, safe: false });
    expect(assessBrokerActivityWindow(activities, owned, "activity-99")).toMatchObject({ overlap: true, safe: true });
    expect(assessBrokerActivityWindow(activities.slice(0, 99), owned, null)).toMatchObject({ overlap: true, safe: true });
  });

  it("holds on account identity, status, restriction or broker-block drift", () => {
    const base = {
      expectedAccountId: "paper-account",
      observedAccountId: "paper-account",
      accountStatus: "ACTIVE",
      restrictionsEffective: true,
      tradingBlocked: false,
      accountBlocked: false,
    } as const;
    expect(assessBrokerSafety(base)).toEqual({ safe: true, accountMatches: true, reasons: [] });
    expect(assessBrokerSafety({ ...base, observedAccountId: "other" }).reasons).toContain("BROKER_ACCOUNT_IDENTITY_DRIFT");
    expect(assessBrokerSafety({ ...base, accountStatus: "INACTIVE" }).reasons).toContain("BROKER_ACCOUNT_NOT_ACTIVE");
    expect(assessBrokerSafety({ ...base, restrictionsEffective: false }).reasons).toContain("BROKER_RESTRICTIONS_NOT_EFFECTIVE");
    expect(assessBrokerSafety({ ...base, tradingBlocked: true }).reasons).toContain("BROKER_TRADING_BLOCKED");
    expect(assessBrokerSafety({ ...base, accountBlocked: true }).reasons).toContain("BROKER_ACCOUNT_BLOCKED");
  });

  it("rejects duplicate activity identifiers instead of double-applying evidence", () => {
    expect(() => assessBrokerActivityWindow([
      { id: "duplicate", activity_type: "FILL", order_id: "provider-order-1" },
      { id: "duplicate", activity_type: "FILL", order_id: "provider-order-1" },
    ], new Set(["provider-order-1"]), null)).toThrow("DUPLICATE_ACTIVITY_ID");
  });
});
it.each(["CSD", "JNLC"])("keeps the enrolled %s in overlap and rejects other credits", activity_type => {
  const credit = { id: "opening", activity_type, order_id: null };
  expect(assessBrokerActivityWindow([credit], new Set(), "opening", 1, "opening").safe).toBe(true);
  expect(assessBrokerActivityWindow([credit], new Set(), null).safe).toBe(false);
  expect(assessBrokerActivityWindow([credit, { ...credit, id: "new" }], new Set(), null, 100, "opening").safe).toBe(false);
  expect(() => assessBrokerActivityWindow([credit, credit], new Set(), null, 100, "opening")).toThrow();
});
