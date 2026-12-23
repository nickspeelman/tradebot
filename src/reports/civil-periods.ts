import type { ReportPeriod } from "./types";

export interface CivilPeriodBounds {
  readonly period: ReportPeriod;
  readonly periodId: string;
  readonly start: string;
  readonly end: string;
  readonly clippedStart: string;
  readonly clippedEnd: string;
  readonly partial: boolean;
}

export function civilPeriodBounds(date: string, period: ReportPeriod, options: { inception?: string; observedThrough?: string } = {}): CivilPeriodBounds {
  const day = civil(date);
  let start: Date;
  let end: Date;
  let periodId: string;
  if (period === "day") {
    start = day; end = day; periodId = label(day);
  } else if (period === "week") {
    const isoDay = day.getUTCDay() === 0 ? 7 : day.getUTCDay();
    start = addDays(day, 1 - isoDay); end = addDays(start, 6);
    periodId = isoWeekId(day);
  } else if (period === "month") {
    start = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1, 12));
    end = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0, 12));
    periodId = label(day).slice(0, 7);
  } else if (period === "quarter") {
    const startMonth = Math.floor(day.getUTCMonth() / 3) * 3;
    start = new Date(Date.UTC(day.getUTCFullYear(), startMonth, 1, 12));
    end = new Date(Date.UTC(day.getUTCFullYear(), startMonth + 3, 0, 12));
    periodId = `${day.getUTCFullYear()}-Q${Math.floor(startMonth / 3) + 1}`;
  } else {
    start = new Date(Date.UTC(day.getUTCFullYear(), 0, 1, 12));
    end = new Date(Date.UTC(day.getUTCFullYear(), 11, 31, 12));
    periodId = String(day.getUTCFullYear());
  }
  const originalStart = label(start);
  const originalEnd = label(end);
  const inception = options.inception ? label(civil(options.inception)) : originalStart;
  const observed = options.observedThrough ? label(civil(options.observedThrough)) : originalEnd;
  const clippedStart = inception > originalStart ? inception : originalStart;
  const clippedEnd = observed < originalEnd ? observed : originalEnd;
  if (clippedStart > clippedEnd) throw new Error("PERIOD_HAS_NO_OBSERVED_COVERAGE");
  return { period, periodId, start: originalStart, end: originalEnd, clippedStart, clippedEnd, partial: clippedStart !== originalStart || clippedEnd !== originalEnd };
}

export function isoWeekId(date: Date): string {
  const target = new Date(date);
  const day = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - day);
  const isoYear = target.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4, 12));
  const firstDay = firstThursday.getUTCDay() || 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() + 4 - firstDay);
  const week = 1 + Math.round((target.getTime() - firstThursday.getTime()) / 604_800_000);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

function civil(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new TypeError("civil date must be YYYY-MM-DD");
  const date = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || label(date) !== value) throw new TypeError("invalid civil date");
  return date;
}

function addDays(value: Date, amount: number): Date {
  const result = new Date(value); result.setUTCDate(result.getUTCDate() + amount); return result;
}

function label(value: Date): string { return value.toISOString().slice(0, 10); }
