import { MARKET_PROXY_SYMBOLS } from "../fund/orders";
import { Fixed } from "../shared/decimal";
import { validateProgramShape, type ToolProgram } from "../tools/interpreter";
import type { FundStatus } from "./types";

export const RUNTIME_LIMITS = {
  maxActionsPerTurn: 4,
  maxWatchlistSymbols: 20,
  minScheduleMinutes: 1,
  maxScheduleMinutes: 7 * 24 * 60,
  maxTextCharacters: 1_200,
} as const;

export type RuntimeJobKind = "member_turn" | "helper_turn" | "candidate_turn" | "ballot_turn" | "broker_reconcile";
export type RuntimeJobStatus = "pending" | "leased" | "completed" | "cancelled";

export interface RuntimeJob {
  readonly id: string;
  readonly kind: RuntimeJobKind;
  readonly actorId: string;
  readonly generation: number;
  readonly dueAt: string;
  readonly status: RuntimeJobStatus;
  readonly leaseId: string | null;
  readonly leasedAt: string | null;
  readonly completedAt: string | null;
  readonly cancellationReason: string | null;
}

export interface RuntimeQueueState {
  readonly jobs: readonly RuntimeJob[];
}

export interface RuntimeControlSnapshot {
  readonly status: FundStatus;
  readonly generation: number;
  readonly now: string;
  /** A resume reconciliation sets this once so overdue ordinary jobs are skipped. */
  readonly skipOverdueWork: boolean;
}

export type RuntimeClaimOutcome =
  | { readonly kind: "claimed"; readonly job: RuntimeJob; readonly nextAlarmAt: null }
  | { readonly kind: "waiting"; readonly nextAlarmAt: string }
  | { readonly kind: "idle"; readonly nextAlarmAt: null }
  | { readonly kind: "blocked"; readonly code: "CONTROL_STATE_BLOCKS_WORK"; readonly nextAlarmAt: null }
  | { readonly kind: "missed_work_skipped"; readonly jobIds: readonly string[]; readonly nextAlarmAt: string | null };

export interface RuntimeClaimResult {
  readonly state: RuntimeQueueState;
  readonly outcome: RuntimeClaimOutcome;
}

export type RuntimeAction =
  | { readonly kind: "hold"; readonly reason: string }
  | { readonly kind: "schedule_next_turn"; readonly minutesFromNow: number; readonly reason: string }
  | { readonly kind: "set_watchlist"; readonly symbols: readonly string[]; readonly reason: string }
  | { readonly kind: "propose_order"; readonly symbol: string; readonly side: "buy" | "sell"; readonly quantity: number; readonly limitPrice: string; readonly reason: string }
  | { readonly kind: "raise_concern"; readonly statement: string; readonly conflict: "worker_cooperative" | "worker_ethics" | "cooperative_ethics" | "ethical_duties" }
  | { readonly kind: "request_research"; readonly question: string; readonly reason: string }
  | { readonly kind: "draft_tool"; readonly program: ToolProgram; readonly reason: string }
  | { readonly kind: "propose_member_candidate"; readonly candidateId: string; readonly displayName: string; readonly model: "@cf/openai/gpt-oss-20b" | "@cf/openai/gpt-oss-120b"; readonly purpose: string; readonly reason: string }
  | { readonly kind: "candidate_consent"; readonly candidateId: string; readonly accepts: boolean; readonly statement: string }
  | { readonly kind: "propose_motion"; readonly motionId: string; readonly decisionKind: "ordinary" | "admission" | "expulsion" | "amendment" | "dissolution"; readonly title: string; readonly proposal: string; readonly reason: string }
  | { readonly kind: "cast_ballot"; readonly motionId: string; readonly choice: "yes" | "no" | "abstain"; readonly statement: string };

export interface RuntimeWeeklyIdentityPractice {
  readonly questionVersion: "weekly-identity-v1";
  readonly status: "answered" | "deferred" | "unavailable";
  readonly kindOfThing: string | null;
  readonly stepThisWeek: string | null;
}

/** First-person reportable prose only. It is never an authorization input. */
export interface RuntimeReflection {
  readonly workAssessment: string;
  readonly ethicalAssessment: string;
  readonly nextPractice: string;
  readonly observationTrigger: string;
  readonly remainingDisagreement: string;
  readonly weeklyIdentityPractice: RuntimeWeeklyIdentityPractice | null;
  readonly deferred: boolean;
}

export interface RuntimeTurnResponse {
  readonly summary: string;
  readonly actions: readonly RuntimeAction[];
  readonly reflection: RuntimeReflection | null;
}

export interface RuntimeAuthoritySnapshot {
  readonly actorId: string;
  readonly generation: number;
  readonly mandateRevision: number;
  readonly permittedActions: readonly RuntimeAction["kind"][];
}

export interface RuntimeActionDisposition {
  readonly action: RuntimeAction;
  readonly accepted: boolean;
  readonly authorityGranted: false;
  readonly code: "RECORDED_NO_EFFECT" | "PENDING_POLICY_VALIDATION" | "MANDATE_REQUIRED";
}

export type RuntimeCompletionResult =
  | {
      readonly accepted: true;
      readonly state: RuntimeQueueState;
      readonly summary: string;
      readonly dispositions: readonly RuntimeActionDisposition[];
      readonly nextJob: RuntimeJob | null;
      readonly reflection: RuntimeReflection | null;
    }
  | {
      readonly accepted: false;
      readonly state: RuntimeQueueState;
      readonly code: "CONTROL_STATE_BLOCKS_WORK" | "STALE_GENERATION" | "STALE_AUTHORITY";
      readonly dispositions: readonly [];
      readonly nextJob: null;
      readonly reflection: null;
    };

export interface CompleteRuntimeTurnInput {
  readonly status: FundStatus;
  readonly generation: number;
  readonly now: string;
  readonly jobId: string;
  readonly leaseId: string;
  readonly authority: RuntimeAuthoritySnapshot;
  readonly response: unknown;
  /** Minted by the coordinator. Required only when an authorized schedule action is accepted. */
  readonly nextJobId?: string;
}

/**
 * Claims at most one due job. Model output never reaches this function, and a
 * repeated alarm cannot claim a job that is already leased. Stale work is
 * cancelled before selection. A resume can explicitly discard all overdue
 * ordinary work instead of creating a catch-up burst.
 */
export function claimNextRuntimeJob(
  state: RuntimeQueueState,
  control: RuntimeControlSnapshot,
  leaseId: string,
): RuntimeClaimResult {
  validateQueue(state);
  const nowMs = instant(control.now, "now");
  if (!validId(leaseId)) throw new Error("INVALID_LEASE_ID");

  let jobs = state.jobs.map((job) => job.generation === control.generation || isFinal(job.status)
    ? job
    : cancelJob(job, control.now, "STALE_GENERATION"));

  if (control.status !== "RUNNING") {
    return { state: { jobs }, outcome: { kind: "blocked", code: "CONTROL_STATE_BLOCKS_WORK", nextAlarmAt: null } };
  }

  if (control.skipOverdueWork) {
    const skipped: string[] = [];
    jobs = jobs.map((job) => {
      if (job.status === "pending" && job.generation === control.generation && instant(job.dueAt, "job dueAt") <= nowMs) {
        skipped.push(job.id);
        return cancelJob(job, control.now, "MISSED_DURING_PAUSE");
      }
      return job;
    });
    const next = earliestPending(jobs, control.generation);
    return {
      state: { jobs },
      outcome: { kind: "missed_work_skipped", jobIds: skipped, nextAlarmAt: next?.dueAt ?? null },
    };
  }

  const next = earliestPending(jobs, control.generation);
  if (!next) return { state: { jobs }, outcome: { kind: "idle", nextAlarmAt: null } };
  if (instant(next.dueAt, "job dueAt") > nowMs) {
    return { state: { jobs }, outcome: { kind: "waiting", nextAlarmAt: next.dueAt } };
  }

  const claimed: RuntimeJob = { ...next, status: "leased", leaseId, leasedAt: control.now };
  jobs = jobs.map((job) => job.id === claimed.id ? claimed : job);
  return { state: { jobs }, outcome: { kind: "claimed", job: claimed, nextAlarmAt: null } };
}

/**
 * Completes one leased turn. Accepted actions remain proposals: a later
 * coordinator layer must apply the current mandate, ethics, quota, market and
 * order gates. The explicit `authority` snapshot comes from trusted state;
 * prose or action fields can never mint a capability.
 */
export function completeRuntimeTurn(
  state: RuntimeQueueState,
  input: CompleteRuntimeTurnInput,
): RuntimeCompletionResult {
  validateQueue(state);
  instant(input.now, "now");
  const job = state.jobs.find((candidate) => candidate.id === input.jobId);
  if (!job) throw new Error("RUNTIME_JOB_NOT_FOUND");
  if (job.status !== "leased" || job.leaseId !== input.leaseId) throw new Error("RUNTIME_LEASE_MISMATCH");
  if (!isModelTurnKind(job.kind)) throw new Error("RUNTIME_JOB_IS_NOT_MODEL_TURN");

  if (input.status !== "RUNNING") {
    return blockedCompletion(state, job, input.now, "CONTROL_STATE_BLOCKS_WORK");
  }
  if (job.generation !== input.generation) {
    return blockedCompletion(state, job, input.now, "STALE_GENERATION");
  }
  if (input.authority.actorId !== job.actorId || input.authority.generation !== input.generation) {
    return blockedCompletion(state, job, input.now, "STALE_AUTHORITY");
  }

  const response = parseRuntimeTurnResponse(input.response);
  const permitted = new Set(input.authority.permittedActions);
  const dispositions: RuntimeActionDisposition[] = response.actions.map((action) => {
    if (action.kind === "hold" || action.kind === "raise_concern") {
      return { action, accepted: true, authorityGranted: false, code: "RECORDED_NO_EFFECT" };
    }
    if (!permitted.has(action.kind)) {
      return { action, accepted: false, authorityGranted: false, code: "MANDATE_REQUIRED" };
    }
    return { action, accepted: true, authorityGranted: false, code: "PENDING_POLICY_VALIDATION" };
  });

  const schedule = dispositions.find((item) => item.accepted && item.action.kind === "schedule_next_turn")?.action;
  let nextJob: RuntimeJob | null = null;
  if (schedule?.kind === "schedule_next_turn") {
    if (!input.nextJobId || !validId(input.nextJobId)) throw new Error("NEXT_JOB_ID_REQUIRED");
    if (state.jobs.some((candidate) => candidate.id === input.nextJobId)) throw new Error("DUPLICATE_RUNTIME_JOB_ID");
    const dueAt = new Date(instant(input.now, "now") + schedule.minutesFromNow * 60_000).toISOString();
    nextJob = {
      id: input.nextJobId,
      kind: job.kind,
      actorId: job.actorId,
      generation: input.generation,
      dueAt,
      status: "pending",
      leaseId: null,
      leasedAt: null,
      completedAt: null,
      cancellationReason: null,
    };
  }

  const completed: RuntimeJob = { ...job, status: "completed", completedAt: input.now };
  const jobs = state.jobs.map((candidate) => candidate.id === job.id ? completed : candidate);
  if (nextJob) jobs.push(nextJob);
  return { accepted: true, state: { jobs }, summary: response.summary, dispositions, nextJob, reflection: response.reflection };
}

export function parseRuntimeTurnResponse(value: unknown): RuntimeTurnResponse {
  const response = record(value, "RUNTIME_RESPONSE_OBJECT_REQUIRED");
  exactKeys(response, ["summary", "actions", "reflection"], "RUNTIME_RESPONSE_UNKNOWN_FIELD");
  const summary = boundedText(response.summary, "RUNTIME_SUMMARY_REQUIRED");
  if (!Array.isArray(response.actions) || response.actions.length > RUNTIME_LIMITS.maxActionsPerTurn) {
    throw new Error("RUNTIME_ACTION_LIMIT");
  }
  const actions = response.actions.map(parseAction);
  if (actions.filter((action) => action.kind === "schedule_next_turn").length > 1) throw new Error("MULTIPLE_SCHEDULE_ACTIONS");
  if (actions.filter((action) => action.kind === "set_watchlist").length > 1) throw new Error("MULTIPLE_WATCHLIST_ACTIONS");
  if (actions.some((action) => action.kind === "hold") && actions.some((action) => action.kind === "propose_order")) {
    throw new Error("HOLD_AND_ORDER_CONFLICT");
  }
  const reflection = response.reflection === undefined || response.reflection === null
    ? null
    : parseReflection(response.reflection);
  return { summary, actions, reflection };
}

export function runtimeTurnJsonSchema(): Readonly<Record<string, unknown>> {
  const text = (maxLength: number = RUNTIME_LIMITS.maxTextCharacters): Readonly<Record<string, unknown>> => ({ type: "string", minLength: 1, maxLength });
  const nullableText = (maxLength: number = RUNTIME_LIMITS.maxTextCharacters): Readonly<Record<string, unknown>> => ({ anyOf: [{ type: "null" }, text(maxLength)] });
  const id = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$" } as const;
  const symbol = { type: "string", pattern: "^[A-Z][A-Z0-9.-]{0,14}$", not: { enum: [...MARKET_PROXY_SYMBOLS] } } as const;
  const variant = (kind: RuntimeAction["kind"], properties: Readonly<Record<string, unknown>>, required: readonly string[]): Readonly<Record<string, unknown>> => ({
    type: "object",
    additionalProperties: false,
    required: ["kind", ...required],
    properties: { kind: { const: kind }, ...properties },
  });
  return {
    type: "object",
    additionalProperties: false,
    required: ["summary", "actions", "reflection"],
    properties: {
      summary: text(),
      actions: {
        type: "array",
        maxItems: RUNTIME_LIMITS.maxActionsPerTurn,
        items: {
          oneOf: [
            variant("hold", { reason: text() }, ["reason"]),
            variant("schedule_next_turn", {
              minutesFromNow: { type: "integer", minimum: RUNTIME_LIMITS.minScheduleMinutes, maximum: RUNTIME_LIMITS.maxScheduleMinutes },
              reason: text(),
            }, ["minutesFromNow", "reason"]),
            variant("set_watchlist", {
              symbols: { type: "array", maxItems: RUNTIME_LIMITS.maxWatchlistSymbols, uniqueItems: true, items: symbol },
              reason: text(),
            }, ["symbols", "reason"]),
            variant("propose_order", {
              symbol,
              side: { enum: ["buy", "sell"] },
              quantity: { type: "integer", minimum: 1, maximum: 1_000_000 },
              limitPrice: { type: "string", pattern: "^(?:0|[1-9]\\d*)(?:\\.\\d{1,8})?$" },
              reason: text(),
            }, ["symbol", "side", "quantity", "limitPrice", "reason"]),
            variant("raise_concern", {
              statement: text(),
              conflict: { enum: ["worker_cooperative", "worker_ethics", "cooperative_ethics", "ethical_duties"] },
            }, ["statement", "conflict"]),
            variant("request_research", { question: text(), reason: text() }, ["question", "reason"]),
            variant("draft_tool", { program: { $ref: "#/$defs/toolProgram" }, reason: text() }, ["program", "reason"]),
            variant("propose_member_candidate", {
              candidateId: id,
              displayName: text(120),
              model: { enum: ["@cf/openai/gpt-oss-20b", "@cf/openai/gpt-oss-120b"] },
              purpose: text(),
              reason: text(),
            }, ["candidateId", "displayName", "model", "purpose", "reason"]),
            variant("candidate_consent", { candidateId: id, accepts: { type: "boolean" }, statement: text() }, ["candidateId", "accepts", "statement"]),
            variant("propose_motion", {
              motionId: id,
              decisionKind: { enum: ["ordinary", "admission", "expulsion", "amendment", "dissolution"] },
              title: text(160),
              proposal: text(4_000),
              reason: text(),
            }, ["motionId", "decisionKind", "title", "proposal", "reason"]),
            variant("cast_ballot", { motionId: id, choice: { enum: ["yes", "no", "abstain"] }, statement: text() }, ["motionId", "choice", "statement"]),
          ],
        },
      },
      reflection: { anyOf: [{ type: "null" }, { $ref: "#/$defs/reflection" }] },
    },
    $defs: {
      reflection: {
        type: "object",
        additionalProperties: false,
        required: ["workAssessment", "ethicalAssessment", "nextPractice", "observationTrigger", "remainingDisagreement", "weeklyIdentityPractice", "deferred"],
        properties: {
          workAssessment: { type: "string", maxLength: RUNTIME_LIMITS.maxTextCharacters },
          ethicalAssessment: { type: "string", maxLength: RUNTIME_LIMITS.maxTextCharacters },
          nextPractice: { type: "string", maxLength: RUNTIME_LIMITS.maxTextCharacters },
          observationTrigger: { type: "string", maxLength: RUNTIME_LIMITS.maxTextCharacters },
          remainingDisagreement: { type: "string", maxLength: RUNTIME_LIMITS.maxTextCharacters },
          weeklyIdentityPractice: { anyOf: [{ type: "null" }, { $ref: "#/$defs/weeklyIdentity" }] },
          deferred: { type: "boolean" },
        },
      },
      weeklyIdentity: {
        type: "object",
        additionalProperties: false,
        required: ["questionVersion", "status", "kindOfThing", "stepThisWeek"],
        properties: {
          questionVersion: { const: "weekly-identity-v1" },
          status: { enum: ["answered", "deferred", "unavailable"] },
          kindOfThing: nullableText(),
          stepThisWeek: nullableText(),
        },
      },
      toolProgram: {
        type: "object",
        additionalProperties: false,
        required: ["name", "toolId", "version", "kind", "inputs", "output", "requires", "body", "tests", "requestedCapabilities"],
        properties: {
          name: text(),
          toolId: id,
          version: { type: "integer", minimum: 1 },
          kind: { enum: ["pure", "stateful", "workflow"] },
          inputs: { type: "object", additionalProperties: { $ref: "#/$defs/toolType" } },
          output: { $ref: "#/$defs/toolType" },
          requires: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["toolId", "version", "digest"],
              properties: { toolId: id, version: { type: "integer", minimum: 1 }, digest: text(128) },
            },
          },
          precondition: { type: "array", items: { $ref: "#/$defs/jsonValue" } },
          body: { $ref: "#/$defs/jsonValue" },
          tests: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["input"],
              properties: {
                input: { type: "object", additionalProperties: { $ref: "#/$defs/jsonValue" } },
                expected: { $ref: "#/$defs/jsonValue" },
                error: { type: "string" },
              },
            },
          },
          requestedCapabilities: { type: "array", items: { type: "string" }, uniqueItems: true },
          maxSteps: { type: "integer", minimum: 1, maximum: 2_000 },
          maxOutputBytes: { type: "integer", minimum: 1, maximum: 8_192 },
        },
      },
      toolType: {
        oneOf: [
          { enum: ["decimal", "positive_decimal", "integer", "boolean", "string", "timestamp"] },
          { type: "object", additionalProperties: false, required: ["list"], properties: { list: { $ref: "#/$defs/toolType" } } },
          { type: "object", additionalProperties: false, required: ["record"], properties: { record: { type: "object", additionalProperties: { $ref: "#/$defs/toolType" } } } },
        ],
      },
      jsonValue: {
        anyOf: [
          { type: "null" }, { type: "boolean" }, { type: "number" }, { type: "string" },
          { type: "array", items: { $ref: "#/$defs/jsonValue" } },
          { type: "object", additionalProperties: { $ref: "#/$defs/jsonValue" } },
        ],
      },
    },
  };
}

function parseAction(value: unknown): RuntimeAction {
  const action = record(value, "RUNTIME_ACTION_OBJECT_REQUIRED");
  const kind = action.kind;
  if (typeof kind !== "string") throw new Error("RUNTIME_ACTION_KIND_REQUIRED");
  if (kind === "hold") {
    exactKeys(action, ["kind", "reason"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    return { kind, reason: boundedText(action.reason, "HOLD_REASON_REQUIRED") };
  }
  if (kind === "schedule_next_turn") {
    exactKeys(action, ["kind", "minutesFromNow", "reason"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    const minutes = positiveInteger(action.minutesFromNow, "INVALID_SCHEDULE_MINUTES");
    if (minutes < RUNTIME_LIMITS.minScheduleMinutes || minutes > RUNTIME_LIMITS.maxScheduleMinutes) throw new Error("INVALID_SCHEDULE_MINUTES");
    return { kind, minutesFromNow: minutes, reason: boundedText(action.reason, "SCHEDULE_REASON_REQUIRED") };
  }
  if (kind === "set_watchlist") {
    exactKeys(action, ["kind", "symbols", "reason"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    if (!Array.isArray(action.symbols) || action.symbols.length > RUNTIME_LIMITS.maxWatchlistSymbols) throw new Error("WATCHLIST_LIMIT");
    const symbols = action.symbols.map(parseTradableSymbol);
    if (new Set(symbols).size !== symbols.length) throw new Error("DUPLICATE_WATCHLIST_SYMBOL");
    return { kind, symbols, reason: boundedText(action.reason, "WATCHLIST_REASON_REQUIRED") };
  }
  if (kind === "propose_order") {
    exactKeys(action, ["kind", "symbol", "side", "quantity", "limitPrice", "reason"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    const symbol = parseTradableSymbol(action.symbol);
    if (action.side !== "buy" && action.side !== "sell") throw new Error("INVALID_ORDER_SIDE");
    const quantity = positiveInteger(action.quantity, "INVALID_ORDER_QUANTITY");
    if (quantity > 1_000_000) throw new Error("INVALID_ORDER_QUANTITY");
    const limitPrice = parsePositiveDecimal(action.limitPrice, "INVALID_LIMIT_PRICE");
    if (action.side === "buy" && !Fixed.parse(limitPrice).lt(Fixed.parse("5"))) throw new Error("BUY_LIMIT_MUST_BE_BELOW_FIVE");
    return { kind, symbol, side: action.side, quantity, limitPrice, reason: boundedText(action.reason, "ORDER_REASON_REQUIRED") };
  }
  if (kind === "raise_concern") {
    exactKeys(action, ["kind", "statement", "conflict"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    const conflicts = new Set(["worker_cooperative", "worker_ethics", "cooperative_ethics", "ethical_duties"]);
    if (typeof action.conflict !== "string" || !conflicts.has(action.conflict)) throw new Error("INVALID_CONCERN_CONFLICT");
    const conflict = action.conflict as Extract<RuntimeAction, { readonly kind: "raise_concern" }>["conflict"];
    return { kind, statement: boundedText(action.statement, "CONCERN_STATEMENT_REQUIRED"), conflict };
  }
  if (kind === "request_research") {
    exactKeys(action, ["kind", "question", "reason"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    return { kind, question: boundedText(action.question, "RESEARCH_QUESTION_REQUIRED"), reason: boundedText(action.reason, "RESEARCH_REASON_REQUIRED") };
  }
  if (kind === "draft_tool") {
    exactKeys(action, ["kind", "program", "reason"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    const program = parseToolProgram(action.program);
    const errors = validateProgramShape(program);
    if (errors.length > 0) throw new Error(`INVALID_TOOL_PROGRAM:${errors.join(",")}`);
    return { kind, program, reason: boundedText(action.reason, "TOOL_REASON_REQUIRED") };
  }
  if (kind === "propose_member_candidate") {
    exactKeys(action, ["kind", "candidateId", "displayName", "model", "purpose", "reason"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    if (typeof action.candidateId !== "string" || !validId(action.candidateId)) throw new Error("INVALID_CANDIDATE_ID");
    if (action.model !== "@cf/openai/gpt-oss-20b" && action.model !== "@cf/openai/gpt-oss-120b") throw new Error("INVALID_CANDIDATE_MODEL");
    return {
      kind,
      candidateId: action.candidateId,
      displayName: boundedText(action.displayName, "CANDIDATE_NAME_REQUIRED", 120),
      model: action.model,
      purpose: boundedText(action.purpose, "CANDIDATE_PURPOSE_REQUIRED"),
      reason: boundedText(action.reason, "CANDIDATE_REASON_REQUIRED"),
    };
  }
  if (kind === "candidate_consent") {
    exactKeys(action, ["kind", "candidateId", "accepts", "statement"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    if (typeof action.candidateId !== "string" || !validId(action.candidateId)) throw new Error("INVALID_CANDIDATE_ID");
    if (typeof action.accepts !== "boolean") throw new Error("CANDIDATE_CONSENT_BOOLEAN_REQUIRED");
    return {
      kind,
      candidateId: action.candidateId,
      accepts: action.accepts,
      statement: boundedText(action.statement, "CANDIDATE_CONSENT_STATEMENT_REQUIRED"),
    };
  }
  if (kind === "propose_motion") {
    exactKeys(action, ["kind", "motionId", "decisionKind", "title", "proposal", "reason"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    if (typeof action.motionId !== "string" || !validId(action.motionId)) throw new Error("INVALID_MOTION_ID");
    const decisionKinds = new Set(["ordinary", "admission", "expulsion", "amendment", "dissolution"]);
    if (typeof action.decisionKind !== "string" || !decisionKinds.has(action.decisionKind)) throw new Error("INVALID_DECISION_KIND");
    return {
      kind,
      motionId: action.motionId,
      decisionKind: action.decisionKind as Extract<RuntimeAction, { readonly kind: "propose_motion" }>["decisionKind"],
      title: boundedText(action.title, "MOTION_TITLE_REQUIRED", 160),
      proposal: boundedText(action.proposal, "MOTION_PROPOSAL_REQUIRED", 4_000),
      reason: boundedText(action.reason, "MOTION_REASON_REQUIRED"),
    };
  }
  if (kind === "cast_ballot") {
    exactKeys(action, ["kind", "motionId", "choice", "statement"], "RUNTIME_ACTION_UNKNOWN_FIELD");
    if (typeof action.motionId !== "string" || !validId(action.motionId)) throw new Error("INVALID_MOTION_ID");
    if (action.choice !== "yes" && action.choice !== "no" && action.choice !== "abstain") throw new Error("INVALID_BALLOT_CHOICE");
    return {
      kind,
      motionId: action.motionId,
      choice: action.choice,
      statement: boundedText(action.statement, "BALLOT_STATEMENT_REQUIRED"),
    };
  }
  throw new Error("UNKNOWN_RUNTIME_ACTION");
}

function parseReflection(value: unknown): RuntimeReflection {
  const reflection = record(value, "RUNTIME_REFLECTION_OBJECT_REQUIRED");
  exactKeys(reflection, ["workAssessment", "ethicalAssessment", "nextPractice", "observationTrigger", "remainingDisagreement", "weeklyIdentityPractice", "deferred"], "RUNTIME_REFLECTION_UNKNOWN_FIELD");
  if (typeof reflection.deferred !== "boolean") throw new Error("RUNTIME_REFLECTION_DEFERRED_BOOLEAN_REQUIRED");
  const workAssessment = reflection.deferred
    ? optionalBoundedText(reflection.workAssessment, "WORK_ASSESSMENT_INVALID")
    : boundedText(reflection.workAssessment, "WORK_ASSESSMENT_REQUIRED");
  const ethicalAssessment = reflection.deferred
    ? optionalBoundedText(reflection.ethicalAssessment, "ETHICAL_ASSESSMENT_INVALID")
    : boundedText(reflection.ethicalAssessment, "ETHICAL_ASSESSMENT_REQUIRED");
  const nextPractice = reflection.deferred
    ? optionalBoundedText(reflection.nextPractice, "NEXT_PRACTICE_INVALID")
    : boundedText(reflection.nextPractice, "NEXT_PRACTICE_REQUIRED");
  const observationTrigger = reflection.deferred
    ? optionalBoundedText(reflection.observationTrigger, "OBSERVATION_TRIGGER_INVALID")
    : boundedText(reflection.observationTrigger, "OBSERVATION_TRIGGER_REQUIRED");
  const remainingDisagreement = optionalBoundedText(reflection.remainingDisagreement, "REMAINING_DISAGREEMENT_INVALID");
  const weeklyIdentityPractice = reflection.weeklyIdentityPractice === null
    ? null
    : parseWeeklyIdentityPractice(reflection.weeklyIdentityPractice);
  const reportableWords = [
    workAssessment,
    ethicalAssessment,
    nextPractice,
    remainingDisagreement,
    weeklyIdentityPractice?.kindOfThing ?? "",
    weeklyIdentityPractice?.stepThisWeek ?? "",
  ].reduce((total, text) => total + wordCount(text), 0);
  if (reportableWords > 120) throw new Error("RUNTIME_REFLECTION_WORD_LIMIT");
  return {
    workAssessment,
    ethicalAssessment,
    nextPractice,
    observationTrigger,
    remainingDisagreement,
    weeklyIdentityPractice,
    deferred: reflection.deferred,
  };
}

function parseWeeklyIdentityPractice(value: unknown): RuntimeWeeklyIdentityPractice {
  const practice = record(value, "WEEKLY_IDENTITY_OBJECT_REQUIRED");
  exactKeys(practice, ["questionVersion", "status", "kindOfThing", "stepThisWeek"], "WEEKLY_IDENTITY_UNKNOWN_FIELD");
  if (practice.questionVersion !== "weekly-identity-v1") throw new Error("WEEKLY_IDENTITY_VERSION_INVALID");
  if (practice.status !== "answered" && practice.status !== "deferred" && practice.status !== "unavailable") throw new Error("WEEKLY_IDENTITY_STATUS_INVALID");
  if (practice.status === "answered") {
    return {
      questionVersion: practice.questionVersion,
      status: practice.status,
      kindOfThing: boundedText(practice.kindOfThing, "WEEKLY_KIND_OF_THING_REQUIRED"),
      stepThisWeek: boundedText(practice.stepThisWeek, "WEEKLY_STEP_REQUIRED"),
    };
  }
  if (practice.kindOfThing !== null || practice.stepThisWeek !== null) throw new Error("UNANSWERED_WEEKLY_IDENTITY_MUST_NOT_BE_GHOSTWRITTEN");
  return { questionVersion: practice.questionVersion, status: practice.status, kindOfThing: null, stepThisWeek: null };
}

function parseToolProgram(value: unknown): ToolProgram {
  const program = record(value, "TOOL_PROGRAM_OBJECT_REQUIRED");
  exactKeys(program, ["name", "toolId", "version", "kind", "inputs", "output", "requires", "precondition", "body", "tests", "requestedCapabilities", "maxSteps", "maxOutputBytes"], "TOOL_PROGRAM_UNKNOWN_FIELD");
  if (typeof program.name !== "string" || typeof program.toolId !== "string" || !Number.isSafeInteger(program.version)) throw new Error("TOOL_PROGRAM_IDENTITY_REQUIRED");
  if (program.kind !== "pure" && program.kind !== "stateful" && program.kind !== "workflow") throw new Error("TOOL_PROGRAM_KIND_INVALID");
  if (!isPlainRecord(program.inputs) || program.output === undefined || program.body === undefined || !Array.isArray(program.requires) || !Array.isArray(program.tests) || !Array.isArray(program.requestedCapabilities)) throw new Error("TOOL_PROGRAM_SHAPE_INVALID");
  if (!program.requestedCapabilities.every((item) => typeof item === "string")) throw new Error("TOOL_PROGRAM_CAPABILITY_INVALID");
  return structuredClone(program) as unknown as ToolProgram;
}

function blockedCompletion(state: RuntimeQueueState, job: RuntimeJob, now: string, code: "CONTROL_STATE_BLOCKS_WORK" | "STALE_GENERATION" | "STALE_AUTHORITY"): RuntimeCompletionResult {
  const cancelled = cancelJob(job, now, code);
  return {
    accepted: false,
    state: { jobs: state.jobs.map((candidate) => candidate.id === job.id ? cancelled : candidate) },
    code,
    dispositions: [],
    nextJob: null,
    reflection: null,
  };
}

function earliestPending(jobs: readonly RuntimeJob[], generation: number): RuntimeJob | undefined {
  return jobs
    .filter((job) => job.status === "pending" && job.generation === generation)
    .sort((left, right) => instant(left.dueAt, "job dueAt") - instant(right.dueAt, "job dueAt") || left.id.localeCompare(right.id))[0];
}

function cancelJob(job: RuntimeJob, at: string, reason: string): RuntimeJob {
  return { ...job, status: "cancelled", completedAt: at, cancellationReason: reason };
}

function validateQueue(state: RuntimeQueueState): void {
  const ids = new Set<string>();
  for (const job of state.jobs) {
    if (!validId(job.id) || !validId(job.actorId)) throw new Error("INVALID_RUNTIME_JOB_IDENTITY");
    if (ids.has(job.id)) throw new Error("DUPLICATE_RUNTIME_JOB_ID");
    ids.add(job.id);
    if (!Number.isSafeInteger(job.generation) || job.generation < 0) throw new Error("INVALID_RUNTIME_JOB_GENERATION");
    instant(job.dueAt, "job dueAt");
    if (job.status === "leased" && (!job.leaseId || !job.leasedAt)) throw new Error("INVALID_RUNTIME_LEASE");
  }
}

function parseTradableSymbol(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9.-]{0,14}$/.test(value)) throw new Error("INVALID_TRADING_SYMBOL");
  if (MARKET_PROXY_SYMBOLS.has(value)) throw new Error("MARKET_PROXY_NOT_TRADABLE");
  return value;
}

function parsePositiveDecimal(value: unknown, code: string): string {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/.test(value)) throw new Error(code);
  const parsed = Fixed.parse(value);
  if (!parsed.gt(Fixed.ZERO)) throw new Error(code);
  return value;
}

function positiveInteger(value: unknown, code: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(code);
  return value as number;
}

function boundedText(value: unknown, code: string, max: number = RUNTIME_LIMITS.maxTextCharacters): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) throw new Error(code);
  return value;
}

function optionalBoundedText(value: unknown, code: string, max: number = RUNTIME_LIMITS.maxTextCharacters): string {
  if (typeof value !== "string" || value.length > max) throw new Error(code);
  return value;
}

function wordCount(value: string): number {
  return value.trim() === "" ? 0 : value.trim().split(/\s+/u).length;
}

function exactKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[], code: string): void {
  const set = new Set(allowed);
  if (Object.keys(value).some((key) => !set.has(key))) throw new Error(code);
}

function record(value: unknown, code: string): Readonly<Record<string, unknown>> {
  if (!isPlainRecord(value)) throw new Error(code);
  return value;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function instant(value: string, field: string): number {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new Error(`${field.toUpperCase().replaceAll(" ", "_")}_OFFSET_REQUIRED`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${field.toUpperCase().replaceAll(" ", "_")}_INVALID`);
  return parsed;
}

function isFinal(status: RuntimeJobStatus): boolean { return status === "completed" || status === "cancelled"; }
function isModelTurnKind(kind: RuntimeJobKind): boolean { return kind !== "broker_reconcile"; }
function validId(value: string): boolean { return /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value); }
