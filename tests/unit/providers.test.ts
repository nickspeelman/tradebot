import { describe, expect, it } from "vitest";
import { AlpacaPaperAdapter } from "../../src/providers/alpaca";
import { parseOpenAIResponse } from "../../src/providers/openai";
import { fetchJson, ProviderHttpError } from "../../src/providers/http";
import { authorizePaperOrder, type AuthorizedPaperOrder } from "../../src/fund/orders";

const json = (value: unknown, status = 200, headers: HeadersInit = {}) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json", ...headers },
});

const orderResponse = {
  id: "paper-order",
  client_order_id: "order-0001",
  symbol: "SYN",
  status: "accepted",
  side: "buy",
  qty: "1",
  filled_qty: "0",
  type: "limit",
  time_in_force: "day",
  limit_price: "4.8",
  created_at: "2026-12-18T15:00:06Z",
};

describe("paper-only provider boundary", () => {
  it.each(["CSD", "JNLC"])("recognizes only a single executed %s opening credit on the creation date", async activity_type => {
    const credit = { id: "opening", activity_type, net_amount: "100000.00", date: "2026-12-18", status: "executed" };
    let activities = [credit];
    const broker = new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/v2/account") return json({ id: "paper-id", created_at: "2026-12-18T14:00:00Z", status: "ACTIVE", cash: "100000", equity: "100000", buying_power: "200000", trading_blocked: false, account_blocked: false });
      if (path.endsWith("/configurations")) return json({ max_margin_multiplier: "2", no_shorting: false });
      return json(path.endsWith("/activities") ? activities : []);
    });
    expect(await broker.readiness()).toMatchObject({ cleanOpeningAccount: true, restrictionsEffective: false });
    for (const patch of [{ status: "pending" }, { status: "" }, { net_amount: "100000.01" }, { activity_type: "JNLS" }, { order_id: "external" }, { date: "2026-12-19" }]) {
      activities = [{ ...credit, ...patch }];
      expect((await broker.readiness()).cleanOpeningAccount).toBe(false);
    }
    activities = [credit, { ...credit, id: "second" }];
    expect((await broker.readiness()).cleanOpeningAccount).toBe(false);
  });
  it("performs bounded readiness reads only on the pinned paper host and checks recent activity", async () => {
    const seen: { url: URL; method: string; secret: string | null }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const headers = new Headers(init?.headers);
      seen.push({ url, method: init?.method ?? "GET", secret: headers.get("APCA-API-SECRET-KEY") });
      if (url.pathname === "/v2/account") return json({ id: "paper-id", status: "ACTIVE", cash: "100000", equity: "100000", buying_power: "200000", trading_blocked: false, account_blocked: false });
      if (url.pathname === "/v2/account/configurations") return json({ max_margin_multiplier: "1", no_shorting: true });
      if (url.pathname === "/v2/positions" || url.pathname === "/v2/orders" || url.pathname === "/v2/account/activities") return json([]);
      return json({ error: "unexpected" }, 404);
    };
    const adapter = new AlpacaPaperAdapter({ keyId: "paper-key", secretKey: "paper-secret" }, fakeFetch);
    const result = await adapter.readiness();
    expect(result.cleanOpeningAccount).toBe(true);
    expect(result.restrictionsEffective).toBe(true);
    expect(seen).toHaveLength(5);
    expect(seen.every((request) => request.url.origin === "https://paper-api.alpaca.markets")).toBe(true);
    expect(seen.every((request) => request.method === "GET")).toBe(true);
    expect(seen.every((request) => request.secret === "paper-secret")).toBe(true);
  });

  it("blocks enrollment on unexplained recent activity and never counts buying power as cash", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/v2/account") return json({ id: "paper-id", status: "ACTIVE", cash: "100000", equity: "100000", buying_power: "200000", trading_blocked: false, account_blocked: false });
      if (url.pathname === "/v2/account/configurations") return json({ max_margin_multiplier: "1", no_shorting: true });
      if (url.pathname === "/v2/account/activities") return json([{ id: "unexplained", activity_type: "FILL", order_id: "foreign-order", symbol: "SYN", qty: "1", price: "1.00", transaction_time: "2026-12-18T15:00:00Z" }]);
      return json([]);
    };
    const result = await new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, fakeFetch).readiness();
    expect(result.cleanOpeningAccount).toBe(false);
    expect(result.account.buying_power).toBe("200000");
    expect(result.account.cash).toBe("100000");
  });

  it("refuses redirects and escaped paths before a credentialed request can leave its origin", async () => {
    const redirecting: typeof fetch = async () => new Response(null, { status: 302, headers: { location: "https://api.alpaca.markets/v2/orders" } });
    await expect(fetchJson({ fetchImpl: redirecting, expectedOrigin: "https://paper-api.alpaca.markets", path: "/v2/account" }))
      .rejects.toMatchObject<Partial<ProviderHttpError>>({ code: "REDIRECT" });
    let called = false;
    await expect(fetchJson({ fetchImpl: async () => { called = true; return json({}); }, expectedOrigin: "https://paper-api.alpaca.markets", path: "https://api.alpaca.markets/v2/orders" }))
      .rejects.toMatchObject<Partial<ProviderHttpError>>({ code: "BAD_DESTINATION" });
    expect(called).toBe(false);
  });

  it("accepts Alpaca's empty 204 cancellation response without inventing JSON", async () => {
    const fakeFetch: typeof fetch = async () => new Response(null, { status: 204 });
    const adapter = new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, fakeFetch);
    await expect(adapter.cancelOrder("paper-order")).resolves.toBeUndefined();
  });

  it("refuses direct order dispatch unless the current policy gate minted the authorization", async () => {
    let posts = 0;
    const fakeFetch: typeof fetch = async (_input, init) => { if (init?.method === "POST") posts += 1; return json(orderResponse); };
    const adapter = new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, fakeFetch);
    const forged = { order: { symbol: "SYN", qty: "1", side: "buy", type: "limit", time_in_force: "day", limit_price: "4.8", client_order_id: "order-0001", extended_hours: false }, notional: {} as never, evidenceAt: "2026-12-18T15:00:00Z" } as AuthorizedPaperOrder;
    await expect(adapter.submitLimitOrder(forged)).rejects.toThrow("ORDER_MUST_PASS_CURRENT_POLICY_GATE");
    expect(posts).toBe(0);

    const authorized = authorizePaperOrder({ intentId: "order-0001", symbol: "SYN", side: "buy", quantity: 1, limitPrice: "4.80", type: "limit", timeInForce: "day", decisionAt: "2026-12-18T15:00:00Z", validityDeadline: "2026-12-18T20:59:00Z" }, {
      now: "2026-12-18T15:00:05Z", sessionOpen: true, regularSessionClose: "2026-12-18T21:00:00Z",
      asset: { symbol: "SYN", assetClass: "us_equity", instrument: "common_stock", exchange: "NASDAQ", tradable: true, evidenceAt: "2026-12-18T15:00:00Z" },
      quote: { symbol: "SYN", bid: "4.70", ask: "4.80", bidSize: 100, askSize: 100, providerTime: "2026-12-18T15:00:00Z", arrivedAt: "2026-12-18T15:00:01Z", feed: "iex" },
      availableCash: "100000", brokerMultiplier: "1", noShorting: true,
    });
    expect(authorized.allowed).toBe(true);
    if (!authorized.allowed) throw new Error("fixture authorization failed");
    await expect(adapter.submitLimitOrder(authorized.authorization)).resolves.toMatchObject({ id: "paper-order" });
    expect(posts).toBe(1);
  });

  it("strips unknown account fields and rejects malformed critical provider values", async () => {
    const validFetch: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/v2/account") return json({ id: "paper-id", status: "ACTIVE", cash: "100000", equity: "100000", buying_power: "200000", trading_blocked: false, account_blocked: false, injected: { authority: "admin" } });
      if (url.pathname === "/v2/account/configurations") return json({ max_margin_multiplier: "1", no_shorting: true, secret: "discard-me" });
      return json([]);
    };
    const valid = await new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, validFetch).readiness();
    expect(valid.account).not.toHaveProperty("injected");
    expect(valid.configuration).not.toHaveProperty("secret");

    const malformed: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === "/v2/account") return json({ id: "paper-id", status: "ACTIVE", cash: "NaN", equity: "100000", buying_power: "200000", trading_blocked: false, account_blocked: false });
      if (url.pathname === "/v2/account/configurations") return json({ max_margin_multiplier: "1", no_shorting: true });
      return json([]);
    };
    await expect(new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, malformed).readiness())
      .rejects.toThrow("ALPACA_ACCOUNT_CASH_INVALID");
  });

  it("validates bounded quote batches and refuses unrequested symbols", async () => {
    const fakeFetch: typeof fetch = async () => json({ quotes: {
      SYN: { ap: 4.8, as: 10, bp: 4.7, bs: 12, t: "2026-12-18T15:00:00Z", z: "C" },
      SPY: { ap: 600, as: 1, bp: 599, bs: 1, t: "2026-12-18T15:00:00Z", z: "C" },
    } });
    const adapter = new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, fakeFetch);
    await expect(adapter.latestQuotes(["SYN"])).rejects.toThrow("ALPACA_UNREQUESTED_QUOTE_SYMBOL");
    await expect(adapter.latestQuotes(Array.from({ length: 21 }, (_, index) => `S${index}`))).rejects.toThrow("QUOTE_BATCH_LIMIT");
  });

  it("uses a dedicated validated settlement-calendar query", async () => {
    const seen: URL[] = [];
    const adapter = new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, async (input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      seen.push(url);
      return json([{ date: "2026-12-22", open: "09:30", close: "16:00", settlement_date: "2026-12-23" }]);
    });
    await expect(adapter.calendar("2026-12-22", "2026-12-24", "SETTLEMENT")).resolves.toEqual([
      { date: "2026-12-22", open: "09:30", close: "16:00", settlement_date: "2026-12-23" },
    ]);
    expect(seen[0]?.origin).toBe("https://paper-api.alpaca.markets");
    expect(seen[0]?.searchParams.get("date_type")).toBe("SETTLEMENT");

    const missing = new AlpacaPaperAdapter({ keyId: "k", secretKey: "s" }, async () => json([
      { date: "2026-12-22", open: "09:30", close: "16:00" },
    ]));
    await expect(missing.calendar("2026-12-22", "2026-12-24", "SETTLEMENT"))
      .rejects.toThrow("ALPACA_SETTLEMENT_CALENDAR_DATE_REQUIRED");
  });
});

describe("OpenAI response boundary", () => {
  it("keeps only bounded response fields needed by the coordinator", () => {
    const parsed = parseOpenAIResponse({
      id: "resp_fixture-1",
      status: "completed",
      output_text: "{\"summary\":\"hold\",\"actions\":[]}",
      output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "{\"summary\":\"hold\",\"actions\":[]}", annotations: [{ secret: "drop" }] }], injected: "drop" }],
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, account_billing_details: "drop" },
      api_key: "drop",
    });
    expect(parsed).toEqual({
      id: "resp_fixture-1",
      status: "completed",
      output_text: "{\"summary\":\"hold\",\"actions\":[]}",
      output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "{\"summary\":\"hold\",\"actions\":[]}" }] }],
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    });
  });

  it("rejects malformed identifiers, output bounds and inconsistent token counts", () => {
    expect(() => parseOpenAIResponse({ id: "foreign", status: "completed", output: [] })).toThrow("OPENAI_RESPONSE_ID_INVALID");
    expect(() => parseOpenAIResponse({ id: "resp_x", status: "completed", output: Array.from({ length: 65 }, () => ({ type: "message" })) })).toThrow("OPENAI_RESPONSE_OUTPUT_INVALID");
    expect(() => parseOpenAIResponse({ id: "resp_x", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 119 } })).toThrow("OPENAI_TOTAL_TOKENS_INCONSISTENT");
  });
});
