export interface PauseWindow {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly createdGeneration: number;
  canceledAtMs: number | null;
}

export interface PauseState {
  readonly paused: boolean;
  readonly activeWindowIds: readonly string[];
  readonly nextTransitionMs: number | null;
  readonly generation: number;
}

export type WakeResult =
  | { readonly status: "STALE"; readonly reconcile: false }
  | { readonly status: "STILL_PAUSED"; readonly reconcile: false }
  | { readonly status: "RESUMED"; readonly reconcile: true; readonly skipMissedWork: true }
  | { readonly status: "ALREADY_RECONCILED"; readonly reconcile: false };

/**
 * Durable pause projection. Windows remain independent so one expiry cannot
 * undo a newer or overlapping hold. Every mutation advances the generation.
 */
export class PauseController {
  private generation = 0;
  private readonly windows = new Map<string, PauseWindow>();
  private reconciledGeneration: number | null = null;

  pauseForElapsedHours(id: string, start: string, hours: 1 | 12 | 24 | 48 | number): PauseWindow {
    if (!Number.isInteger(hours) || hours <= 0 || hours > 24 * 366) throw new RangeError("pause hours are invalid");
    const startMs = instant(start, "start");
    return this.addWindow(id, startMs, startMs + hours * 60 * 60 * 1000);
  }

  pauseUntil(id: string, start: string, end: string): PauseWindow {
    const startMs = instant(start, "start");
    const endMs = instant(end, "end");
    if (endMs <= startMs) throw new RangeError("pause end must be after start");
    return this.addWindow(id, startMs, endMs);
  }

  pauseIndefinitely(id: string, start: string): PauseWindow {
    return this.addWindow(id, instant(start, "start"), null);
  }

  /** Cancels a future window or resumes this one window early. */
  resumeWindow(id: string, at: string): void {
    const window = this.requireWindow(id);
    const atMs = instant(at, "resume time");
    if (window.canceledAtMs !== null) return;
    window.canceledAtMs = atMs;
    this.generation += 1;
    this.reconciledGeneration = null;
  }

  extendWindow(id: string, newEnd: string): PauseWindow {
    const old = this.requireWindow(id);
    if (old.canceledAtMs !== null) throw new RangeError("cannot extend a canceled pause");
    const newEndMs = instant(newEnd, "newEnd");
    if (old.endMs === null || newEndMs <= old.endMs) throw new RangeError("extension must lengthen a timed pause");
    this.generation += 1;
    const replacement: PauseWindow = {
      id: old.id,
      startMs: old.startMs,
      endMs: newEndMs,
      createdGeneration: this.generation,
      canceledAtMs: null,
    };
    this.windows.set(id, replacement);
    this.reconciledGeneration = null;
    return replacement;
  }

  stateAt(at: string | number): PauseState {
    const atMs = typeof at === "number" ? at : instant(at, "state time");
    const active: string[] = [];
    let next: number | null = null;
    for (const window of this.windows.values()) {
      const effectiveEnd = window.canceledAtMs === null
        ? window.endMs
        : window.endMs === null ? window.canceledAtMs : Math.min(window.endMs, window.canceledAtMs);
      if (effectiveEnd !== null && effectiveEnd <= window.startMs) continue;
      if (window.startMs <= atMs && (effectiveEnd === null || atMs < effectiveEnd)) active.push(window.id);
      if (window.startMs > atMs) next = earlier(next, window.startMs);
      if (effectiveEnd !== null && effectiveEnd > atMs) next = earlier(next, effectiveEnd);
    }
    active.sort();
    return { paused: active.length > 0, activeWindowIds: active, nextTransitionMs: next, generation: this.generation };
  }

  /**
   * Called by the single coordinator alarm. A matching transition reconciles
   * once; callers must discard missed work rather than replaying it.
   */
  handleWake(expectedGeneration: number, at: string): WakeResult {
    if (expectedGeneration !== this.generation) return { status: "STALE", reconcile: false };
    if (this.stateAt(at).paused) return { status: "STILL_PAUSED", reconcile: false };
    if (this.reconciledGeneration === this.generation) return { status: "ALREADY_RECONCILED", reconcile: false };
    this.reconciledGeneration = this.generation;
    return { status: "RESUMED", reconcile: true, skipMissedWork: true };
  }

  currentGeneration(): number { return this.generation; }

  private addWindow(id: string, startMs: number, endMs: number | null): PauseWindow {
    validateId(id);
    if (this.windows.has(id)) throw new RangeError(`Duplicate pause window: ${id}`);
    this.generation += 1;
    const window: PauseWindow = {
      id,
      startMs,
      endMs,
      createdGeneration: this.generation,
      canceledAtMs: null,
    };
    this.windows.set(id, window);
    this.reconciledGeneration = null;
    return window;
  }

  private requireWindow(id: string): PauseWindow {
    const value = this.windows.get(id);
    if (!value) throw new RangeError(`Unknown pause window: ${id}`);
    return value;
  }
}

export function addElapsedHours(start: string, hours: number): Date {
  if (!Number.isFinite(hours)) throw new TypeError("hours must be finite");
  return new Date(instant(start, "start") + hours * 60 * 60 * 1000);
}

function instant(value: string, field: string): number {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new TypeError(`${field} must include a UTC offset`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new TypeError(`${field} must be an ISO instant with an offset`);
  return parsed;
}

function earlier(current: number | null, candidate: number): number {
  return current === null || candidate < current ? candidate : current;
}

function validateId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value)) throw new TypeError("invalid pause id");
}

