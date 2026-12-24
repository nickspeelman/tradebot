export interface OpsChatMessage { readonly role: "owner" | "assistant"; readonly text: string }
export interface OpsChatBody { readonly question?: string; readonly history?: readonly OpsChatMessage[] }
export interface OpsChatCitation { readonly sourceId: string; readonly claim: string }
export interface OpsChatControlSnapshot { readonly status: string; readonly generation: number }
export interface OpsChatEvidenceCandidate {
  readonly id: string;
  readonly summary: string;
  /** Higher values keep essential current state ahead of lower-value background records. */
  readonly priority?: number;
}
export interface OpsChatAnswer {
  readonly answer: string;
  readonly citations: readonly OpsChatCitation[];
  readonly limitations: readonly string[];
  readonly confidence: "low" | "medium" | "high";
}

const EVIDENCE_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const OPS_CHAT_ELIGIBLE_STATES = new Set(["RUNNING", "SETUP_HOLD"]);

export function opsChatStateAllowsInference(status: string): boolean {
  return OPS_CHAT_ELIGIBLE_STATES.has(status);
}

export function opsChatAuthorityStillCurrent(before: OpsChatControlSnapshot, after: OpsChatControlSnapshot): boolean {
  return before.generation === after.generation
    && before.status === after.status
    && opsChatStateAllowsInference(after.status);
}

/**
 * Deterministically ranks a bounded, already schema-projected evidence set.
 * The current question can move relevant records forward, while high-priority
 * lifecycle and accounting records remain available for grounding.
 */
export function buildOpsChatDossier(
  question: string,
  candidates: readonly OpsChatEvidenceCandidate[],
  limits: { readonly maxItems?: number; readonly maxCharacters?: number } = {},
): readonly { readonly id: string; readonly summary: string }[] {
  const maxItems = limits.maxItems ?? 120;
  const maxCharacters = limits.maxCharacters ?? 20_000;
  if (!Number.isSafeInteger(maxItems) || maxItems < 2 || maxItems > 500) throw new Error("OPS_CHAT_EVIDENCE_ITEM_LIMIT_INVALID");
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 512 || maxCharacters > 100_000) throw new Error("OPS_CHAT_EVIDENCE_CHARACTER_LIMIT_INVALID");
  const terms = [...new Set(question.toLowerCase().match(/[a-z0-9]{3,}/g)?.slice(0, 30) ?? [])];
  const seen = new Set<string>();
  const ranked = candidates.flatMap((candidate, index) => {
    if (!EVIDENCE_ID.test(candidate.id) || seen.has(candidate.id)) return [];
    seen.add(candidate.id);
    const summary = redactSensitiveText(candidate.summary).replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 1_200);
    if (!summary) return [];
    const haystack = `${candidate.id} ${summary}`.toLowerCase();
    const matches = terms.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0);
    return [{
      id: candidate.id,
      summary,
      score: (candidate.priority ?? 0) + matches * 10_000,
      category: candidate.id.includes(":") ? candidate.id.split(":", 1)[0]! : "event",
      index,
    }];
  }).sort((left, right) => right.score - left.score || left.index - right.index);

  // Preserve at least one highest-ranked record from every represented category,
  // then fill the remainder by relevance. This prevents a mature order/event
  // history from crowding out governance, reflection, cost, or tool evidence.
  const represented = new Set<string>();
  const categoryHeads = ranked.filter((item) => {
    if (represented.has(item.category)) return false;
    represented.add(item.category);
    return true;
  });
  const headIds = new Set(categoryHeads.map((item) => item.id));
  const ordered = [...categoryHeads, ...ranked.filter((item) => !headIds.has(item.id))];

  const selected: { id: string; summary: string }[] = [];
  let characters = 0;
  let omitted = 0;
  for (const item of ordered) {
    const size = item.id.length + item.summary.length;
    if (selected.length >= maxItems - 1 || characters + size > maxCharacters - 180) {
      omitted += 1;
      continue;
    }
    selected.push({ id: item.id, summary: item.summary });
    characters += size;
  }
  if (omitted > 0) {
    const summary = `${omitted} lower-ranked records were omitted by the deterministic dossier bounds. Treat absent detail as unknown and use deterministic endpoints for further inspection.`;
    selected.push({ id: "dossier:coverage", summary });
  }
  return selected;
}

/** Only reportable proposal fields are retained; authority and ballot data are not accepted. */
export function projectMotionProposal(value: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { return "Malformed proposal withheld."; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "Non-object proposal withheld.";
  const source = parsed as Record<string, unknown>;
  const allowed = ["title", "proposal", "reason", "candidateId", "displayName", "model", "purpose", "consentEventId"];
  const projected: Record<string, string | number | boolean | null> = {};
  for (const key of allowed) {
    const item = source[key];
    if (item === null || typeof item === "number" || typeof item === "boolean") projected[key] = item;
    else if (typeof item === "string") projected[key] = redactSensitiveText(item).slice(0, key === "proposal" ? 1_000 : 400);
  }
  return Object.keys(projected).length === 0 ? "No reportable proposal fields." : JSON.stringify(projected).slice(0, 1_200);
}

/** Tool output details may contain arbitrary test strings, so only aggregate evidence is exposed. */
export function projectToolEvidence(value: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { return "Malformed tool evidence withheld."; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "Non-object tool evidence withheld.";
  const item = parsed as Record<string, unknown>;
  const deterministic = typeof item.deterministic === "boolean" ? item.deterministic : null;
  const passed = typeof item.passed === "number" && Number.isSafeInteger(item.passed) && item.passed >= 0 ? item.passed : null;
  const failed = typeof item.failed === "number" && Number.isSafeInteger(item.failed) && item.failed >= 0 ? item.failed : null;
  const resultCount = Array.isArray(item.results) ? item.results.length : null;
  return `deterministic ${deterministic ?? "unknown"}; passed ${passed ?? "unknown"}; failed ${failed ?? "unknown"}; result count ${resultCount ?? "unknown"}.`;
}

export function parseOpsChatBody(value: unknown): { readonly question: string; readonly history: readonly OpsChatMessage[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("OPS_CHAT_BODY_INVALID");
  const item = value as Record<string, unknown>;
  if (Object.keys(item).some((key) => key !== "question" && key !== "history")) throw new Error("OPS_CHAT_BODY_UNKNOWN_FIELD");
  const question = boundedText(item.question, "OPS_CHAT_QUESTION_INVALID", 2_000);
  const rawHistory = item.history ?? [];
  if (!Array.isArray(rawHistory) || rawHistory.length > 6) throw new Error("OPS_CHAT_HISTORY_INVALID");
  const history = rawHistory.map((entry): OpsChatMessage => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("OPS_CHAT_MESSAGE_INVALID");
    const message = entry as Record<string, unknown>;
    if (Object.keys(message).sort().join(",") !== "role,text") throw new Error("OPS_CHAT_MESSAGE_FIELDS_INVALID");
    if (message.role !== "owner" && message.role !== "assistant") throw new Error("OPS_CHAT_MESSAGE_ROLE_INVALID");
    return { role: message.role, text: boundedText(message.text, "OPS_CHAT_MESSAGE_TEXT_INVALID", 2_000) };
  });
  return { question, history };
}

export function opsChatSchema(ids: readonly string[]) {
  return {
    type: "object", additionalProperties: false, required: ["answer", "citations", "limitations", "confidence"],
    properties: {
      answer: { type: "string", minLength: 1, maxLength: 6000 },
      citations: { type: "array", minItems: 1, maxItems: 16, items: {
        type: "object", additionalProperties: false, required: ["sourceId", "claim"],
        properties: { sourceId: { type: "string", enum: ids }, claim: { type: "string", minLength: 1, maxLength: 500 } },
      } },
      limitations: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 600 } },
      confidence: { type: "string", enum: ["low", "medium", "high"] },
    },
  };
}

// Only route narrow timing lookups. Questions about reasons or decisions need the analyst.
export function nextTurnSubject(question: string): string | null {
  const words = question.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").replace(/[?.!]+$/, "").trim();
  const match = /^(?:(?:when is|when's|what is|what's|what time is|show me) )?(?:the )?(.{1,128}?)'s next (?:scheduled )?turn(?: scheduled(?: for)?)?$/.exec(words)
    ?? /^(?:when (?:will|does|is)|what time (?:will|does)) (?:the )?(.{1,128}?) (?:scheduled to )?(?:act|run|wake up|take (?:its |their )?next turn)(?: next)?$/.exec(words)
    ?? /^(?:(?:when is|what time is) )?(?:the )?next (?:scheduled )?turn for (?:the )?(.{1,128})$/.exec(words);
  return match?.[1] ?? null;
}

export function structuredReply(raw: unknown): unknown {
  if ((JSON.stringify(raw)?.length ?? Infinity) > 64000) throw new Error("OPS_CHAT_SIZE_INVALID");
  function record(input: unknown): Record<string, unknown> {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("OPS_CHAT_FORMAT_INVALID");
    const row = input as Record<string, unknown>;
    if (row.error || row.success === false) throw new Error("OPS_CHAT_PROVIDER_ERROR");
    if (row.refusal || row.type === "refusal" || row.finish_reason === "content_filter") throw new Error("OPS_CHAT_DECLINED");
    if (row.finish_reason === "length" || row.finish_reason === "max_tokens") throw new Error("OPS_CHAT_OUTPUT_LIMIT");
    if (row.tool_calls != null && (!Array.isArray(row.tool_calls) || row.tool_calls.length)) throw new Error("OPS_CHAT_UNEXPECTED_TOOL");
    if (row.status === "incomplete" || row.incomplete_details || (row.finish_reason != null && row.finish_reason !== "stop")) {
      throw new Error("OPS_CHAT_INCOMPLETE");
    }
    return row;
  }
  const parse = (input: unknown) => typeof input === "string" ? JSON.parse(input) as unknown : input;
  let data = record(parse(raw));
  if ("result" in data) data = record(data.result);
  let content: unknown = data;
  if ("response" in data) content = data.response;
  else if (Array.isArray(data.choices) && data.choices.length === 1) {
    content = record(record(data.choices[0]).message).content;
  } else if (Array.isArray(data.output) && data.status === "completed") {
    const messages = data.output.map(record).filter(row => row.type !== "reasoning");
    const parts = messages[0]?.content;
    if (messages.length === 1 && messages[0]?.type === "message" && Array.isArray(parts) &&
        parts.length === 1 && record(parts[0]).type === "output_text") content = record(parts[0]).text;
  }
  return parse(content);
}

export function decodeOpsAnswer(raw: unknown, sources: ReadonlyMap<string, string>): OpsChatAnswer {
  const answer = parseOpsChatAnswer(structuredReply(raw), new Set(sources.keys()));
  return { ...answer, citations: answer.citations.map(c => ({ ...c, sourceId: sources.get(c.sourceId)! })) };
}

export const agentReplySchema = {
  type: "object", additionalProperties: false, required: ["reply"],
  properties: { reply: { type: "string" } },
};

export function parseAgentReply(raw: unknown): string {
  const value = structuredReply(raw);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).join(",") !== "reply") throw new Error("INVALID_REPLY");
  return redactSensitiveText(boundedText((value as Record<string, unknown>).reply, "INVALID_REPLY", 4000));
}

export function parseOpsChatAnswer(value: unknown, allowedSourceIds: ReadonlySet<string>): OpsChatAnswer {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("OPS_CHAT_ANSWER_INVALID");
  const item = value as Record<string, unknown>;
  if (Object.keys(item).sort().join(",") !== "answer,citations,confidence,limitations") throw new Error("OPS_CHAT_ANSWER_FIELDS_INVALID");
  const answer = boundedText(item.answer, "OPS_CHAT_ANSWER_TEXT_INVALID", 6_000);
  if (item.confidence !== "low" && item.confidence !== "medium" && item.confidence !== "high") throw new Error("OPS_CHAT_CONFIDENCE_INVALID");
  if (!Array.isArray(item.citations) || item.citations.length === 0 || item.citations.length > 16) throw new Error("OPS_CHAT_CITATIONS_INVALID");
  const citations = item.citations.map((entry): OpsChatCitation => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("OPS_CHAT_CITATION_INVALID");
    const citation = entry as Record<string, unknown>;
    if (Object.keys(citation).sort().join(",") !== "claim,sourceId") throw new Error("OPS_CHAT_CITATION_FIELDS_INVALID");
    const sourceId = boundedText(citation.sourceId, "OPS_CHAT_CITATION_SOURCE_INVALID", 128);
    if (!allowedSourceIds.has(sourceId)) throw new Error("OPS_CHAT_CITATION_NOT_IN_DOSSIER");
    return { sourceId, claim: boundedText(citation.claim, "OPS_CHAT_CITATION_CLAIM_INVALID", 500) };
  });
  if (!Array.isArray(item.limitations) || item.limitations.length > 8) throw new Error("OPS_CHAT_LIMITATIONS_INVALID");
  const limitations = item.limitations.map((entry) => boundedText(entry, "OPS_CHAT_LIMITATION_INVALID", 600));
  return { answer, citations, limitations, confidence: item.confidence };
}

function boundedText(value: unknown, code: string, maximum: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw new Error(code);
  return value.trim();
}

function redactSensitiveText(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .replace(/\b(?:sk|pk|api)[-_][A-Za-z0-9_-]{12,}\b/giu, "[redacted credential]")
    .replace(/\b(api[ _-]?key|access[ _-]?token|password|secret|credential)\s*[:=]\s*[^\s,;]+/giu, "$1=[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, "[redacted token]");
}
