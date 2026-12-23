export interface EvidenceVersion<T> {
  readonly evidenceId: string;
  readonly version: number;
  readonly observedAt: string;
  readonly availableAt: string;
  readonly effectiveAt: string;
  readonly value: T;
  readonly correctionOf: number | null;
}

/** Bitemporal evidence: later corrections cannot leak into an earlier replay. */
export class EvidenceLedger<T> {
  private readonly versions = new Map<string, EvidenceVersion<T>[]>();

  append(version: EvidenceVersion<T>): void {
    validateId(version.evidenceId);
    const observed = instant(version.observedAt);
    const available = instant(version.availableAt);
    instant(version.effectiveAt);
    if (available < observed) throw new Error("EVIDENCE_AVAILABLE_BEFORE_OBSERVED");
    const list = this.versions.get(version.evidenceId) ?? [];
    if (version.version !== list.length + 1) throw new Error("EVIDENCE_VERSION_GAP");
    if (version.correctionOf !== null && !list.some((item) => item.version === version.correctionOf)) throw new Error("CORRECTION_TARGET_MISSING");
    list.push(structuredClone(version));
    this.versions.set(version.evidenceId, list);
  }

  snapshot(decisionAt: string): readonly EvidenceVersion<T>[] {
    const cutoff = instant(decisionAt);
    const selected: EvidenceVersion<T>[] = [];
    for (const list of this.versions.values()) {
      const eligible = list.filter((item) => instant(item.availableAt) <= cutoff);
      const latest = eligible.at(-1);
      if (latest) selected.push(structuredClone(latest));
    }
    return selected.sort((left, right) => left.evidenceId.localeCompare(right.evidenceId));
  }

  replay<R>(decisionAt: string, decide: (evidence: readonly EvidenceVersion<T>[]) => R): R {
    return decide(this.snapshot(decisionAt));
  }
}

export interface ReplayCounters {
  providerReads: number;
  providerWrites: number;
  modelCalls: number;
}

export function offlineReplay<R>(run: (counters: ReplayCounters) => R): { readonly result: R; readonly counters: ReplayCounters } {
  const counters: ReplayCounters = { providerReads: 0, providerWrites: 0, modelCalls: 0 };
  const result = run(counters);
  if (counters.providerReads !== 0 || counters.providerWrites !== 0 || counters.modelCalls !== 0) throw new Error("REPLAY_EXTERNAL_EFFECT_REFUSED");
  return { result, counters };
}

function validateId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value)) throw new TypeError("invalid evidence id");
}

function instant(value: string): number {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new TypeError("evidence instant requires an offset");
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new TypeError("invalid evidence instant");
  return parsed;
}
