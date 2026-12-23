import { asInternal, formatInternal } from "./decimal";

export interface MarketMarkRevision {
  readonly id: string;
  readonly symbol: "SPY" | "IWM" | "QQQ" | "DIA";
  readonly sessionDate: string;
  readonly sessionClose: string;
  readonly rawClose: string;
  readonly splitFactor: string;
  readonly distributionUsd: string;
  readonly adjustment: "split";
  readonly availableAt: string;
  readonly complete: boolean;
  readonly supersedes: string | null;
  readonly sessionKind: "regular" | "half-day";
}

export interface MatchedMarketSeries {
  readonly available: boolean;
  readonly reason: string | null;
  readonly points: readonly { readonly sessionDate: string; readonly splitAdjustedClose: string; readonly sessionClose: string; readonly revisionId: string }[];
  readonly distributionsIncluded: false;
}

/** Revision-preserving, as-known-at market archive for private comparisons. */
export class MarketChronology {
  private readonly revisions = new Map<string, MarketMarkRevision>();

  add(revision: MarketMarkRevision): void {
    validateRevision(revision);
    if (this.revisions.has(revision.id)) return;
    if (revision.supersedes !== null) {
      const prior = this.revisions.get(revision.supersedes);
      if (!prior || prior.symbol !== revision.symbol || prior.sessionDate !== revision.sessionDate) throw new Error("INVALID_MARK_CORRECTION_LINK");
      if (Date.parse(revision.availableAt) <= Date.parse(prior.availableAt)) throw new Error("CORRECTION_NOT_LATER");
    }
    this.revisions.set(revision.id, structuredClone(revision));
  }

  series(symbol: MarketMarkRevision["symbol"], expectedSessionDates: readonly string[], asKnownAt: string): MatchedMarketSeries {
    const cutoff = instant(asKnownAt);
    const points: { sessionDate: string; splitAdjustedClose: string; sessionClose: string; revisionId: string }[] = [];
    for (const date of expectedSessionDates) {
      const candidates = [...this.revisions.values()].filter((item) => item.symbol === symbol && item.sessionDate === date && instant(item.availableAt) <= cutoff);
      candidates.sort((left, right) => instant(left.availableAt) - instant(right.availableAt));
      const mark = candidates.at(-1);
      if (!mark) return { available: false, reason: `MISSING_MARK:${date}`, points: [], distributionsIncluded: false };
      if (!mark.complete) return { available: false, reason: `INCOMPLETE_MARK:${date}`, points: [], distributionsIncluded: false };
      const adjusted = asInternal(mark.rawClose) * asInternal(mark.splitFactor) / 100_000_000n;
      points.push({ sessionDate: date, splitAdjustedClose: formatInternal(adjusted, 8), sessionClose: mark.sessionClose, revisionId: mark.id });
    }
    return { available: points.length >= 2, reason: points.length >= 2 ? null : "AT_LEAST_TWO_MATCHED_CLOSES_REQUIRED", points, distributionsIncluded: false };
  }

  history(symbol: MarketMarkRevision["symbol"], sessionDate: string): readonly MarketMarkRevision[] {
    return [...this.revisions.values()].filter((item) => item.symbol === symbol && item.sessionDate === sessionDate)
      .sort((left, right) => instant(left.availableAt) - instant(right.availableAt)).map((item) => structuredClone(item));
  }
}

export interface ReportEdition<T> {
  readonly periodId: string;
  readonly revision: number;
  readonly sourceIds: readonly string[];
  readonly correctedFields: readonly string[];
  readonly correctionReason: string | null;
  readonly data: T;
}

export class ReportRevisionArchive<T> {
  private readonly editions = new Map<string, ReportEdition<T>[]>();
  add(edition: ReportEdition<T>): void {
    const list = this.editions.get(edition.periodId) ?? [];
    if (edition.revision !== list.length + 1) throw new Error("REPORT_REVISION_GAP");
    list.push(structuredClone(edition));
    this.editions.set(edition.periodId, list);
  }
  latest(periodId: string): ReportEdition<T> | null { return structuredClone(this.editions.get(periodId)?.at(-1) ?? null); }
  history(periodId: string): readonly ReportEdition<T>[] { return structuredClone(this.editions.get(periodId) ?? []); }
  affectedBy(sourceId: string): readonly string[] {
    return [...this.editions.entries()].filter(([, list]) => list.at(-1)?.sourceIds.includes(sourceId)).map(([id]) => id).sort();
  }
}

function validateRevision(value: MarketMarkRevision): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value.id)) throw new Error("INVALID_MARK_ID");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value.sessionDate)) throw new Error("INVALID_SESSION_DATE");
  instant(value.sessionClose); instant(value.availableAt);
  if (Date.parse(value.availableAt) < Date.parse(value.sessionClose)) throw new Error("MARK_AVAILABLE_BEFORE_CLOSE");
  if (asInternal(value.rawClose) <= 0n || asInternal(value.splitFactor) <= 0n || asInternal(value.distributionUsd) < 0n) throw new Error("INVALID_MARK_VALUE");
}

function instant(value: string): number {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new TypeError("instant requires an offset");
  const parsed = Date.parse(value); if (!Number.isFinite(parsed)) throw new TypeError("invalid instant"); return parsed;
}
