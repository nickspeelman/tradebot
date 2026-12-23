export type EffectState = "prepared" | "dispatched" | "unknown" | "reconciled" | "failed";

export interface EffectRecord<TRequest = unknown, TResult = unknown> {
  readonly id: string;
  readonly requestDigest: string;
  readonly request: TRequest;
  readonly reservedUnits: bigint;
  state: EffectState;
  dispatchCount: number;
  providerId: string | null;
  result: TResult | null;
  actualUnits: bigint | null;
  lastError: string | null;
}

export type LookupResult<TResult> =
  | { readonly status: "found"; readonly providerId: string; readonly result: TResult; readonly actualUnits: bigint }
  | { readonly status: "not_found" }
  | { readonly status: "terminal_failure"; readonly reason: string; readonly actualUnits: bigint };

export class EffectOutcomeUnknownError extends Error {
  constructor(readonly effectId: string) { super(`Effect outcome is unknown: ${effectId}`); }
}

/**
 * Durable outbox semantics for non-idempotent external effects. State becomes
 * dispatched before the network call. An ambiguous reply can only be looked up,
 * never re-posted—even when a lookup temporarily returns 404.
 */
export class EffectJournal<TRequest, TResult> {
  private readonly effects = new Map<string, EffectRecord<TRequest, TResult>>();

  static restore<TRequest, TResult>(records: readonly EffectRecord<TRequest, TResult>[]): EffectJournal<TRequest, TResult> {
    const journal = new EffectJournal<TRequest, TResult>();
    for (const record of records) {
      validateId(record.id);
      journal.effects.set(record.id, { ...structuredClone(record), reservedUnits: BigInt(record.reservedUnits), actualUnits: record.actualUnits === null ? null : BigInt(record.actualUnits) });
    }
    return journal;
  }

  prepare(id: string, requestDigest: string, request: TRequest, reservedUnits: bigint): EffectRecord<TRequest, TResult> {
    validateId(id);
    if (!/^sha256:[a-f0-9]{64}$/.test(requestDigest)) throw new Error("INVALID_REQUEST_DIGEST");
    if (reservedUnits < 0n) throw new RangeError("reserved units must be non-negative");
    const existing = this.effects.get(id);
    if (existing) {
      if (existing.requestDigest !== requestDigest) throw new Error("EFFECT_ID_DIGEST_MISMATCH");
      return structuredClone(existing);
    }
    const record: EffectRecord<TRequest, TResult> = {
      id, requestDigest, request: structuredClone(request), reservedUnits,
      state: "prepared", dispatchCount: 0, providerId: null, result: null,
      actualUnits: null, lastError: null,
    };
    this.effects.set(id, record);
    return structuredClone(record);
  }

  async dispatchOnce(id: string, send: (request: TRequest) => Promise<{ providerId: string; result: TResult; actualUnits: bigint }>): Promise<TResult> {
    const effect = this.require(id);
    if (effect.state === "reconciled" && effect.result !== null) return structuredClone(effect.result);
    if (effect.state !== "prepared") throw new EffectOutcomeUnknownError(id);
    effect.state = "dispatched";
    effect.dispatchCount += 1;
    try {
      const response = await send(structuredClone(effect.request));
      if (response.actualUnits < 0n) throw new Error("NEGATIVE_PROVIDER_USAGE");
      effect.providerId = response.providerId;
      effect.result = structuredClone(response.result);
      effect.actualUnits = response.actualUnits;
      effect.state = "reconciled";
      return structuredClone(response.result);
    } catch (error) {
      effect.state = "unknown";
      effect.lastError = error instanceof Error ? error.message : "UNKNOWN";
      throw new EffectOutcomeUnknownError(id);
    }
  }

  async reconcile(id: string, lookup: (record: Readonly<EffectRecord<TRequest, TResult>>) => Promise<LookupResult<TResult>>): Promise<EffectRecord<TRequest, TResult>> {
    const effect = this.require(id);
    if (effect.state === "reconciled" || effect.state === "failed") return structuredClone(effect);
    if (effect.state === "prepared") throw new Error("EFFECT_NOT_DISPATCHED");
    const result = await lookup(structuredClone(effect));
    if (result.status === "not_found") {
      effect.state = "unknown";
      effect.lastError = "LOOKUP_NOT_FOUND_RETRY_READ_ONLY";
      return structuredClone(effect);
    }
    effect.actualUnits = result.actualUnits;
    if (result.status === "terminal_failure") {
      effect.state = "failed";
      effect.lastError = result.reason;
      return structuredClone(effect);
    }
    effect.state = "reconciled";
    effect.providerId = result.providerId;
    effect.result = structuredClone(result.result);
    effect.lastError = null;
    return structuredClone(effect);
  }

  snapshot(): readonly EffectRecord<TRequest, TResult>[] {
    return [...this.effects.values()].map((effect) => structuredClone(effect));
  }

  get(id: string): EffectRecord<TRequest, TResult> { return structuredClone(this.require(id)); }

  private require(id: string): EffectRecord<TRequest, TResult> {
    const effect = this.effects.get(id);
    if (!effect) throw new Error(`Unknown effect: ${id}`);
    return effect;
  }
}

export class FillDeduplicator {
  private readonly ids = new Set<string>();
  apply<T>(fillId: string, effect: () => T): { readonly applied: boolean; readonly value: T | null } {
    validateId(fillId);
    if (this.ids.has(fillId)) return { applied: false, value: null };
    const value = effect();
    this.ids.add(fillId);
    return { applied: true, value };
  }
  snapshot(): readonly string[] { return [...this.ids].sort(); }
}

function validateId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value)) throw new TypeError("invalid effect id");
}
