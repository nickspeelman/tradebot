import { Fixed, assertNonNegative, fixed } from "../shared/decimal";

export type MoneyInput = Fixed | string;

export interface EconomicInputs {
  readonly grossEquity: MoneyInput;
  /** List-price paid-provider use, before credits. */
  readonly paidInference: MoneyInput;
  /** Included/free use valued at the published economic rate. */
  readonly includedInference: MoneyInput;
  readonly omittedFees: MoneyInput;
  readonly otherOperatingCosts?: MoneyInput;
  readonly executedNotional: MoneyInput;
  readonly stressBps: number;
  readonly openingEquity?: MoneyInput;
}

export interface EconomicResult {
  readonly economicEquity: Fixed;
  readonly economicReturnPct: Fixed | null;
  readonly stressDeduction: Fixed;
  readonly stressedEquity: Fixed;
}

/**
 * Produces the four ledger figures without double-counting an actual cash
 * payment that is already represented by list-price provider consumption.
 */
export function calculateEconomicEquity(input: EconomicInputs): EconomicResult {
  const gross = asMoney(input.grossEquity, "grossEquity");
  const paid = asMoney(input.paidInference, "paidInference");
  const included = asMoney(input.includedInference, "includedInference");
  const fees = asMoney(input.omittedFees, "omittedFees");
  const other = asMoney(input.otherOperatingCosts ?? Fixed.ZERO, "otherOperatingCosts");
  const notional = asMoney(input.executedNotional, "executedNotional");
  if (!Number.isInteger(input.stressBps) || input.stressBps < 0 || input.stressBps > 10_000) {
    throw new RangeError("stressBps must be an integer from 0 through 10000");
  }

  const economicEquity = gross.sub(paid).sub(included).sub(fees).sub(other);
  const stressDeduction = notional.mul(Fixed.parse(String(input.stressBps))).div(Fixed.parse("10000"));
  const stressedEquity = economicEquity.sub(stressDeduction);
  const opening = input.openingEquity === undefined
    ? null
    : asMoney(input.openingEquity, "openingEquity");
  const economicReturnPct = opening === null || !opening.gt(Fixed.ZERO)
    ? null
    : economicEquity.sub(opening).div(opening).mul(Fixed.parse("100"));
  return { economicEquity, economicReturnPct, stressDeduction, stressedEquity };
}

export interface FeeFill {
  readonly side: "buy" | "sell";
  readonly quantity: number;
  readonly price: MoneyInput;
}

export interface FeeRates {
  readonly secPerSellDollar: MoneyInput;
  readonly catPerShare: MoneyInput;
  readonly tafPerSellShare: MoneyInput;
}

/** Versioned release schedule; credits and paper-broker omissions never erase it. */
export const PAPER_FEE_SCHEDULE_2026_12 = Object.freeze({
  version: "2026-12-22.1",
  secPerSellDollar: "0.0000206",
  catPerShare: "0.000003",
  tafPerSellShare: "0",
} as const);

export interface DailyFees {
  readonly sec: Fixed;
  readonly cat: Fixed;
  readonly taf: Fixed;
  readonly total: Fixed;
}

/**
 * Conservative cash hold for one contemplated purchase and an eventual sale
 * of the same shares. Each side is treated as its own account-day so daily
 * category rounding can never make the hold smaller than the published fee
 * schedule. This is a capacity hold only; actual fills are still aggregated
 * by account and trading day for reporting.
 */
export function conservativeRoundTripFeeHold(
  quantity: number,
  price: MoneyInput,
  rates: FeeRates,
): Fixed {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new RangeError("quantity must be a positive whole safe integer");
  }
  const entry = aggregateDailyFees([{ side: "buy", quantity, price }], rates);
  const exit = aggregateDailyFees([{ side: "sell", quantity, price }], rates);
  return entry.total.add(exit.total);
}

/** Aggregate first, then round each regulatory category upward once per day. */
export function aggregateDailyFees(fills: readonly FeeFill[], rates: FeeRates): DailyFees {
  const secRate = asMoney(rates.secPerSellDollar, "secPerSellDollar");
  const catRate = asMoney(rates.catPerShare, "catPerShare");
  const tafRate = asMoney(rates.tafPerSellShare, "tafPerSellShare");
  let sellNotional = Fixed.ZERO;
  let allShares = 0n;
  let sellShares = 0n;

  for (const fill of fills) {
    if (!Number.isSafeInteger(fill.quantity) || fill.quantity <= 0) {
      throw new RangeError("fill quantity must be a positive whole safe integer");
    }
    const price = asMoney(fill.price, "fill price");
    if (!price.gt(Fixed.ZERO)) throw new RangeError("fill price must be positive");
    const quantity = BigInt(fill.quantity);
    allShares += quantity;
    if (fill.side === "sell") {
      sellShares += quantity;
      sellNotional = sellNotional.add(price.mulInteger(quantity));
    }
  }

  const secRaw = sellNotional.mul(secRate);
  const catRaw = catRate.mulInteger(allShares);
  const tafRaw = tafRate.mulInteger(sellShares);
  const sec = roundPositiveFee(secRaw);
  const cat = roundPositiveFee(catRaw);
  const taf = roundPositiveFee(tafRaw);
  return { sec, cat, taf, total: sec.add(cat).add(taf) };
}

export interface CashAvailabilityInput {
  readonly settledCash: MoneyInput;
  readonly brokerCash: MoneyInput;
  readonly outstandingBuyPrincipal: MoneyInput;
  readonly otherHolds: MoneyInput;
}

/** max(0, min(settled, broker) - open buys - all other cost holds). */
export function availableSettledCash(input: CashAvailabilityInput): Fixed {
  const settled = asMoney(input.settledCash, "settledCash");
  const broker = asMoney(input.brokerCash, "brokerCash");
  const buys = asMoney(input.outstandingBuyPrincipal, "outstandingBuyPrincipal");
  const holds = asMoney(input.otherHolds, "otherHolds");
  return Fixed.max(Fixed.ZERO, Fixed.min(settled, broker).sub(buys).sub(holds));
}

export type ReservationResult =
  | { readonly accepted: true; readonly availableAfter: Fixed }
  | { readonly accepted: false; readonly code: "DUPLICATE" | "INSUFFICIENT_SETTLED_CASH"; readonly available: Fixed };

interface PurchaseReservation {
  remaining: Fixed;
  state: "reserved" | "unknown" | "released";
}

interface SettlementLot {
  readonly fillId: string;
  readonly amount: Fixed;
  readonly settlementDate: string;
  released: boolean;
}

/**
 * Serialized cash projection used inside a coordinator transaction.  Unknown
 * broker outcomes deliberately keep their reservation until reconciliation.
 */
export class CashLedger {
  private settledCash: Fixed;
  private brokerCash: Fixed;
  private otherHolds: Fixed;
  private readonly purchaseReservations = new Map<string, PurchaseReservation>();
  private readonly settlementLots = new Map<string, SettlementLot>();

  constructor(initialSettledCash: MoneyInput, brokerCash: MoneyInput = initialSettledCash) {
    this.settledCash = asMoney(initialSettledCash, "initialSettledCash");
    this.brokerCash = asMoney(brokerCash, "brokerCash");
    this.otherHolds = Fixed.ZERO;
  }

  setBrokerCash(value: MoneyInput): void {
    this.brokerCash = asMoney(value, "brokerCash");
  }

  setOtherHolds(value: MoneyInput): void {
    this.otherHolds = asMoney(value, "otherHolds");
  }

  available(): Fixed {
    return availableSettledCash({
      settledCash: this.settledCash,
      brokerCash: this.brokerCash,
      outstandingBuyPrincipal: this.outstandingBuyPrincipal(),
      otherHolds: this.otherHolds,
    });
  }

  reservePurchase(intentId: string, principalAndCosts: MoneyInput): ReservationResult {
    requireId(intentId, "intentId");
    if (this.purchaseReservations.has(intentId)) {
      return { accepted: false, code: "DUPLICATE", available: this.available() };
    }
    const amount = asMoney(principalAndCosts, "principalAndCosts");
    if (!amount.gt(Fixed.ZERO)) throw new RangeError("principalAndCosts must be positive");
    const available = this.available();
    if (amount.gt(available)) {
      return { accepted: false, code: "INSUFFICIENT_SETTLED_CASH", available };
    }
    this.purchaseReservations.set(intentId, { remaining: amount, state: "reserved" });
    return { accepted: true, availableAfter: available.sub(amount) };
  }

  markPurchaseUnknown(intentId: string): void {
    const reservation = this.requirePurchase(intentId);
    if (reservation.state !== "released") reservation.state = "unknown";
  }

  /** Converts the filled amount from a reservation into a settled-cash debit once. */
  applyBuyFill(intentId: string, fillId: string, amount: MoneyInput): void {
    requireId(fillId, "fillId");
    const dedupeId = `buy:${fillId}`;
    if (this.settlementLots.has(dedupeId)) return;
    const reservation = this.requirePurchase(intentId);
    const debit = asMoney(amount, "fill amount");
    if (!debit.gt(Fixed.ZERO) || debit.gt(reservation.remaining)) {
      throw new RangeError("fill debit must be positive and fit its reservation");
    }
    if (debit.gt(this.settledCash)) throw new RangeError("buy fill would create negative settled cash");
    reservation.remaining = reservation.remaining.sub(debit);
    reservation.state = "reserved";
    this.settledCash = this.settledCash.sub(debit);
    // Reuse the idempotency map without adding value to unsettled proceeds.
    this.settlementLots.set(dedupeId, { fillId: dedupeId, amount: Fixed.ZERO, settlementDate: "9999-12-31", released: true });
  }

  releasePurchase(intentId: string): void {
    const reservation = this.requirePurchase(intentId);
    reservation.remaining = Fixed.ZERO;
    reservation.state = "released";
  }

  recordSaleProceeds(fillId: string, amount: MoneyInput, settlementDate: string): void {
    requireId(fillId, "fillId");
    validateCivilDate(settlementDate);
    if (this.settlementLots.has(fillId)) return;
    const proceeds = asMoney(amount, "sale proceeds");
    if (!proceeds.gt(Fixed.ZERO)) throw new RangeError("sale proceeds must be positive");
    this.settlementLots.set(fillId, { fillId, amount: proceeds, settlementDate, released: false });
  }

  /** Release eligible lots only after a fresh reconciliation says cash agrees. */
  releaseSettlements(asOfDate: string, reconciled: boolean): Fixed {
    validateCivilDate(asOfDate);
    if (!reconciled) return Fixed.ZERO;
    let released = Fixed.ZERO;
    for (const lot of this.settlementLots.values()) {
      if (!lot.released && lot.settlementDate <= asOfDate) {
        lot.released = true;
        released = released.add(lot.amount);
      }
    }
    this.settledCash = this.settledCash.add(released);
    return released;
  }

  unsettledProceeds(): Fixed {
    let value = Fixed.ZERO;
    for (const lot of this.settlementLots.values()) if (!lot.released) value = value.add(lot.amount);
    return value;
  }

  snapshot(): { settledCash: Fixed; brokerCash: Fixed; reservedBuys: Fixed; otherHolds: Fixed; unsettledProceeds: Fixed; available: Fixed } {
    return {
      settledCash: this.settledCash,
      brokerCash: this.brokerCash,
      reservedBuys: this.outstandingBuyPrincipal(),
      otherHolds: this.otherHolds,
      unsettledProceeds: this.unsettledProceeds(),
      available: this.available(),
    };
  }

  private outstandingBuyPrincipal(): Fixed {
    let value = Fixed.ZERO;
    for (const reservation of this.purchaseReservations.values()) value = value.add(reservation.remaining);
    return value;
  }

  private requirePurchase(intentId: string): PurchaseReservation {
    const reservation = this.purchaseReservations.get(intentId);
    if (!reservation) throw new RangeError(`Unknown purchase reservation: ${intentId}`);
    return reservation;
  }
}

interface SellReservation { remaining: number; state: "reserved" | "unknown" | "released" }

export class ShareLedger {
  private readonly positions = new Map<string, number>();
  private readonly reservations = new Map<string, { symbol: string; value: SellReservation }>();
  private readonly appliedFills = new Set<string>();

  setFilledLong(symbol: string, quantity: number): void {
    validateSymbol(symbol);
    validateWholeQuantity(quantity, true);
    this.positions.set(symbol, quantity);
  }

  available(symbol: string): number {
    validateSymbol(symbol);
    let reserved = 0;
    for (const entry of this.reservations.values()) if (entry.symbol === symbol) reserved += entry.value.remaining;
    return (this.positions.get(symbol) ?? 0) - reserved;
  }

  filled(symbol: string): number {
    validateSymbol(symbol);
    return this.positions.get(symbol) ?? 0;
  }

  snapshot(): Readonly<Record<string, { readonly filled: number; readonly available: number }>> {
    return Object.fromEntries([...this.positions.keys()].sort().map((symbol) => [symbol, { filled: this.filled(symbol), available: this.available(symbol) }]));
  }

  reserveSell(intentId: string, symbol: string, quantity: number): boolean {
    requireId(intentId, "intentId");
    validateSymbol(symbol);
    validateWholeQuantity(quantity, false);
    if (this.reservations.has(intentId) || quantity > this.available(symbol)) return false;
    this.reservations.set(intentId, { symbol, value: { remaining: quantity, state: "reserved" } });
    return true;
  }

  markUnknown(intentId: string): void {
    const entry = this.requireSell(intentId);
    if (entry.value.state !== "released") entry.value.state = "unknown";
  }

  applySellFill(intentId: string, fillId: string, quantity: number): void {
    if (this.appliedFills.has(fillId)) return;
    validateWholeQuantity(quantity, false);
    const entry = this.requireSell(intentId);
    if (quantity > entry.value.remaining) throw new RangeError("sell fill exceeds reservation");
    const held = this.positions.get(entry.symbol) ?? 0;
    if (quantity > held) throw new RangeError("sell fill would create a short position");
    entry.value.remaining -= quantity;
    this.positions.set(entry.symbol, held - quantity);
    this.appliedFills.add(fillId);
  }

  releaseSell(intentId: string): void {
    const entry = this.requireSell(intentId);
    entry.value.remaining = 0;
    entry.value.state = "released";
  }

  private requireSell(intentId: string): { symbol: string; value: SellReservation } {
    const entry = this.reservations.get(intentId);
    if (!entry) throw new RangeError(`Unknown sell reservation: ${intentId}`);
    return entry;
  }
}

function asMoney(value: MoneyInput, field: string): Fixed {
  const parsed = fixed(value);
  assertNonNegative(parsed, field);
  return parsed;
}

function roundPositiveFee(value: Fixed): Fixed {
  return value.isZero() ? Fixed.ZERO : value.ceilToCent();
}

function requireId(value: string, field: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value)) throw new TypeError(`${field} is invalid`);
}

function validateCivilDate(value: string): void {
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(parsed)
    || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new TypeError(`Invalid civil date: ${value}`);
  }
}

function validateSymbol(value: string): void {
  if (!/^[A-Z][A-Z0-9.-]{0,14}$/.test(value)) throw new TypeError("Invalid symbol");
}

function validateWholeQuantity(value: number, allowZero: boolean): void {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new RangeError("quantity must be a non-negative whole safe integer");
  }
}

