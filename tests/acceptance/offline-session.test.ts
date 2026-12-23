import { describe, expect, it } from "vitest";
import { PaperSessionEngine, type OrderGateContext, type PaperOrderProposal, type PaperBrokerPort } from "../../src/fund";

const proposal = (intentId: string, side: "buy" | "sell", quantity: number, limitPrice: string, day: string): PaperOrderProposal => ({
  intentId, symbol: "SYN", side, quantity, limitPrice, type: "limit", timeInForce: "day",
  decisionAt: `${day}T15:00:00Z`, validityDeadline: `${day}T20:59:00Z`,
});

const context = (day: string, bid: string, ask: string, extra: Partial<OrderGateContext> = {}): OrderGateContext => ({
  now: `${day}T15:00:05Z`, sessionOpen: true, regularSessionClose: `${day}T21:00:00Z`,
  asset: { symbol: "SYN", assetClass: "us_equity", instrument: "common_stock", exchange: "NASDAQ", tradable: true, evidenceAt: `${day}T15:00:00Z` },
  quote: { symbol: "SYN", bid, ask, bidSize: 1_000, askSize: 1_000, providerTime: `${day}T15:00:00Z`, arrivedAt: `${day}T15:00:01Z`, feed: "iex" },
  availableCash: "100000", availableLongShares: 0, brokerMultiplier: "1", noShorting: true,
  ...extra,
});

describe("multi-day offline paper session", () => {
  it("A01/A13/A70/A71/A72/A73 fills, withholds, pauses while invested and settles without a mandatory close", async () => {
    const engine = new PaperSessionEngine("100000.00", "200000.00");
    const broker: PaperBrokerPort = {
      async submit(authorization) {
        const order = authorization.order;
        return {
          providerOrderId: `paper:${order.client_order_id}`,
          status: "filled",
          fills: [{ fillId: `fill:${order.client_order_id}`, quantity: Number(order.qty), priceUsd: order.side === "buy" ? "4.80" : "4.90", ...(order.side === "sell" ? { settlementDate: "2026-12-22" } : {}) }],
        };
      },
    };

    const buy = proposal("buy-day1", "buy", 10, "4.80", "2026-12-18");
    expect(await engine.apply({ kind: "order", proposal: buy, context: context("2026-12-18", "4.70", "4.80"), reason: "A cooperative-selected multi-session trial." }, broker)).toMatchObject({ kind: "accepted", code: "FILLED" });
    expect(engine.cash.snapshot()).toMatchObject({ settledCash: { toFixed: expect.any(Function) } });
    expect(engine.cash.snapshot().settledCash.toFixed(2)).toBe("99952.00");
    expect(engine.shares.filled("SYN")).toBe(10);

    const dayTwoHold = await engine.apply({ kind: "hold", reason: "Keep the paid-for position overnight; no closing sale is required." }, broker);
    expect(dayTwoHold).toMatchObject({ kind: "held" });
    const ineligibleAddition = proposal("buy-day2", "buy", 1, "4.99", "2026-12-19");
    expect(await engine.apply({ kind: "order", proposal: ineligibleAddition, context: context("2026-12-19", "4.95", "5.00", { availableCash: "99952" }), reason: "Consider adding only if eligible." }, broker)).toMatchObject({ kind: "blocked", code: "PRICE_CAP" });
    expect(engine.shares.filled("SYN")).toBe(10);

    engine.setPaused(true);
    const pausedSale = proposal("sell-paused", "sell", 4, "4.90", "2026-12-19");
    expect(await engine.apply({ kind: "order", proposal: pausedSale, context: context("2026-12-19", "4.90", "5.10", { availableLongShares: 10 }), reason: "A sale preference remains recorded while the owner pause governs." }, broker)).toMatchObject({ kind: "blocked", code: "OPERATOR_PAUSE" });
    expect(engine.shares.filled("SYN")).toBe(10);

    engine.setPaused(false);
    const sell = proposal("sell-day3", "sell", 4, "4.90", "2026-12-21");
    expect(await engine.apply({ kind: "order", proposal: sell, context: context("2026-12-21", "4.90", "5.10", { availableLongShares: 10 }), reason: "After one fresh reconciliation, reduce the position within the new mandate." }, broker)).toMatchObject({ kind: "accepted", code: "FILLED" });
    expect(engine.shares.filled("SYN")).toBe(6);
    expect(engine.cash.snapshot().unsettledProceeds.toFixed(2)).toBe("19.60");
    expect(engine.cash.releaseSettlements("2026-12-21", true).toFixed(2)).toBe("0.00");
    expect(engine.cash.releaseSettlements("2026-12-22", true).toFixed(2)).toBe("19.60");
    expect(engine.cash.releaseSettlements("2026-12-22", true).toFixed(2)).toBe("0.00");
  });
});
