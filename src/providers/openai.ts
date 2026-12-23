import type { TrustedModelInvocation } from "../fund/context";
import { assertProtectedPurpose } from "../fund/context";
import { fetchJson } from "./http";

const OPENAI_ORIGIN = "https://api.openai.com";

export interface OpenAIUsage {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly total_tokens?: number;
}

export interface OpenAIOutputContent {
  readonly type: string;
  readonly text?: string;
  readonly refusal?: string;
}

export interface OpenAIOutputItem {
  readonly [key: string]: unknown;
  readonly type: string;
  readonly id?: string;
  readonly role?: string;
  readonly status?: string;
  readonly content?: readonly OpenAIOutputContent[];
}

export interface OpenAIResponse {
  readonly id: string;
  readonly status: string;
  readonly output: readonly OpenAIOutputItem[];
  readonly output_text?: string;
  readonly usage?: OpenAIUsage;
}

export class OpenAIAdapter {
  constructor(private readonly apiKey: string, private readonly fetchImpl: typeof fetch = fetch) {
    if (!apiKey) throw new Error("OPENAI_API_KEY_MISSING");
  }

  async createResponse(options: {
    readonly model: "gpt-6.3-astra";
    readonly invocation: TrustedModelInvocation;
    readonly idempotencyKey: string;
    readonly maxOutputTokens: number;
    readonly schema: Readonly<Record<string, unknown>>;
    readonly purpose?: "owner_message";
  }): Promise<OpenAIResponse> {
    assertProtectedPurpose(options.invocation.instructions);
    if (!/^[-A-Za-z0-9_:]{8,128}$/.test(options.idempotencyKey)) throw new Error("INVALID_IDEMPOTENCY_KEY");
    if (!Number.isInteger(options.maxOutputTokens) || options.maxOutputTokens < 128 || options.maxOutputTokens > 20_000) throw new Error("INVALID_OUTPUT_BOUND");
    const body = JSON.stringify({
      model: options.model,
      instructions: options.invocation.instructions,
      input: JSON.stringify(options.invocation.input),
      max_output_tokens: options.maxOutputTokens,
      reasoning: { effort: "low" },
      tools: [],
      store: false,
      text: { format: { type: "json_schema", name: options.purpose ?? "tradebot_actions", strict: true, schema: options.schema } },
    });
    if (options.invocation.path === "founder" && new TextEncoder().encode(body).length > 38_000) {
      throw new Error("FOUNDER_INPUT_LIMIT");
    }
    const value = await fetchJson<unknown>({
      fetchImpl: this.fetchImpl,
      expectedOrigin: OPENAI_ORIGIN,
      path: "/v1/responses",
      init: {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
          "Idempotency-Key": options.idempotencyKey,
        },
        body,
      },
    });
    return parseOpenAIResponse(value);
  }

  async retrieveResponse(id: string): Promise<OpenAIResponse> {
    if (!/^resp_[A-Za-z0-9_-]+$/.test(id)) throw new Error("INVALID_RESPONSE_ID");
    const value = await fetchJson<unknown>({
      fetchImpl: this.fetchImpl,
      expectedOrigin: OPENAI_ORIGIN,
      path: `/v1/responses/${encodeURIComponent(id)}`,
      init: { method: "GET", headers: { authorization: `Bearer ${this.apiKey}` } },
    });
    return parseOpenAIResponse(value);
  }
}

const RESPONSE_ID = /^resp_[A-Za-z0-9_-]{1,120}$/;
const RESPONSE_STATUSES = new Set(["completed", "incomplete", "in_progress", "queued", "failed", "cancelled"]);

/** Strip and validate the untrusted wire response before coordinator code sees it. */
export function parseOpenAIResponse(value: unknown): OpenAIResponse {
  const top = object(value, "OPENAI_RESPONSE_INVALID");
  const id = boundedText(top.id, "OPENAI_RESPONSE_ID_INVALID", 128);
  if (!RESPONSE_ID.test(id)) throw new Error("OPENAI_RESPONSE_ID_INVALID");
  const status = boundedText(top.status, "OPENAI_RESPONSE_STATUS_INVALID", 32);
  if (!RESPONSE_STATUSES.has(status)) throw new Error("OPENAI_RESPONSE_STATUS_INVALID");
  if (!Array.isArray(top.output) || top.output.length > 64) throw new Error("OPENAI_RESPONSE_OUTPUT_INVALID");
  const output = top.output.map(parseOutputItem);
  const outputText = top.output_text === undefined ? undefined : boundedText(top.output_text, "OPENAI_OUTPUT_TEXT_INVALID", 160_000);
  const usage = top.usage === undefined || top.usage === null ? undefined : parseUsage(top.usage);
  return {
    id,
    status,
    output,
    ...(outputText === undefined ? {} : { output_text: outputText }),
    ...(usage === undefined ? {} : { usage }),
  };
}

function parseOutputItem(value: unknown): OpenAIOutputItem {
  const item = object(value, "OPENAI_OUTPUT_ITEM_INVALID");
  const type = boundedText(item.type, "OPENAI_OUTPUT_TYPE_INVALID", 64);
  const id = item.id === undefined ? undefined : boundedText(item.id, "OPENAI_OUTPUT_ITEM_ID_INVALID", 128);
  const role = item.role === undefined ? undefined : boundedText(item.role, "OPENAI_OUTPUT_ROLE_INVALID", 32);
  const status = item.status === undefined ? undefined : boundedText(item.status, "OPENAI_OUTPUT_STATUS_INVALID", 32);
  let content: readonly OpenAIOutputContent[] | undefined;
  if (item.content !== undefined) {
    if (!Array.isArray(item.content) || item.content.length > 64) throw new Error("OPENAI_OUTPUT_CONTENT_INVALID");
    content = item.content.map(parseOutputContent);
  }
  return {
    type,
    ...(id === undefined ? {} : { id }),
    ...(role === undefined ? {} : { role }),
    ...(status === undefined ? {} : { status }),
    ...(content === undefined ? {} : { content }),
  };
}

function parseOutputContent(value: unknown): OpenAIOutputContent {
  const part = object(value, "OPENAI_OUTPUT_CONTENT_INVALID");
  const type = boundedText(part.type, "OPENAI_OUTPUT_CONTENT_TYPE_INVALID", 64);
  const text = part.text === undefined ? undefined : boundedText(part.text, "OPENAI_OUTPUT_CONTENT_TEXT_INVALID", 160_000);
  const refusal = part.refusal === undefined ? undefined : boundedText(part.refusal, "OPENAI_OUTPUT_REFUSAL_INVALID", 16_000);
  if (text === undefined && refusal === undefined && type === "output_text") throw new Error("OPENAI_OUTPUT_CONTENT_TEXT_REQUIRED");
  return {
    type,
    ...(text === undefined ? {} : { text }),
    ...(refusal === undefined ? {} : { refusal }),
  };
}

function parseUsage(value: unknown): OpenAIUsage {
  const usage = object(value, "OPENAI_USAGE_INVALID");
  const input = optionalTokenCount(usage.input_tokens, "OPENAI_INPUT_TOKENS_INVALID");
  const output = optionalTokenCount(usage.output_tokens, "OPENAI_OUTPUT_TOKENS_INVALID");
  const total = optionalTokenCount(usage.total_tokens, "OPENAI_TOTAL_TOKENS_INVALID");
  if (input !== undefined && output !== undefined && total !== undefined && total < input + output) {
    throw new Error("OPENAI_TOTAL_TOKENS_INCONSISTENT");
  }
  return {
    ...(input === undefined ? {} : { input_tokens: input }),
    ...(output === undefined ? {} : { output_tokens: output }),
    ...(total === undefined ? {} : { total_tokens: total }),
  };
}

function optionalTokenCount(value: unknown, error: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 10_000_000) throw new Error(error);
  return value as number;
}

function object(value: unknown, error: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error);
  return value as Record<string, unknown>;
}

function boundedText(value: unknown, error: string, maximum: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || /\u0000/u.test(value)) throw new Error(error);
  return value;
}
