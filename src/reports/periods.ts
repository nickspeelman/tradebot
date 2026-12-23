import type { BriefingFixture, MarketLevel, ReportPeriod } from "./types.js";

export interface PeriodWindow {
  period: ReportPeriod;
  opening: MarketLevel;
  ending: MarketLevel;
  included: MarketLevel[];
  periodId: string;
}

function isoDate(asOf: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(asOf);
  if (!match?.[1]) throw new Error(`Invalid as-of date: ${asOf}`);
  return match[1];
}

function previousOrThrow(levels: readonly MarketLevel[], predicate: (level: MarketLevel) => boolean): MarketLevel {
  const candidates = levels.filter(predicate);
  const result = candidates[candidates.length - 1];
  if (!result) throw new Error("No compatible opening market boundary");
  return result;
}

function calendarDay(value: string): Date {
  return new Date(`${value}T12:00:00Z`);
}

function dateLabel(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function monthBoundaryBefore(date: string): string {
  const [yearText, monthText] = date.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const previous = new Date(Date.UTC(year, month - 1, 0, 12));
  return previous.toISOString().slice(0, 7);
}

function quarterBoundaryBefore(date: string): string {
  const [yearText, monthText] = date.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const quarterStartMonth = Math.floor((month - 1) / 3) * 3 + 1;
  const previous = new Date(Date.UTC(year, quarterStartMonth - 1, 0, 12));
  return previous.toISOString().slice(0, 7);
}

function findBoundary(levels: readonly MarketLevel[], boundary: string): MarketLevel {
  const match = levels.find((level) => level.boundary === boundary);
  if (!match) throw new Error(`Missing market boundary ${boundary}`);
  return match;
}

export function resolvePeriodWindow(input: BriefingFixture, period: ReportPeriod): PeriodWindow {
  const levels = input.marketComparison.levels;
  if (levels.length < 2) throw new Error("At least two market levels are required");
  const asOfDate = isoDate(input.period.asOf);
  const ending = findBoundary(levels, asOfDate);
  let opening: MarketLevel;
  let periodId: string;

  if (period === "day") {
    opening = previousOrThrow(levels, (level) => level.boundary < asOfDate && /^\d{4}-\d{2}-\d{2}$/.test(level.boundary));
    periodId = asOfDate;
  } else if (period === "week") {
    const asOfDay = calendarDay(asOfDate);
    const day = asOfDay.getUTCDay();
    const daysSinceMonday = day === 0 ? 6 : day - 1;
    const monday = new Date(asOfDay);
    monday.setUTCDate(monday.getUTCDate() - daysSinceMonday);
    const mondayLabel = dateLabel(monday);
    opening = previousOrThrow(levels, (level) => /^\d{4}-\d{2}-\d{2}$/.test(level.boundary) && level.boundary < mondayLabel);
    periodId = `${mondayLabel}/${asOfDate}`;
  } else if (period === "month") {
    const openingBoundary = monthBoundaryBefore(asOfDate);
    opening = findBoundary(levels, openingBoundary);
    periodId = asOfDate.slice(0, 7);
  } else if (period === "quarter") {
    const openingBoundary = quarterBoundaryBefore(asOfDate);
    opening = findBoundary(levels, openingBoundary);
    const month = Number(asOfDate.slice(5, 7));
    periodId = `${asOfDate.slice(0, 4)}-Q${Math.floor((month - 1) / 3) + 1}`;
  } else {
    opening = findBoundary(levels, "base");
    periodId = asOfDate.slice(0, 4);
  }

  const openingIndex = levels.indexOf(opening);
  const endingIndex = levels.indexOf(ending);
  if (openingIndex < 0 || endingIndex <= openingIndex) throw new Error("Invalid period chronology");
  return {
    period,
    opening,
    ending,
    included: levels.slice(openingIndex, endingIndex + 1),
    periodId
  };
}
