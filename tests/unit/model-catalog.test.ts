import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import {
  estimateInferenceNanodollars,
  estimateWorkersAiNeurons,
  nanodollarsToUsd,
  type BillingMode,
  type CatalogModel,
} from "../../src/shared/model-catalog";

describe("versioned provider cost schedule", () => {
  it("reproduces every published fixture rate without floating point", () => {
    for (const fixture of cases.inference) {
      const cost = estimateInferenceNanodollars(
        fixture.model as CatalogModel,
        fixture.inputTokens,
        fixture.billableOutputTokens,
        fixture.mode as BillingMode,
      );
      expect(nanodollarsToUsd(cost).slice(0, -1)).toBe(fixture.expectedUsd);
      if ("expectedNeuronsBeforeRounding" in fixture) {
        expect(estimateWorkersAiNeurons(
          fixture.model as "@cf/openai/gpt-oss-20b" | "@cf/openai/gpt-oss-120b",
          fixture.inputTokens,
          fixture.billableOutputTokens,
        )).toBe(fixture.expectedNeuronsBeforeRounding);
      }
    }
  });

  it("refuses invalid counts and unsupported batch discounts", () => {
    expect(() => estimateInferenceNanodollars("gpt-6.3-astra", -1, 0)).toThrow();
    expect(() => estimateInferenceNanodollars("@cf/openai/gpt-oss-20b", 1, 1, "batch")).toThrow("BATCH_MODE_NOT_SUPPORTED");
  });
});
