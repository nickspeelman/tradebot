import { describe, expect, it } from "vitest";
import { validatePaperOrder, type OrderGateContext, type PaperOrderProposal } from "../../src/fund/orders";

const baseProposal: PaperOrderProposal = {
  intentId: "order-1",
  symbol: "TEST",
  side: "buy",
  quantity: 100,
  limitPrice: "4.80",
  type: "limit",
  timeInForce: "day",
  decisionAt: "2027-01-05T14:29:20Z",
  validityDeadline: "2027-01-05T14:31:00Z",
};

const baseContext: OrderGateContext = {
  now: "2027-01-05T14:30:00Z",
  sessionOpen: true,
  regularSessionClose: "2027-01-05T21:00:00Z",
  asset: {
    symbol: "TEST",
    assetClass: "us_equity",
    instrument: "common_stock",
    exchange: "NASDAQ",
    tradable: true,
    evidenceAt: "2027-01-05T14:29:00Z",
  },
  quote: {
    symbol: "TEST",
    bid: "4.78",
    ask: "4.80",
    bidSize: 500,
    askSize: 500,
    providerTime: "2027-01-05T14:29:30Z",
    arrivedAt: "2027-01-05T14:29:31Z",
    feed: "iex",
  },
  availableCash: "1000.00",
  availableLongShares: 0,
  brokerMultiplier: "1",
  noShorting: true,
};

describe("paper order gate", () => {
  it("allows a fully funded eligible common-stock DAY limit", () => {
    const result = validatePaperOrder(baseProposal, baseContext);
    expect(result.allowed).toBe(true);
    if (result.allowed) expect(result.notional.toFixed(2)).toBe("480.00");
  });

  it.each([
    ["5.00", "4.99"],
    ["4.99", "5.00"],
    ["5.01", "5.01"],
  ])("blocks an addition when either ask %s or limit %s reaches the cap", (ask, limitPrice) => {
    const result = validatePaperOrder(
      { ...baseProposal, limitPrice },
      { ...baseContext, quote: { ...baseContext.quote, bid: "4.90", ask } },
    );
    expect(result).toMatchObject({ allowed: false, code: "PRICE_CAP" });
  });

  it("permits an authorized sale of a held lot above $5", () => {
    const result = validatePaperOrder(
      { ...baseProposal, side: "sell", limitPrice: "5.20" },
      {
        ...baseContext,
        availableLongShares: 100,
        quote: { ...baseContext.quote, bid: "5.20", ask: "5.22" },
      },
    );
    expect(result.allowed).toBe(true);
  });

  it("rejects stale evidence, excess buying power and read-only proxies", () => {
    expect(validatePaperOrder(baseProposal, {
      ...baseContext,
      quote: { ...baseContext.quote, providerTime: "2027-01-05T14:28:00Z" },
    })).toMatchObject({ allowed: false, code: "STALE_QUOTE" });

    expect(validatePaperOrder(baseProposal, { ...baseContext, availableCash: "479.99" }))
      .toMatchObject({ allowed: false, code: "INSUFFICIENT_SETTLED_CASH" });

    expect(validatePaperOrder(
      { ...baseProposal, symbol: "SPY" },
      {
        ...baseContext,
        asset: { ...baseContext.asset, symbol: "SPY", instrument: "fund" },
        quote: { ...baseContext.quote, symbol: "SPY" },
      },
    )).toMatchObject({ allowed: false, code: "MARKET_PROXY_NOT_TRADABLE" });
  });

  it("requires independent 1× and no-shorting verification", () => {
    expect(validatePaperOrder(baseProposal, { ...baseContext, brokerMultiplier: "2" }))
      .toMatchObject({ allowed: false, code: "BROKER_RESTRICTIONS_UNVERIFIED" });
    expect(validatePaperOrder(baseProposal, { ...baseContext, noShorting: false }))
      .toMatchObject({ allowed: false, code: "BROKER_RESTRICTIONS_UNVERIFIED" });
  });
});

