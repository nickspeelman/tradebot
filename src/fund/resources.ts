export type ResourceMode = "normal" | "warning" | "conserve" | "sleep";
export type ResourcePurpose = "discretionary" | "routine" | "essential" | "owner_control";

export interface ResourceThresholds {
  readonly warningPct: number;
  readonly conservePct: number;
  readonly sleepPct: number;
}

export interface ResourceSnapshot {
  readonly ceiling: bigint;
  readonly actual: bigint;
  readonly reserved: bigint;
  readonly unknown: bigint;
  readonly remaining: bigint;
  readonly mode: ResourceMode;
}

interface Hold { amount: bigint; state: "reserved" | "unknown" }

export type ResourceReservation =
  | { readonly accepted: true; readonly remaining: bigint }
  | { readonly accepted: false; readonly code: "DUPLICATE" | "LIMIT" | "CONSERVATION" | "SLEEP"; readonly remaining: bigint };

/** A single serialized quota meter. Values are integral provider units. */
export class ResourceLedger {
  private actual: bigint;
  private readonly holds = new Map<string, Hold>();
  private readonly reconciled = new Set<string>();

  constructor(
    readonly ceiling: bigint,
    readonly thresholds: ResourceThresholds = { warningPct: 70, conservePct: 85, sleepPct: 95 },
    initialActual = 0n,
  ) {
    if (ceiling <= 0n) throw new RangeError("ceiling must be positive");
    if (initialActual < 0n || initialActual > ceiling) throw new RangeError("initialActual is outside the ceiling");
    validateThresholds(thresholds);
    this.actual = initialActual;
  }

  reserve(id: string, amount: bigint, purpose: ResourcePurpose = "routine"): ResourceReservation {
    validateId(id);
    if (amount <= 0n) throw new RangeError("reservation amount must be positive");
    const before = this.snapshot();
    if (this.holds.has(id)) return { accepted: false, code: "DUPLICATE", remaining: before.remaining };
    if (before.mode === "sleep" && purpose !== "owner_control") {
      return { accepted: false, code: "SLEEP", remaining: before.remaining };
    }
    if (before.mode === "conserve" && purpose === "discretionary") {
      return { accepted: false, code: "CONSERVATION", remaining: before.remaining };
    }
    const projected = this.actual + this.totalHolds() + amount;
    const allowedCeiling = purpose === "owner_control"
      ? this.ceiling
      : percentFloor(this.ceiling, this.thresholds.sleepPct);
    if ((purpose !== "owner_control" && projected >= allowedCeiling) || projected > this.ceiling) {
      return { accepted: false, code: "LIMIT", remaining: before.remaining };
    }
    this.holds.set(id, { amount, state: "reserved" });
    return { accepted: true, remaining: this.snapshot().remaining };
  }

  markUnknown(id: string): void {
    const hold = this.requireHold(id);
    hold.state = "unknown";
  }

  /** Posts usage exactly once by consuming the reservation identified by id. */
  reconcile(id: string, actual: bigint): void {
    if (this.reconciled.has(id)) return;
    if (actual < 0n) throw new RangeError("actual usage must be non-negative");
    const hold = this.requireHold(id);
    if (this.actual + actual > this.ceiling) throw new RangeError("actual usage exceeds the configured ceiling");
    this.actual += actual;
    this.holds.delete(id);
    this.reconciled.add(id);
    // The provider can report above a conservative reservation; the snapshot
    // records that fact and immediately applies the stricter resulting mode.
    void hold;
  }

  release(id: string): void {
    this.requireHold(id);
    this.holds.delete(id);
  }

  snapshot(): ResourceSnapshot {
    let reserved = 0n;
    let unknown = 0n;
    for (const hold of this.holds.values()) {
      if (hold.state === "unknown") unknown += hold.amount;
      else reserved += hold.amount;
    }
    const committed = this.actual + reserved + unknown;
    return {
      ceiling: this.ceiling,
      actual: this.actual,
      reserved,
      unknown,
      remaining: committed >= this.ceiling ? 0n : this.ceiling - committed,
      mode: modeFor(this.ceiling, committed, this.thresholds),
    };
  }

  private totalHolds(): bigint {
    let total = 0n;
    for (const hold of this.holds.values()) total += hold.amount;
    return total;
  }

  private requireHold(id: string): Hold {
    const hold = this.holds.get(id);
    if (!hold) throw new RangeError(`Unknown resource reservation: ${id}`);
    return hold;
  }
}

export interface ResearchAllowanceInput {
  readonly safeSpareNeurons: number;
  readonly qualifyingCloses: number;
  readonly status: "eligible" | "paused" | "unverified" | "conserve";
}

export interface ResearchAllowanceResult {
  readonly available: number;
  readonly reason: "ELIGIBLE" | "PAUSED" | "UNVERIFIED" | "CONSERVATION" | "NO_SPARE";
}

/** floor(S × 10 × K / (100 × 20)), never a fresh or per-member pool. */
export function calculateResearchAllowance(input: ResearchAllowanceInput): ResearchAllowanceResult {
  if (!Number.isSafeInteger(input.safeSpareNeurons) || input.safeSpareNeurons < 0) {
    throw new RangeError("safeSpareNeurons must be a non-negative integer");
  }
  if (!Number.isSafeInteger(input.qualifyingCloses) || input.qualifyingCloses < 0 || input.qualifyingCloses > 20) {
    throw new RangeError("qualifyingCloses must be an integer from 0 through 20");
  }
  if (input.status === "paused") return { available: 0, reason: "PAUSED" };
  if (input.status === "unverified") return { available: 0, reason: "UNVERIFIED" };
  if (input.status === "conserve") return { available: 0, reason: "CONSERVATION" };
  if (input.safeSpareNeurons === 0) return { available: 0, reason: "NO_SPARE" };
  return {
    available: Number(BigInt(input.safeSpareNeurons) * BigInt(input.qualifyingCloses) / 200n),
    reason: "ELIGIBLE",
  };
}

export class ResearchPool {
  private remaining: number;
  private readonly reservations = new Map<string, { memberId: string; amount: number }>();

  constructor(ceiling: number) {
    if (!Number.isSafeInteger(ceiling) || ceiling < 0) throw new RangeError("ceiling must be non-negative");
    this.remaining = ceiling;
  }

  reserve(requestId: string, memberId: string, amount: number): boolean {
    validateId(requestId);
    validateId(memberId);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new RangeError("amount must be positive");
    if (this.reservations.has(requestId) || amount > this.remaining) return false;
    this.reservations.set(requestId, { memberId, amount });
    this.remaining -= amount;
    return true;
  }

  getRemaining(): number { return this.remaining; }
}

export function modeFor(ceiling: bigint, committed: bigint, thresholds: ResourceThresholds): ResourceMode {
  if (committed * 100n >= ceiling * BigInt(thresholds.sleepPct)) return "sleep";
  if (committed * 100n >= ceiling * BigInt(thresholds.conservePct)) return "conserve";
  if (committed * 100n >= ceiling * BigInt(thresholds.warningPct)) return "warning";
  return "normal";
}

function percentFloor(value: bigint, percentage: number): bigint {
  return value * BigInt(percentage) / 100n;
}

function validateThresholds(value: ResourceThresholds): void {
  if (![value.warningPct, value.conservePct, value.sleepPct].every(Number.isInteger)
    || value.warningPct < 0 || value.warningPct >= value.conservePct
    || value.conservePct >= value.sleepPct || value.sleepPct > 100) {
    throw new RangeError("resource thresholds must be increasing integer percentages");
  }
}

function validateId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value)) throw new TypeError("invalid resource id");
}

