import { fetchJson } from "./http";
import { assertAuthorizedPaperOrder, type AuthorizedPaperOrder, type PaperBrokerOrder } from "../fund/orders";

export const ALPACA_PAPER_ORIGIN = "https://paper-api.alpaca.markets";
export const ALPACA_DATA_ORIGIN = "https://data.alpaca.markets";
export const MARKET_REFERENCE_SYMBOLS = ["SPY", "IWM", "QQQ", "DIA"] as const;

export interface AlpacaCredentials {
  readonly keyId: string;
  readonly secretKey: string;
}

export interface AlpacaAccount {
  readonly created_at?: string;
  readonly id: string;
  readonly status: string;
  readonly cash: string;
  readonly equity: string;
  readonly buying_power: string;
  readonly regt_buying_power?: string;
  readonly trading_blocked: boolean;
  readonly account_blocked: boolean;
}

export interface AlpacaConfiguration {
  readonly max_margin_multiplier: string;
  readonly no_shorting: boolean;
}

export interface AlpacaPosition {
  readonly asset_id: string;
  readonly symbol: string;
  readonly exchange: string;
  readonly asset_class: string;
  readonly qty: string;
  readonly qty_available: string;
  readonly avg_entry_price: string;
  readonly side: "long";
}

export interface AlpacaOrder {
  readonly id: string;
  readonly client_order_id: string;
  readonly symbol: string;
  readonly status: string;
  readonly side: "buy" | "sell";
  readonly qty: string;
  readonly filled_qty: string;
  readonly type: "limit";
  readonly time_in_force: "day";
  readonly limit_price: string;
  readonly created_at: string;
}

export interface AlpacaActivity {
  readonly net_amount?: string;
  readonly status?: string;
  readonly id: string;
  readonly activity_type: string;
  readonly order_id: string | null;
  readonly symbol: string | null;
  readonly qty: string | null;
  readonly price: string | null;
  readonly transaction_time: string | null;
}

export interface AlpacaClock {
  readonly is_open: boolean;
  readonly timestamp: string;
  readonly next_open: string;
  readonly next_close: string;
}

export interface AlpacaCalendarDay {
  readonly date: string;
  readonly open: string;
  readonly close: string;
  readonly settlement_date: string | null;
}

export interface AlpacaAsset {
  readonly id: string;
  readonly class: string;
  readonly exchange: string;
  readonly symbol: string;
  readonly name: string;
  readonly status: string;
  readonly tradable: boolean;
  readonly marginable: boolean;
  readonly shortable: boolean;
  readonly fractionable: boolean;
}

export interface AlpacaQuote {
  readonly symbol: string;
  readonly askPrice: string;
  readonly askSize: number;
  readonly bidPrice: string;
  readonly bidSize: number;
  readonly timestamp: string;
  readonly tape: string | null;
}

export interface AlpacaLatestQuotes {
  readonly quotes: Readonly<Record<string, AlpacaQuote>>;
}

export interface AlpacaBar {
  readonly timestamp: string;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume: number;
  readonly tradeCount: number;
  readonly volumeWeightedPrice: string | null;
}

export interface AlpacaBarsResponse {
  readonly bars: Readonly<Record<(typeof MARKET_REFERENCE_SYMBOLS)[number], readonly AlpacaBar[]>>;
  readonly nextPageToken: string | null;
}

// A completed opening credit explains the starting cash. It never adds cash.
export function openingCredit(account: AlpacaAccount, activity: AlpacaActivity): boolean {
  return openingCreditIssue(account, activity) === null;
}

export function openingCreditIssue(account: AlpacaAccount, activity: AlpacaActivity): string | null {
  if (activity.activity_type !== "CSD" && activity.activity_type !== "JNLC") return "unexpected activity type";
  if (activity.status !== "executed") return "execution unverified";
  if (!/^100000(?:\.0+)?$/.test(activity.net_amount ?? "")) return "amount differs from opening balance";
  if (activity.order_id || activity.symbol || activity.qty !== null || activity.price !== null) return "trade fields present";
  if (!account.created_at || !activity.transaction_time) return "missing creation or activity date";
  const created = new Date(account.created_at);
  if (!Number.isFinite(created.valueOf()) || !/^\d{4}-\d{2}-\d{2}T/.test(account.created_at)) return "invalid account creation date";
  const nyDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(created);
  return activity.transaction_time === nyDate || activity.transaction_time === created.toISOString().slice(0, 10)
    ? null : "activity date differs from account creation";
}

export interface ReadinessResult {
  readonly account: AlpacaAccount;
  readonly configuration: AlpacaConfiguration;
  readonly positions: readonly AlpacaPosition[];
  readonly openOrders: readonly AlpacaOrder[];
  readonly recentActivities: readonly AlpacaActivity[];
  readonly restrictionsEffective: boolean;
  readonly cleanOpeningAccount: boolean;
  readonly proposedConfigurationPatch: Readonly<{ max_margin_multiplier: "1"; no_shorting: true }> | null;
}

export type AlpacaOrderRequest = PaperBrokerOrder;

export class AlpacaPaperAdapter {
  constructor(
    private readonly credentials: AlpacaCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!credentials.keyId || !credentials.secretKey) throw new Error("ALPACA_PAPER_CREDENTIALS_MISSING");
  }

  private headers(): HeadersInit {
    return {
      "APCA-API-KEY-ID": this.credentials.keyId,
      "APCA-API-SECRET-KEY": this.credentials.secretKey,
      "Accept": "application/json",
    };
  }

  private async trading(path: string, init?: RequestInit): Promise<unknown> {
    return fetchJson<unknown>({ fetchImpl: this.fetchImpl, expectedOrigin: ALPACA_PAPER_ORIGIN, path, init: { ...init, headers: { ...this.headers(), ...(init?.headers ?? {}) } } });
  }

  private async data(path: string): Promise<unknown> {
    return fetchJson<unknown>({ fetchImpl: this.fetchImpl, expectedOrigin: ALPACA_DATA_ORIGIN, path, init: { method: "GET", headers: this.headers() } });
  }

  async readiness(): Promise<ReadinessResult> {
    const [account, configuration, positions, openOrders, recentActivities] = await Promise.all([
      this.trading("/v2/account", { method: "GET" }).then(parseAccount),
      this.trading("/v2/account/configurations", { method: "GET" }).then(parseConfiguration),
      this.trading("/v2/positions", { method: "GET" }).then((value) => parseBoundedArray(value, 500, parsePosition, "positions")),
      this.trading("/v2/orders?status=open&limit=500&direction=asc", { method: "GET" }).then((value) => parseBoundedArray(value, 500, parseOrder, "orders")),
      this.trading("/v2/account/activities?direction=desc&page_size=100", { method: "GET" }).then((value) => parseBoundedArray(value, 100, parseActivity, "activities")),
    ]);
    const restrictionsEffective = configuration.max_margin_multiplier === "1" && configuration.no_shorting === true;
    const cleanOpeningAccount = account.cash === "100000" || account.cash === "100000.00";
    const equityClean = account.equity === "100000" || account.equity === "100000.00";
    const clean = cleanOpeningAccount && equityClean && positions.length === 0 && openOrders.length === 0
      && (recentActivities.length === 0 || (recentActivities.length === 1 && openingCredit(account, recentActivities[0]!)))
      && account.status === "ACTIVE" && !account.trading_blocked && !account.account_blocked;
    return {
      account,
      configuration,
      positions,
      openOrders,
      recentActivities,
      restrictionsEffective,
      cleanOpeningAccount: clean,
      proposedConfigurationPatch: restrictionsEffective ? null : { max_margin_multiplier: "1", no_shorting: true },
    };
  }

  async applyCashOnlyRestrictions(ownerConfirmed: boolean): Promise<AlpacaConfiguration> {
    if (!ownerConfirmed) throw new Error("EXPLICIT_OWNER_CONFIRMATION_REQUIRED");
    parseConfiguration(await this.trading("/v2/account/configurations", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ max_margin_multiplier: "1", no_shorting: true }),
    }));
    const effective = parseConfiguration(await this.trading("/v2/account/configurations", { method: "GET" }));
    if (effective.max_margin_multiplier !== "1" || effective.no_shorting !== true) throw new Error("BROKER_RESTRICTIONS_NOT_EFFECTIVE");
    return effective;
  }

  async clock(): Promise<AlpacaClock> {
    return parseClock(await this.trading("/v2/clock", { method: "GET" }));
  }

  async calendar(start: string, end: string, dateType?: "TRADING" | "SETTLEMENT"): Promise<readonly AlpacaCalendarDay[]> {
    assertDateRange(start, end, 370);
    const query = new URLSearchParams({ start, end });
    if (dateType !== undefined) query.set("date_type", dateType);
    const calendar = parseBoundedArray(await this.trading(`/v2/calendar?${query}`, { method: "GET" }), 370, parseCalendarDay, "calendar");
    if (dateType === "SETTLEMENT" && calendar.some((day) => day.settlement_date === null)) {
      throw new Error("ALPACA_SETTLEMENT_CALENDAR_DATE_REQUIRED");
    }
    return calendar;
  }

  async assets(symbols: readonly string[]): Promise<readonly AlpacaAsset[]> {
    const checked = validateSymbols(symbols, "ASSET_BATCH_LIMIT");
    return Promise.all(checked.map(async (symbol) => {
      const asset = parseAsset(await this.trading(`/v2/assets/${encodeURIComponent(symbol)}`, { method: "GET" }));
      if (asset.symbol !== symbol) throw new Error("ALPACA_ASSET_SYMBOL_MISMATCH");
      return asset;
    }));
  }

  async latestQuotes(symbols: readonly string[]): Promise<AlpacaLatestQuotes> {
    const checked = validateSymbols(symbols, "QUOTE_BATCH_LIMIT");
    const query = new URLSearchParams({ symbols: checked.join(","), feed: "iex" });
    return parseLatestQuotes(await this.data(`/v2/stocks/quotes/latest?${query}`), new Set(checked));
  }

  async marketReferenceBars(start: string, end: string): Promise<AlpacaBarsResponse> {
    assertDateRange(start, end, 35);
    const query = new URLSearchParams({
      symbols: MARKET_REFERENCE_SYMBOLS.join(","), timeframe: "1Day", start, end,
      feed: "iex", adjustment: "split", limit: "1000",
    });
    return parseBars(await this.data(`/v2/stocks/bars?${query}`));
  }

  async submitLimitOrder(authorization: AuthorizedPaperOrder): Promise<AlpacaOrder> {
    assertAuthorizedPaperOrder(authorization);
    const order = authorization.order;
    if (MARKET_REFERENCE_SYMBOLS.includes(order.symbol.toUpperCase() as (typeof MARKET_REFERENCE_SYMBOLS)[number])) {
      throw new Error("MARKET_REFERENCE_NOT_TRADABLE");
    }
    if (order.type !== "limit" || order.time_in_force !== "day" || order.extended_hours !== false) throw new Error("UNSAFE_ORDER_SHAPE");
    return parseOrder(await this.trading("/v2/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(order),
    }));
  }

  async orderByClientId(clientOrderId: string): Promise<AlpacaOrder> {
    if (!validId(clientOrderId)) throw new Error("INVALID_CLIENT_ORDER_ID");
    const query = new URLSearchParams({ client_order_id: clientOrderId });
    return parseOrder(await this.trading(`/v2/orders:by_client_order_id?${query}`, { method: "GET" }));
  }

  async cancelOrder(orderId: string): Promise<void> {
    if (!validId(orderId)) throw new Error("INVALID_PROVIDER_ORDER_ID");
    await this.trading(`/v2/orders/${encodeURIComponent(orderId)}`, { method: "DELETE" });
  }

  async cancelAllOwnedOpenOrders(ownedOrderIds: readonly string[]): Promise<readonly { id: string; status: "requested" | "failed" }[]> {
    if (ownedOrderIds.length > 100) throw new Error("CANCEL_BATCH_LIMIT");
    const results = [];
    for (const id of ownedOrderIds) {
      try { await this.cancelOrder(id); results.push({ id, status: "requested" as const }); }
      catch { results.push({ id, status: "failed" as const }); }
    }
    return results;
  }
}

const DECIMAL = /^-?\d{1,18}(?:\.\d{1,9})?$/;
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,14}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_TIME = /^\d{2}:\d{2}(?::\d{2})?$/;

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`ALPACA_${label.toUpperCase()}_INVALID`);
  return value as Record<string, unknown>;
}

function textField(value: unknown, field: string, maximum = 128): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
  }
  return value;
}

function optionalText(value: unknown, field: string, maximum = 128): string | null {
  if (value === undefined || value === null || value === "") return null;
  return textField(value, field, maximum);
}

function booleanField(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
  return value;
}

function decimalField(value: unknown, field: string): string {
  const result = textField(value, field, 32);
  if (!DECIMAL.test(result)) throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
  return result;
}

function nonnegativeDecimal(value: unknown, field: string): string {
  const result = decimalField(value, field);
  if (result.startsWith("-")) throw new Error(`ALPACA_${field.toUpperCase()}_NEGATIVE`);
  return result;
}

function finiteNumber(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > Number.MAX_SAFE_INTEGER) {
    throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
  }
  return value;
}

function integerField(value: unknown, field: string): number {
  const result = finiteNumber(value, field);
  if (!Number.isSafeInteger(result)) throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
  return result;
}

function isoInstant(value: unknown, field: string): string {
  const result = textField(value, field, 48);
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(result) || !Number.isFinite(Date.parse(result))) {
    throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
  }
  return result;
}

function symbolField(value: unknown, field = "symbol"): string {
  const result = textField(value, field, 15);
  if (!SYMBOL.test(result)) throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
  return result;
}

function identifierField(value: unknown, field: string): string {
  const result = textField(value, field, 128);
  if (!IDENTIFIER.test(result)) throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
  return result;
}

function validId(value: string): boolean { return IDENTIFIER.test(value); }

function parseAccount(value: unknown): AlpacaAccount {
  const item = record(value, "account");
  return {
    id: identifierField(item.id, "account_id"),
    ...(item.created_at ? { created_at: textField(item.created_at, "account_created", 48) } : {}),
    status: textField(item.status, "account_status", 32),
    cash: decimalField(item.cash, "account_cash"),
    equity: decimalField(item.equity, "account_equity"),
    buying_power: decimalField(item.buying_power, "account_buying_power"),
    ...(item.regt_buying_power === undefined ? {} : { regt_buying_power: decimalField(item.regt_buying_power, "account_regt_buying_power") }),
    trading_blocked: booleanField(item.trading_blocked, "account_trading_blocked"),
    account_blocked: booleanField(item.account_blocked, "account_blocked"),
  };
}

function parseConfiguration(value: unknown): AlpacaConfiguration {
  const item = record(value, "configuration");
  const multiplier = textField(item.max_margin_multiplier, "max_margin_multiplier", 8);
  if (!/^\d+(?:\.\d+)?$/.test(multiplier)) throw new Error("ALPACA_MAX_MARGIN_MULTIPLIER_INVALID");
  return { max_margin_multiplier: multiplier, no_shorting: booleanField(item.no_shorting, "no_shorting") };
}

function parsePosition(value: unknown): AlpacaPosition {
  const item = record(value, "position");
  const side = textField(item.side, "position_side", 8);
  if (side !== "long") throw new Error("ALPACA_NON_LONG_POSITION_REFUSED");
  return {
    asset_id: identifierField(item.asset_id, "position_asset_id"),
    symbol: symbolField(item.symbol),
    exchange: textField(item.exchange, "position_exchange", 16),
    asset_class: textField(item.asset_class, "position_asset_class", 32),
    qty: nonnegativeDecimal(item.qty, "position_qty"),
    qty_available: nonnegativeDecimal(item.qty_available ?? item.qty, "position_qty_available"),
    avg_entry_price: nonnegativeDecimal(item.avg_entry_price, "position_avg_entry_price"),
    side,
  };
}

function parseOrder(value: unknown): AlpacaOrder {
  const item = record(value, "order");
  const side = textField(item.side, "order_side", 8);
  const type = textField(item.type ?? item.order_type, "order_type", 16);
  const tif = textField(item.time_in_force, "order_time_in_force", 16);
  if (side !== "buy" && side !== "sell") throw new Error("ALPACA_ORDER_SIDE_INVALID");
  if (type !== "limit" || tif !== "day") throw new Error("ALPACA_UNEXPECTED_ORDER_SHAPE");
  return {
    id: identifierField(item.id, "order_id"),
    client_order_id: identifierField(item.client_order_id, "client_order_id"),
    symbol: symbolField(item.symbol),
    status: textField(item.status, "order_status", 32),
    side,
    qty: nonnegativeDecimal(item.qty, "order_qty"),
    filled_qty: nonnegativeDecimal(item.filled_qty, "order_filled_qty"),
    type,
    time_in_force: tif,
    limit_price: nonnegativeDecimal(item.limit_price, "order_limit_price"),
    created_at: isoInstant(item.created_at ?? item.submitted_at, "order_created_at"),
  };
}

function parseActivity(value: unknown): AlpacaActivity {
  const item = record(value, "activity");
  const type = textField(item.activity_type, "activity_type", 32).toUpperCase();
  const orderId = optionalText(item.order_id, "activity_order_id", 128);
  if (orderId !== null && !IDENTIFIER.test(orderId)) throw new Error("ALPACA_ACTIVITY_ORDER_ID_INVALID");
  const symbol = optionalText(item.symbol, "activity_symbol", 15);
  if (symbol !== null && !SYMBOL.test(symbol)) throw new Error("ALPACA_ACTIVITY_SYMBOL_INVALID");
  const transactionTime = optionalText(item.transaction_time ?? item.date, "activity_time", 48);
  if (transactionTime !== null && !Number.isFinite(Date.parse(transactionTime))) throw new Error("ALPACA_ACTIVITY_TIME_INVALID");
  return {
    id: identifierField(item.id, "activity_id"),
    ...(item.net_amount != null ? { net_amount: decimalField(item.net_amount, "activity_net_amount") } : {}),
    ...(item.status ? { status: textField(item.status, "activity_status", 32).toLowerCase() } : {}),
    activity_type: type,
    order_id: orderId,
    symbol,
    qty: item.qty === undefined || item.qty === null ? null : nonnegativeDecimal(item.qty, "activity_qty"),
    price: item.price === undefined || item.price === null ? null : nonnegativeDecimal(item.price, "activity_price"),
    transaction_time: transactionTime,
  };
}

function parseClock(value: unknown): AlpacaClock {
  const item = record(value, "clock");
  return {
    is_open: booleanField(item.is_open, "clock_is_open"),
    timestamp: isoInstant(item.timestamp, "clock_timestamp"),
    next_open: isoInstant(item.next_open, "clock_next_open"),
    next_close: isoInstant(item.next_close, "clock_next_close"),
  };
}

function parseCalendarDay(value: unknown): AlpacaCalendarDay {
  const item = record(value, "calendar_day");
  const date = textField(item.date, "calendar_date", 10);
  const open = textField(item.open, "calendar_open", 8);
  const close = textField(item.close, "calendar_close", 8);
  if (!DATE.test(date) || !CLOCK_TIME.test(open) || !CLOCK_TIME.test(close)) throw new Error("ALPACA_CALENDAR_DAY_INVALID");
  const settlement = optionalText(item.settlement_date, "settlement_date", 10);
  if (settlement !== null && !DATE.test(settlement)) throw new Error("ALPACA_SETTLEMENT_DATE_INVALID");
  return { date, open, close, settlement_date: settlement };
}

function parseAsset(value: unknown): AlpacaAsset {
  const item = record(value, "asset");
  return {
    id: identifierField(item.id, "asset_id"),
    class: textField(item.class, "asset_class", 32),
    exchange: textField(item.exchange, "asset_exchange", 16),
    symbol: symbolField(item.symbol),
    name: textField(item.name, "asset_name", 240),
    status: textField(item.status, "asset_status", 32),
    tradable: booleanField(item.tradable, "asset_tradable"),
    marginable: booleanField(item.marginable, "asset_marginable"),
    shortable: booleanField(item.shortable, "asset_shortable"),
    fractionable: booleanField(item.fractionable, "asset_fractionable"),
  };
}

function parseLatestQuotes(value: unknown, requested: ReadonlySet<string>): AlpacaLatestQuotes {
  const top = record(value, "latest_quotes");
  const source = record(top.quotes, "quotes");
  if (Object.keys(source).length > 20) throw new Error("ALPACA_QUOTES_LIMIT_EXCEEDED");
  const quotes: Record<string, AlpacaQuote> = Object.create(null) as Record<string, AlpacaQuote>;
  for (const [symbol, raw] of Object.entries(source)) {
    if (!requested.has(symbol)) throw new Error("ALPACA_UNREQUESTED_QUOTE_SYMBOL");
    const item = record(raw, "quote");
    quotes[symbol] = {
      symbol,
      askPrice: nonnegativeDecimal(numberOrDecimal(item.ap, "quote_ask_price"), "quote_ask_price"),
      askSize: integerField(item.as, "quote_ask_size"),
      bidPrice: nonnegativeDecimal(numberOrDecimal(item.bp, "quote_bid_price"), "quote_bid_price"),
      bidSize: integerField(item.bs, "quote_bid_size"),
      timestamp: isoInstant(item.t, "quote_timestamp"),
      tape: optionalText(item.z, "quote_tape", 8),
    };
  }
  return { quotes };
}

function parseBars(value: unknown): AlpacaBarsResponse {
  const top = record(value, "bars_response");
  const source = record(top.bars, "bars");
  const allowed = new Set<string>(MARKET_REFERENCE_SYMBOLS);
  const bars = Object.create(null) as Record<(typeof MARKET_REFERENCE_SYMBOLS)[number], AlpacaBar[]>;
  for (const [symbol, raw] of Object.entries(source)) {
    if (!allowed.has(symbol)) throw new Error("ALPACA_UNREQUESTED_BAR_SYMBOL");
    bars[symbol as (typeof MARKET_REFERENCE_SYMBOLS)[number]] = parseBoundedArray(raw, 1000, parseBar, "bars");
  }
  const token = optionalText(top.next_page_token, "bars_next_page_token", 512);
  return { bars, nextPageToken: token };
}

function parseBar(value: unknown): AlpacaBar {
  const item = record(value, "bar");
  return {
    timestamp: isoInstant(item.t, "bar_timestamp"),
    open: nonnegativeDecimal(numberOrDecimal(item.o, "bar_open"), "bar_open"),
    high: nonnegativeDecimal(numberOrDecimal(item.h, "bar_high"), "bar_high"),
    low: nonnegativeDecimal(numberOrDecimal(item.l, "bar_low"), "bar_low"),
    close: nonnegativeDecimal(numberOrDecimal(item.c, "bar_close"), "bar_close"),
    volume: finiteNumber(item.v, "bar_volume"),
    tradeCount: integerField(item.n, "bar_trade_count"),
    volumeWeightedPrice: item.vw === undefined || item.vw === null ? null : nonnegativeDecimal(numberOrDecimal(item.vw, "bar_vwap"), "bar_vwap"),
  };
}

function numberOrDecimal(value: unknown, field: string): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`ALPACA_${field.toUpperCase()}_INVALID`);
    return String(value);
  }
  return textField(value, field, 32);
}

function parseBoundedArray<T>(value: unknown, maximum: number, parser: (item: unknown) => T, label: string): T[] {
  if (!Array.isArray(value) || value.length > maximum) throw new Error(`ALPACA_${label.toUpperCase()}_INVALID`);
  return value.map(parser);
}

function validateSymbols(symbols: readonly string[], limitCode: string): readonly string[] {
  if (symbols.length === 0 || symbols.length > 20) throw new Error(limitCode);
  const checked = symbols.map((symbol) => symbolField(symbol));
  if (new Set(checked).size !== checked.length) throw new Error("DUPLICATE_SYMBOL");
  return checked;
}

function assertDateRange(start: string, end: string, maximumDays: number): void {
  if (!DATE.test(start) || !DATE.test(end)) throw new Error("INVALID_MARKET_DATE_RANGE");
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs || endMs - startMs > maximumDays * 86_400_000) {
    throw new Error("INVALID_MARKET_DATE_RANGE");
  }
}
