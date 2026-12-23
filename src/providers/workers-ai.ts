import type { TrustedModelInvocation } from "../fund/context";
import { assertProtectedPurpose } from "../fund/context";

export type WorkersAiModel = "@cf/openai/gpt-oss-20b" | "@cf/openai/gpt-oss-120b";

export interface WorkersAiBinding {
  run(model: WorkersAiModel, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

export async function runWorkersAi(options: {
  readonly binding: WorkersAiBinding;
  readonly model: WorkersAiModel;
  readonly invocation: TrustedModelInvocation;
  readonly maxTokens: number;
  readonly responseSchema?: Record<string, unknown>;
}): Promise<unknown> {
  assertProtectedPurpose(options.invocation.instructions);
  if (!Number.isInteger(options.maxTokens) || options.maxTokens < 64 || options.maxTokens > 2048) throw new Error("INVALID_WORKERS_AI_OUTPUT_BOUND");
  return options.binding.run(options.model, {
    messages: [
      { role: "system", content: options.invocation.instructions },
      { role: "user", content: JSON.stringify(options.invocation.input) },
    ],
    max_tokens: options.maxTokens,
    response_format: options.responseSchema
      ? { type: "json_schema", json_schema: options.responseSchema }
      : { type: "json_object" },
  });
}
