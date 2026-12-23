import { Fixed, fixed } from "../shared/decimal";
import type { MoneyInput } from "./accounting";

export const MARKET_PROXY_SYMBOLS = new Set(["SPY", "IWM", "QQQ", "DIA"]);

export interface AssetEvidence {
  readonly symbol: string;
  readonly assetClass: "us_equity" | string;
  readonly instrument: "common_stock" | string;
  readonly exchange: "NYSE" | "NASDAQ" | "AMEX" | string;
  readonly tradable: boolean;
  readonly shortable?: boolean;
  readonly evidenceAt: string;
}

export interface QuoteEvidence {
  readonly symbol: string;
  readonly bid: MoneyInput;
  readonly ask: MoneyInput;
  readonly bidSize: number;
  readonly askSize: number;
  readonly providerTime: string;
  readonly arrivedAt: string;
  readonly feed: "iex";
}

export interface PaperOrderProposal {
  readonly intentId: string;
  readonly symbol: string;
  readonly side: "buy" | "sell";
  readonly quantity: number;
  readonly limitPrice: MoneyInput;
  readonly type: "limit";
  readonly timeInForce: "day";
  readonly decisionAt: string;
  readonly validityDeadline: string;
}

export interface OrderGateContext {
  readonly now: string;
  readonly sessionOpen: boolean;
  readonly regularSessionClose: string;
  readonly asset: AssetEvidence;
  readonly quote: QuoteEvidence;
  readonly availableCash?: MoneyInput;
  readonly availableLongShares?: number;
  readonly remainingDisplayedAskSize?: number;
  readonly remainingDisplayedBidSize?: number;
  readonly maxQuoteAgeSeconds?: number;
  readonly maxDecisionAgeSeconds?: number;
  readonly maxSpreadBps?: number;
  readonly entryPriceExclusiveMax?: MoneyInput;
  readonly brokerMultiplier?: string;
  readonly noShorting?: boolean;
}

export type OrderGateCode =
  | "INVALID_ORDER"
  | "MARKET_CLOSED"
  | "EXPIRES_AFTER_SESSION"
  | "ASSET_MISMATCH"
  | "INELIGIBLE_INSTRUMENT"
  | "MARKET_PROXY_NOT_TRADABLE"
  | "QUOTE_MISMATCH"
  | "STALE_QUOTE"
  | "STALE_DECISION"
  | "FUTURE_EVIDENCE"
  | "BAD_QUOTE"
  | "SPREAD_TOO_WIDE"
  | "PRICE_CAP"
  | "INSUFFICIENT_DISPLAYED_SIZE"
  | "INSUFFICIENT_SETTLED_CASH"
  | "INSUFFICIENT_LONG_SHARES"
  | "BROKER_RESTRICTIONS_UNVERIFIED";

export type OrderGateResult =
  | { readonly allowed: true; readonly notional: Fixed; readonly spreadBps: Fixed }
  | { readonly allowed: false; readonly code: OrderGateCode; readonly detail: string };

export interface PaperBrokerOrder {
  readonly symbol: string;
  readonly qty: string;
  readonly side: "buy" | "sell";
  readonly type: "limit";
  readonly time_in_force: "day";
  readonly limit_price: string;
  readonly client_order_id: string;
  readonly extended_hours: false;
}

export interface AuthorizedPaperOrder {
  readonly order: PaperBrokerOrder;
  readonly notional: Fixed;
  readonly evidenceAt: string;
}

const authorizedDispatches = new WeakSet<object>();

export type PaperOrderAuthorization =
  | { readonly allowed: true; readonly authorization: AuthorizedPaperOrder }
  | { readonly allowed: false; readonly code: OrderGateCode; readonly detail: string };

/** The only constructor for an adapter-dispatchable paper order. */
export function authorizePaperOrder(proposal: PaperOrderProposal, context: OrderGateContext): PaperOrderAuthorization {
  const gate = validatePaperOrder(proposal, context);
  if (!gate.allowed) return gate;
  const authorization: AuthorizedPaperOrder = {
    order: {
      symbol: proposal.symbol,
      qty: String(proposal.quantity),
      side: proposal.side,
      type: "limit",
      time_in_force: "day",
      limit_price: fixed(proposal.limitPrice).toFixed(8).replace(/0+$/, "").replace(/\.$/, ""),
      client_order_id: proposal.intentId,
      extended_hours: false,
    },
    notional: gate.notional,
    evidenceAt: context.now,
  };
  authorizedDispatches.add(authorization);
  return { allowed: true, authorization };
}

export function assertAuthorizedPaperOrder(value: AuthorizedPaperOrder): void {
  if (!authorizedDispatches.has(value)) throw new Error("ORDER_MUST_PASS_CURRENT_POLICY_GATE");
}

/**
 * Final local gate.  The same function is used by runtime and deterministic
 * replay; no provider acceptance or nominal buying-power value can relax it.
 */
export function validatePaperOrder(proposal: PaperOrderProposal, context: OrderGateContext): OrderGateResult {
  const now = instant(context.now, "now");
  const decisionAt = instant(proposal.decisionAt, "decisionAt");
  const deadline = instant(proposal.validityDeadline, "validityDeadline");
  const close = instant(context.regularSessionClose, "regularSessionClose");
  const quoteAt = instant(context.quote.providerTime, "quote providerTime");
  const arrivedAt = instant(context.quote.arrivedAt, "quote arrivedAt");
  const assetAt = instant(context.asset.evidenceAt, "asset evidenceAt");
  if (!validId(proposal.intentId) || !validSymbol(proposal.symbol)
    || !Number.isSafeInteger(proposal.quantity) || proposal.quantity <= 0
    || proposal.type !== "limit" || proposal.timeInForce !== "day") {
    return denied("INVALID_ORDER", "Whole-share regular-session DAY limit orders are required");
  }
  if (!context.sessionOpen || now >= close || now >= deadline) {
    return denied("MARKET_CLOSED", "The verified regular session or proposal validity has ended");
  }
  if (deadline > close) return denied("EXPIRES_AFTER_SESSION", "The order deadline cannot extend past this session");
  if (context.asset.symbol !== proposal.symbol) return denied("ASSET_MISMATCH", "Asset evidence is for another symbol");
  if (context.quote.symbol !== proposal.symbol || context.quote.feed !== "iex") {
    return denied("QUOTE_MISMATCH", "Quote evidence is for another symbol or feed");
  }
  if (MARKET_PROXY_SYMBOLS.has(proposal.symbol)) {
    return denied("MARKET_PROXY_NOT_TRADABLE", "Market comparison proxies are read-only");
  }
  if (context.asset.assetClass !== "us_equity" || context.asset.instrument !== "common_stock"
    || !["NYSE", "NASDAQ", "AMEX"].includes(context.asset.exchange) || !context.asset.tradable) {
    return denied("INELIGIBLE_INSTRUMENT", "A tradable U.S. exchange-listed common stock is required");
  }
  if (decisionAt > now || quoteAt > now || arrivedAt > now || assetAt > now) {
    return denied("FUTURE_EVIDENCE", "Future observations cannot authorize an order");
  }
  const quoteAge = now - quoteAt;
  const decisionAge = now - decisionAt;
  if (quoteAge > (context.maxQuoteAgeSeconds ?? 60) * 1000) {
    return denied("STALE_QUOTE", "The quote is too old for submission");
  }
  if (decisionAge > (context.maxDecisionAgeSeconds ?? 90) * 1000) {
    return denied("STALE_DECISION", "The decision is too old for submission");
  }

  const bid = money(context.quote.bid);
  const ask = money(context.quote.ask);
  const limit = money(proposal.limitPrice);
  if (!bid.gt(Fixed.ZERO) || !ask.gt(Fixed.ZERO) || !limit.gt(Fixed.ZERO) || !ask.gt(bid)) {
    return denied("BAD_QUOTE", "A positive, unlocked and uncrossed two-sided quote is required");
  }
  const spreadBps = ask.sub(bid).mul(Fixed.parse("20000")).div(ask.add(bid));
  if (proposal.side === "buy" && spreadBps.gt(Fixed.parse(String(context.maxSpreadBps ?? 300)))) {
    return denied("SPREAD_TOO_WIDE", "The quoted spread exceeds the configured entry limit");
  }
  const notional = limit.mulInteger(proposal.quantity);

  if (proposal.side === "buy") {
    if (context.brokerMultiplier !== "1" || context.noShorting !== true) {
      return denied("BROKER_RESTRICTIONS_UNVERIFIED", "1× and long-only broker restrictions must be verified independently");
    }
    const priceCap = money(context.entryPriceExclusiveMax ?? "5.00");
    if (!ask.lt(priceCap) || !limit.lt(priceCap)) {
      return denied("PRICE_CAP", "Both fresh ask and purchase limit must be strictly below the entry cap");
    }
    const display = context.remainingDisplayedAskSize ?? context.quote.askSize;
    if (!Number.isSafeInteger(display) || display < proposal.quantity) {
      return denied("INSUFFICIENT_DISPLAYED_SIZE", "The request exceeds remaining displayed ask size");
    }
    const available = money(context.availableCash ?? Fixed.ZERO);
    if (notional.gt(available)) {
      return denied("INSUFFICIENT_SETTLED_CASH", "Settled, unreserved cash cannot fund the full limit commitment");
    }
  } else {
    const display = context.remainingDisplayedBidSize ?? context.quote.bidSize;
    if (!Number.isSafeInteger(display) || display < proposal.quantity) {
      return denied("INSUFFICIENT_DISPLAYED_SIZE", "The request exceeds remaining displayed bid size");
    }
    if (!Number.isSafeInteger(context.availableLongShares) || (context.availableLongShares ?? 0) < proposal.quantity) {
      return denied("INSUFFICIENT_LONG_SHARES", "Only filled, unreserved long shares may be sold");
    }
  }

  return { allowed: true, notional, spreadBps };
}

function money(value: MoneyInput): Fixed {
  const parsed = fixed(value);
  if (parsed.isNegative()) throw new RangeError("Money inputs must be non-negative");
  return parsed;
}

function instant(value: string, field: string): number {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new TypeError(`${field} must include a UTC offset`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new TypeError(`${field} must be an ISO instant`);
  return parsed;
}

function denied(code: OrderGateCode, detail: string): OrderGateResult {
  return { allowed: false, code, detail };
}

function validId(value: string): boolean { return /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value); }
function validSymbol(value: string): boolean { return /^[A-Z][A-Z0-9.-]{0,14}$/.test(value); }

