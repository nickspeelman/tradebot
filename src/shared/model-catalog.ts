export const MODEL_COST_SCHEDULE = {
  version: "2026-12-22.1",
  currency: "USD",
  sources: {
    openai: "https://developers.openai.com/api/docs/models/gpt-6.3-astra",
    workersAi: "https://developers.cloudflare.com/workers-ai/platform/pricing/",
  },
  models: {
    "gpt-6.3-astra": {
      provider: "openai",
      inputUsdPerMillionTokens: "8.00",
      outputUsdPerMillionTokens: "40.00",
      batchMultiplier: "0.50",
    },
    "@cf/openai/gpt-oss-20b": {
      provider: "workers-ai",
      inputUsdPerMillionTokens: "0.20",
      outputUsdPerMillionTokens: "0.30",
      usdPerThousandNeurons: "0.011",
      inputNeuronsPerMillionTokens: 18_182,
      outputNeuronsPerMillionTokens: 27_273,
    },
    "@cf/openai/gpt-oss-120b": {
      provider: "workers-ai",
      inputUsdPerMillionTokens: "0.35",
      outputUsdPerMillionTokens: "0.75",
      usdPerThousandNeurons: "0.011",
      inputNeuronsPerMillionTokens: 31_818,
      outputNeuronsPerMillionTokens: 68_182,
    },
  },
} as const;

export type CatalogModel = keyof typeof MODEL_COST_SCHEDULE.models;
export type BillingMode = "standard" | "batch";

const NANODOLLARS_PER_TOKEN_AT_ONE_DOLLAR_PER_MILLION = 1_000n;

/**
 * Exact list-price estimate. The returned integral nanodollars are the billing
 * ledger unit; credits never increase the project's configured dollar ceiling.
 */
export function estimateInferenceNanodollars(
  model: CatalogModel,
  inputTokens: number,
  billableOutputTokens: number,
  mode: BillingMode = "standard",
): bigint {
  validateTokenCount(inputTokens);
  validateTokenCount(billableOutputTokens);
  const rates = MODEL_COST_SCHEDULE.models[model];
  if (mode === "batch" && rates.provider !== "openai") throw new Error("BATCH_MODE_NOT_SUPPORTED");
  const inputMicros = decimalUsdPerMillionToMicros(rates.inputUsdPerMillionTokens);
  const outputMicros = decimalUsdPerMillionToMicros(rates.outputUsdPerMillionTokens);
  let nanodollars = (BigInt(inputTokens) * inputMicros + BigInt(billableOutputTokens) * outputMicros)
    * NANODOLLARS_PER_TOKEN_AT_ONE_DOLLAR_PER_MILLION / 1_000_000n;
  if (mode === "batch") nanodollars /= 2n;
  return nanodollars;
}

export function estimateWorkersAiNeurons(
  model: "@cf/openai/gpt-oss-20b" | "@cf/openai/gpt-oss-120b",
  inputTokens: number,
  billableOutputTokens: number,
): string {
  const nanodollars = estimateInferenceNanodollars(model, inputTokens, billableOutputTokens);
  void nanodollars; // Economic dollars and daily quota are intentionally separate ledgers.
  const rates = MODEL_COST_SCHEDULE.models[model];
  const scaledTenThousandths = (
    BigInt(inputTokens) * BigInt(rates.inputNeuronsPerMillionTokens)
    + BigInt(billableOutputTokens) * BigInt(rates.outputNeuronsPerMillionTokens)
  ) / 100n;
  return `${scaledTenThousandths / 10_000n}.${String(scaledTenThousandths % 10_000n).padStart(4, "0")}`;
}

export function nanodollarsToUsd(value: bigint): string {
  if (value < 0n) throw new RangeError("nanodollars must be non-negative");
  return `${value / 1_000_000_000n}.${String(value % 1_000_000_000n).padStart(9, "0")}`;
}

function decimalUsdPerMillionToMicros(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) throw new Error("INVALID_CATALOG_RATE");
  return BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
}

function validateTokenCount(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("token count must be a non-negative safe integer");
}
