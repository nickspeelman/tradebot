import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import {
  CashLedger,
  PAPER_FEE_SCHEDULE_2026_12,
  ShareLedger,
  aggregateDailyFees,
  availableSettledCash,
  calculateEconomicEquity,
  conservativeRoundTripFeeHold,
} from "../../src/fund/accounting";
import { Decimal } from "../../src/shared/decimal";

describe("economic accounting", () => {
  it("matches the fixture without double counting provider cash", () => {
    const fixture = cases.money;
    const result = calculateEconomicEquity({
      grossEquity: fixture.grossUsd,
      paidInference: fixture.paidInferenceBeforeCreditsUsd,
      includedInference: fixture.freeInferenceAtListUsd,
      omittedFees: fixture.omittedFeesUsd,
      executedNotional: fixture.executedNotionalUsd,
      stressBps: fixture.extraSlipBps,
      openingEquity: "100000.00",
    });
    expect(result.economicEquity.toFixed(8)).toBe(fixture.expected.economicEquityUsd);
    expect(result.economicReturnPct?.toFixed(5)).toBe(fixture.expected.economicReturnPct);
    expect(result.stressedEquity.toFixed(8)).toBe(fixture.expected.stressedEquityUsd);
  });

  it("aggregates each daily regulatory fee before rounding upward", () => {
    const fixture = cases.fees;
    const fees = aggregateDailyFees(
      fixture.fills.map((fill) => ({
        side: String(fill[0]) as "buy" | "sell",
        quantity: Number(fill[1]),
        price: String(fill[2]),
      })),
      {
        secPerSellDollar: fixture.secPerSellDollar,
        catPerShare: fixture.catPerShare,
        tafPerSellShare: fixture.tafPerShare,
      },
    );
    expect(fees.sec.toFixed(2)).toBe(fixture.expectedSecUsd);
    expect(fees.cat.toFixed(2)).toBe(fixture.expectedCatUsd);
    expect(fees.total.toFixed(2)).toBe(fixture.expectedTotalUsd);
  });

  it("holds a conservative round-trip fee cushion before a purchase", () => {
    const hold = conservativeRoundTripFeeHold(100, "4.80", PAPER_FEE_SCHEDULE_2026_12);
    expect(hold.toFixed(2)).toBe("0.03");
  });
});

describe("cash and share reservations", () => {
  it("matches every independent cash gate fixture and ignores buying power", () => {
    for (const row of cases.cashOnly.cashGate) {
      const available = availableSettledCash({
        settledCash: row.settledUsd,
        brokerCash: row.brokerCashUsd,
        outstandingBuyPrincipal: row.pendingBuysUsd,
        otherHolds: row.otherHoldsUsd,
      });
      expect(available.toFixed(2)).toBe(row.expectedAvailableUsd);
      expect(available.gte(Decimal.parse(row.proposedTotalUsd))).toBe(row.accepted);
    }
  });

  it("serializes simultaneous purchase claims", () => {
    const fixture = cases.cashOnly.race;
    const ledger = new CashLedger(fixture.availableUsd);
    const first = ledger.reservePurchase("intent-1", fixture.concurrentRequestsWithFeesUsd[0] ?? "0");
    const second = ledger.reservePurchase("intent-2", fixture.concurrentRequestsWithFeesUsd[1] ?? "0");
    expect([first.accepted, second.accepted].filter(Boolean)).toHaveLength(fixture.expectedAccepted);
    expect(ledger.available().toFixed(2)).toBe(fixture.expectedRemainingUsd);
  });

  it("applies multiple partial fills exactly once and retains the unresolved reservation", () => {
    const cash = new CashLedger("100.00");
    expect(cash.reservePurchase("buy-partial", "60.03").accepted).toBe(true);
    cash.applyBuyFill("buy-partial", "fill-a", "20.00");
    cash.applyBuyFill("buy-partial", "fill-a", "20.00");
    cash.applyBuyFill("buy-partial", "fill-b", "15.50");
    expect(cash.snapshot().settledCash.toFixed(2)).toBe("64.50");
    expect(cash.snapshot().reservedBuys.toFixed(2)).toBe("24.53");
    expect(cash.snapshot().available.toFixed(2)).toBe("39.97");

    const shares = new ShareLedger();
    shares.setFilledLong("TEST", 10);
    expect(shares.reserveSell("sell-partial", "TEST", 10)).toBe(true);
    shares.applySellFill("sell-partial", "sell-fill-a", 3);
    shares.applySellFill("sell-partial", "sell-fill-a", 3);
    shares.applySellFill("sell-partial", "sell-fill-b", 2);
    expect(shares.snapshot().TEST).toEqual({ filled: 5, available: 0 });
    shares.releaseSell("sell-partial");
    expect(shares.snapshot().TEST).toEqual({ filled: 5, available: 5 });
  });

  it("blocks new purchase capacity at economic exhaustion even when buying power is large", () => {
    expect(availableSettledCash({
      settledCash: "0.04",
      brokerCash: "200000.00",
      outstandingBuyPrincipal: "0.01",
      otherHolds: "0.03",
    }).toFixed(2)).toBe("0.00");
    const ledger = new CashLedger("0.04", "200000.00");
    ledger.setOtherHolds("0.04");
    expect(ledger.reservePurchase("economically-exhausted", "0.01")).toMatchObject({
      accepted: false,
      code: "INSUFFICIENT_SETTLED_CASH",
    });
  });

  it("does not release proceeds before date and reconciliation, and deduplicates replay", () => {
    const fixture = cases.cashOnly.settlement;
    const ledger = new CashLedger(fixture.settledBeforeSaleUsd, fixture.brokerCashAfterSaleUsd);
    ledger.recordSaleProceeds("fill-1", fixture.netSoldUsd, "2027-01-19");
    ledger.recordSaleProceeds("fill-1", fixture.netSoldUsd, "2027-01-19");
    expect(ledger.releaseSettlements("2027-01-18", true).toFixed(2)).toBe("0.00");
    expect(ledger.releaseSettlements("2027-01-19", false).toFixed(2)).toBe("0.00");
    expect(ledger.releaseSettlements("2027-01-19", true).toFixed(2)).toBe(fixture.netSoldUsd);
    expect(ledger.releaseSettlements("2027-01-19", true).toFixed(2)).toBe("0.00");
    expect(ledger.snapshot().settledCash.toFixed(2)).toBe(fixture.expectedTuesdayAfterReconciliationUsd);
  });

  it("reserves only filled, uncommitted long shares", () => {
    const fixture = cases.cashOnly.sell;
    const ledger = new ShareLedger();
    ledger.setFilledLong("TEST", fixture.filledLong);
    expect(ledger.reserveSell("pending", "TEST", fixture.reservedForPendingCancel)).toBe(true);
    expect(ledger.available("TEST")).toBe(fixture.expectedAvailableQty);
    expect(ledger.reserveSell("duplicate-liquidity", "TEST", fixture.newSellQty)).toBe(fixture.accepted);
  });
});

