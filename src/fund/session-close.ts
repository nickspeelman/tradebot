import type { FundStatus } from "../worker/types";

export interface SessionCalendarDay {
  readonly date: string;
  readonly close: string;
}

export interface SessionClockBoundary {
  readonly timestamp: string;
  readonly next_close: string;
}

export interface SessionCloseReconciliationPlan {
  readonly jobId: string;
  readonly sessionDate: string;
  readonly dueAt: string;
}

export interface SettlementCalendarDay {
  readonly date: string;
  readonly settlement_date: string | null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_INSTANT = /(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Returns a boundary only for a regular session that closed on the same New
 * York civil date as the provider observation. This deliberately refuses to
 * relabel a current intraday account value as the preceding session's close.
 */
export function completedSessionAtObservation(
  calendar: readonly SessionCalendarDay[],
  timestamp: string,
): string | null {
  const observed = instant(timestamp, "SESSION_CLOCK_TIMESTAMP_INVALID");
  const clock = newYorkClock(new Date(observed));
  const session = calendar.find((day) => day.date === clock.date);
  if (!session || !DATE.test(session.date)) return null;
  const close = normalizeClockTime(session.close);
  if (!/^\d{2}:\d{2}:\d{2}$/.test(close)) throw new Error("SESSION_CLOSE_TIME_INVALID");
  return close <= clock.time ? session.date : null;
}

/** Creates one stable, inference-free reconciliation job for the next close. */
export function planSessionCloseReconciliation(
  clock: SessionClockBoundary,
  generation: number,
  delayMilliseconds = 120_000,
): SessionCloseReconciliationPlan {
  const observed = instant(clock.timestamp, "SESSION_CLOCK_TIMESTAMP_INVALID");
  const nextClose = instant(clock.next_close, "SESSION_NEXT_CLOSE_INVALID");
  if (!Number.isSafeInteger(generation) || generation < 0) throw new Error("SESSION_GENERATION_INVALID");
  if (!Number.isSafeInteger(delayMilliseconds) || delayMilliseconds < 0 || delayMilliseconds > 900_000) {
    throw new Error("SESSION_RECONCILIATION_DELAY_INVALID");
  }
  if (nextClose <= observed) throw new Error("SESSION_NEXT_CLOSE_NOT_FUTURE");
  const sessionDate = newYorkClock(new Date(nextClose)).date;
  return {
    jobId: `job:session-close:${generation}:${sessionDate}`,
    sessionDate,
    dueAt: new Date(nextClose + delayMilliseconds).toISOString(),
  };
}

/** A resume may release ordinary work only after a successful fresh check. */
export function resumeReconciliationAllowsRuntime(status: FundStatus, reconciliationOk: boolean): boolean {
  return status === "RUNNING" && reconciliationOk;
}

/**
 * Maps only explicitly requested execution dates from a dedicated settlement
 * calendar response. Missing, duplicate, same-day or backward dates are unsafe.
 */
export function settlementDatesForTrades(
  calendar: readonly SettlementCalendarDay[],
  tradeDates: readonly string[],
): ReadonlyMap<string, string> {
  const requested = new Set(tradeDates);
  for (const date of requested) if (!DATE.test(date)) throw new Error("TRADE_DATE_INVALID");
  const result = new Map<string, string>();
  for (const row of calendar) {
    if (!requested.has(row.date)) continue;
    if (result.has(row.date)) throw new Error("SETTLEMENT_TRADE_DATE_DUPLICATE");
    if (row.settlement_date === null || !DATE.test(row.settlement_date)) throw new Error("SETTLEMENT_DATE_UNVERIFIED");
    if (row.settlement_date <= row.date) throw new Error("SETTLEMENT_DATE_NOT_AFTER_TRADE");
    result.set(row.date, row.settlement_date);
  }
  for (const date of requested) if (!result.has(date)) throw new Error("SETTLEMENT_TRADE_DATE_MISSING");
  return result;
}

function instant(value: string, code: string): number {
  if (!OFFSET_INSTANT.test(value)) throw new Error(code);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(code);
  return parsed;
}

function newYorkClock(date: Date): { readonly date: string; readonly time: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return { date: `${values.year}-${values.month}-${values.day}`, time: `${values.hour}:${values.minute}:${values.second}` };
}

function normalizeClockTime(value: string): string {
  const parts = value.split(":");
  if (parts.length === 2) return `${parts[0]}:${parts[1]}:00`;
  return value;
}
