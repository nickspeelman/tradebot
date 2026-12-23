const INTERNAL_SCALE = 8;
const INTERNAL_FACTOR = 100_000_000n;

export interface DecimalValue {
  readonly value: bigint;
  readonly scale: number;
}

export function parseDecimal(input: string, scale = INTERNAL_SCALE): DecimalValue {
  if (!/^-?\d+(?:\.\d+)?$/.test(input)) {
    throw new Error(`Invalid decimal: ${input}`);
  }
  const negative = input.startsWith("-");
  const unsigned = negative ? input.slice(1) : input;
  const [whole = "0", fraction = ""] = unsigned.split(".");
  if (fraction.length > scale) {
    throw new Error(`Decimal ${input} exceeds scale ${scale}`);
  }
  const padded = fraction.padEnd(scale, "0");
  const value = BigInt(whole) * 10n ** BigInt(scale) + BigInt(padded || "0");
  return { value: negative ? -value : value, scale };
}

export function asInternal(input: string): bigint {
  return parseDecimal(input, INTERNAL_SCALE).value;
}

export function divideRounded(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error("Division by zero");
  const negative = (numerator < 0n) !== (denominator < 0n);
  const a = numerator < 0n ? -numerator : numerator;
  const b = denominator < 0n ? -denominator : denominator;
  const quotient = a / b;
  const remainder = a % b;
  const rounded = remainder * 2n >= b ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

export function formatScaled(value: bigint, scale: number, places = scale): string {
  if (places < 0 || places > scale) throw new Error("Invalid decimal places");
  const factor = 10n ** BigInt(scale - places);
  const rounded = divideRounded(value, factor);
  const negative = rounded < 0n;
  const absolute = negative ? -rounded : rounded;
  const displayFactor = 10n ** BigInt(places);
  const whole = absolute / displayFactor;
  const fraction = absolute % displayFactor;
  const suffix = places === 0 ? "" : `.${fraction.toString().padStart(places, "0")}`;
  return `${negative ? "-" : ""}${whole.toString()}${suffix}`;
}

export function formatInternal(value: bigint, places: number): string {
  return formatScaled(value, INTERNAL_SCALE, places);
}

export function ratioPercent(end: bigint, start: bigint, places = 4): string {
  if (start <= 0n) throw new Error("A positive opening value is required");
  const scaled = divideRounded((end - start) * 100n * 10n ** BigInt(places), start);
  return formatScaled(scaled, places, places);
}

export function ratioValue(base: bigint, end: bigint, start: bigint): bigint {
  if (start <= 0n) throw new Error("A positive opening value is required");
  return divideRounded(base * end, start);
}

export function subtract(a: string, b: string, places = 2): string {
  return formatInternal(asInternal(a) - asInternal(b), places);
}

export function addMany(values: readonly string[], places = 2): string {
  return formatInternal(values.reduce((total, value) => total + asInternal(value), 0n), places);
}

export function internalFactor(): bigint {
  return INTERNAL_FACTOR;
}
