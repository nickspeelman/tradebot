import { describe, expect, it } from "vitest";
import { Decimal, Fixed } from "../../src/shared/decimal";

describe("fixed decimal", () => {
  it("keeps eight decimal places without floating point drift", () => {
    const value = Decimal.parse("100000.75000000")
      .sub(Decimal.parse("0.09000000"))
      .sub(Decimal.parse("0.03000000"))
      .sub(Decimal.parse("0.02000000"));
    expect(value.toFixed(8)).toBe("100000.61000000");
    expect(Decimal.parse("0.1").add(Decimal.parse("0.2")).toString()).toBe("0.3");
  });

  it("supports exact multiplication, comparison and upward cent rounding", () => {
    expect(Decimal.parse("20").mul(Decimal.parse("0.0025")).toFixed(8)).toBe("0.05000000");
    expect(Decimal.parse("0.000206").ceilToCent().toFixed(2)).toBe("0.01");
    expect(Decimal.parse("5").compare(Decimal.parse("5.00"))).toBe(0);
    expect(Fixed.min(Decimal.parse("2"), Decimal.parse("1"))).toString();
  });

  it("rejects hidden precision loss and non-finite values", () => {
    expect(() => Decimal.parse("1.000000001")).toThrow(/Invalid fixed decimal/);
    expect(() => Decimal.parse(Number.POSITIVE_INFINITY)).toThrow(/Invalid fixed decimal/);
    expect(() => Decimal.parse("1e-8")).toThrow(/Invalid fixed decimal/);
  });
});

