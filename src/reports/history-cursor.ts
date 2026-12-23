export interface ReportHistoryCursor {
  readonly observedThrough: string;
  readonly sourceSequenceCutoff: number;
  readonly editionId: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EDITION = /^sha256:[a-f0-9]{64}$/;

export function encodeReportHistoryCursor(cursor: ReportHistoryCursor): string {
  validate(cursor);
  return `${cursor.observedThrough}|${cursor.sourceSequenceCutoff}|${cursor.editionId}`;
}

export function parseReportHistoryCursor(value: string): ReportHistoryCursor {
  const parts = value.split("|");
  if (parts.length !== 3) throw new Error("INVALID_REPORT_HISTORY_CURSOR");
  const cursor = { observedThrough: parts[0]!, sourceSequenceCutoff: Number(parts[1]), editionId: parts[2]! };
  validate(cursor);
  return cursor;
}

function validate(cursor: ReportHistoryCursor): void {
  if (!DATE.test(cursor.observedThrough)
    || !Number.isSafeInteger(cursor.sourceSequenceCutoff) || cursor.sourceSequenceCutoff < 0
    || !EDITION.test(cursor.editionId)) {
    throw new Error("INVALID_REPORT_HISTORY_CURSOR");
  }
}
