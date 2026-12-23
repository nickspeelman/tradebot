/**
 * A small fixed-precision decimal for policy and ledger calculations.
 *
 * Values are stored as signed integers with eight decimal places.  Parsing is
 * intentionally strict: exponential notation, separators and precision loss
 * are rejected.  Provider values therefore cannot silently become IEEE-754
 * approximations before a risk decision is made.
 */
export class Fixed {
  static readonly SCALE = 100_000_000n;
  static readonly ZERO = new Fixed(0n);
  static readonly ONE = new Fixed(Fixed.SCALE);

  readonly units: bigint;

  private constructor(units: bigint) {
    this.units = units;
  }

  static fromUnits(units: bigint): Fixed {
    return new Fixed(units);
  }

  static fromInteger(value: bigint | number): Fixed {
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new RangeError("Fixed.fromInteger requires a safe integer");
    }
    return new Fixed(BigInt(value) * Fixed.SCALE);
  }

  static parse(value: string | number | bigint): Fixed {
    if (typeof value === "bigint") return Fixed.fromInteger(value);
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new TypeError(`Invalid fixed decimal: ${String(value)}`);
      value = value.toString();
    }
    const match = /^([+-]?)(\d+)(?:\.(\d{1,8}))?$/.exec(value);
    if (!match) {
      throw new TypeError(`Invalid fixed decimal: ${value}`);
    }
    const sign = match[1] === "-" ? -1n : 1n;
    const whole = match[2];
    const fraction = (match[3] ?? "").padEnd(8, "0");
    if (whole === undefined) {
      throw new TypeError(`Invalid fixed decimal: ${value}`);
    }
    return new Fixed(sign * (BigInt(whole) * Fixed.SCALE + BigInt(fraction || "0")));
  }

  static min(...values: readonly Fixed[]): Fixed {
    if (values.length === 0) throw new RangeError("Fixed.min requires a value");
    return values.reduce((left, right) => (left.lte(right) ? left : right));
  }

  static max(...values: readonly Fixed[]): Fixed {
    if (values.length === 0) throw new RangeError("Fixed.max requires a value");
    return values.reduce((left, right) => (left.gte(right) ? left : right));
  }

  add(other: Fixed): Fixed {
    return new Fixed(this.units + other.units);
  }

  sub(other: Fixed): Fixed {
    return new Fixed(this.units - other.units);
  }

  /** Multiply with half-away-from-zero rounding at the eighth decimal. */
  mul(other: Fixed): Fixed {
    return new Fixed(divRoundHalfAway(this.units * other.units, Fixed.SCALE));
  }

  /** Divide with half-away-from-zero rounding at the eighth decimal. */
  div(other: Fixed): Fixed {
    if (other.units === 0n) throw new RangeError("Division by zero");
    return new Fixed(divRoundHalfAway(this.units * Fixed.SCALE, other.units));
  }

  mulInteger(multiplier: bigint | number): Fixed {
    if (typeof multiplier === "number" && !Number.isSafeInteger(multiplier)) {
      throw new RangeError("Fixed.mulInteger requires a safe integer");
    }
    return new Fixed(this.units * BigInt(multiplier));
  }

  divInteger(divisor: bigint | number): Fixed {
    const integer = BigInt(divisor);
    if (integer === 0n) throw new RangeError("Division by zero");
    return new Fixed(divRoundHalfAway(this.units, integer));
  }

  negate(): Fixed {
    return new Fixed(-this.units);
  }

  abs(): Fixed {
    return this.units < 0n ? this.negate() : this;
  }

  compare(other: Fixed): -1 | 0 | 1 {
    return this.units < other.units ? -1 : this.units > other.units ? 1 : 0;
  }

  eq(other: Fixed): boolean { return this.units === other.units; }
  lt(other: Fixed): boolean { return this.units < other.units; }
  lte(other: Fixed): boolean { return this.units <= other.units; }
  gt(other: Fixed): boolean { return this.units > other.units; }
  gte(other: Fixed): boolean { return this.units >= other.units; }
  isZero(): boolean { return this.units === 0n; }
  isNegative(): boolean { return this.units < 0n; }

  /** Round upward to the next cent. Intended for non-negative daily fees. */
  ceilToCent(): Fixed {
    if (this.isNegative()) throw new RangeError("Cannot ceil a negative fee");
    const cent = 1_000_000n;
    return new Fixed(((this.units + cent - 1n) / cent) * cent);
  }

  toFixed(decimalPlaces = 8): string {
    if (!Number.isInteger(decimalPlaces) || decimalPlaces < 0 || decimalPlaces > 8) {
      throw new RangeError("decimalPlaces must be an integer from 0 through 8");
    }
    const negative = this.units < 0n;
    const absolute = negative ? -this.units : this.units;
    const divisor = 10n ** BigInt(8 - decimalPlaces);
    const rounded = divRoundHalfAway(absolute, divisor);
    const displayScale = 10n ** BigInt(decimalPlaces);
    const whole = rounded / displayScale;
    const fraction = rounded % displayScale;
    const suffix = decimalPlaces === 0 ? "" : `.${fraction.toString().padStart(decimalPlaces, "0")}`;
    return `${negative ? "-" : ""}${whole.toString()}${suffix}`;
  }

  toString(): string {
    const rendered = this.toFixed(8);
    const [whole, fraction] = rendered.split(".");
    if (fraction === undefined) return rendered;
    const trimmed = fraction.replace(/0+$/, "");
    return trimmed.length === 0 ? (whole ?? "0") : `${whole ?? "0"}.${trimmed}`;
  }

  toJSON(): string {
    return this.toFixed(8);
  }
}

function divRoundHalfAway(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new RangeError("Division by zero");
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const quotient = n / d;
  const remainder = n % d;
  const rounded = remainder * 2n >= d ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

export function fixed(value: string | Fixed): Fixed {
  return typeof value === "string" ? Fixed.parse(value) : value;
}

/** Compatibility name used by the interpreter and report calculations. */
export { Fixed as Decimal };

export function assertNonNegative(value: Fixed, field: string): void {
  if (value.isNegative()) throw new RangeError(`${field} must be non-negative`);
}

