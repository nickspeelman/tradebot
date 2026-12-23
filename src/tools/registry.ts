import { canonicalJson } from "../fund/governance";
import { Decimal } from "../shared/decimal";
import { sha256Hex } from "../shared/sha256";
import {
  DEFAULT_INTERPRETER_LIMITS,
  executeTool,
  toolValueToJson,
  validateProgramShape,
  type InterpreterLimits,
  type ToolProgram,
  type ToolRunResult,
  type ToolValue,
} from "./interpreter";

export type ToolVersionState = "draft" | "tested" | "available" | "deprecated" | "quarantined";

export interface ToolEvidence {
  readonly deterministic: boolean;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly { readonly index: number; readonly passed: boolean; readonly detail: string }[];
}

export interface RegisteredToolVersion {
  readonly program: ToolProgram;
  readonly digest: string;
  readonly creatorId: string;
  readonly purpose: string;
  readonly expectedBenefit: string;
  readonly risk: string;
  readonly state: ToolVersionState;
  readonly evidence: ToolEvidence | null;
  readonly shadowTrialId: string | null;
  readonly createdAt: string;
  readonly retirementReason: string | null;
}

export interface ToolRunAuthorization {
  readonly responsibleMemberId: string;
  readonly participantCapabilities: readonly string[];
  readonly mandateId: string | null;
  readonly mandateToolDigest: string | null;
  readonly mandateCapabilities: readonly string[];
  readonly mandateExpiresAt: string | null;
  readonly now: string;
  readonly paused: boolean;
  readonly permissionRevision: number;
}

export interface ToolRunJournalEntry {
  readonly toolKey: string;
  readonly digest: string;
  readonly responsibleMemberId: string;
  readonly permissionRevision: number;
  readonly inputDigest: string;
  readonly outputDigest: string | null;
  readonly result: "ok" | "rejected" | "failed";
  readonly reason: string;
}

export function toolDigest(program: ToolProgram): string {
  return `sha256:${sha256Hex(canonicalJson(program))}`;
}

const versionKey = (toolId: string, version: number) => `${toolId}@${version}`;

export class ToolRegistry {
  readonly #limits: InterpreterLimits;
  readonly #versions = new Map<string, RegisteredToolVersion>();
  readonly #states = new Map<string, Readonly<Record<string, ToolValue>>>();
  readonly #runs: ToolRunJournalEntry[] = [];

  constructor(limits: InterpreterLimits = DEFAULT_INTERPRETER_LIMITS) {
    this.#limits = limits;
  }

  draft(
    program: ToolProgram,
    metadata: {
      readonly creatorId: string;
      readonly purpose: string;
      readonly expectedBenefit: string;
      readonly risk: string;
      readonly createdAt: string;
    },
  ): RegisteredToolVersion {
    const errors = validateProgramShape(program, this.#limits);
    if (errors.length > 0) throw new Error(`INVALID_TOOL:${errors.join(",")}`);
    const key = versionKey(program.toolId, program.version);
    if (this.#versions.has(key)) throw new Error("VERSION_ALREADY_EXISTS");
    const record: RegisteredToolVersion = {
      program: structuredClone(program),
      digest: toolDigest(program),
      ...metadata,
      state: "draft",
      evidence: null,
      shadowTrialId: null,
      retirementReason: null,
    };
    this.#versions.set(key, record);
    return record;
  }

  inspect(toolId: string, version: number): RegisteredToolVersion | undefined {
    return this.#versions.get(versionKey(toolId, version));
  }

  find(query = ""): readonly RegisteredToolVersion[] {
    const normalized = query.toLowerCase();
    return [...this.#versions.values()]
      .filter((record) => record.state !== "draft" && (record.program.name.toLowerCase().includes(normalized) || record.purpose.toLowerCase().includes(normalized)))
      .sort((left, right) => left.program.toolId.localeCompare(right.program.toolId) || left.program.version - right.program.version);
  }

  validate(toolId: string, version: number): readonly string[] {
    const record = this.inspect(toolId, version);
    if (record === undefined) return ["NOT_FOUND"];
    const errors = [...validateProgramShape(record.program, this.#limits)];
    for (const dependency of record.program.requires) {
      const resolved = this.inspect(dependency.toolId, dependency.version);
      if (resolved === undefined) errors.push(`MISSING_DEPENDENCY:${dependency.toolId}@${dependency.version}`);
      else if (resolved.digest !== dependency.digest) errors.push(`DEPENDENCY_DIGEST:${dependency.toolId}@${dependency.version}`);
      else if (resolved.state === "quarantined" || resolved.state === "deprecated") errors.push(`INACTIVE_DEPENDENCY:${dependency.toolId}@${dependency.version}`);
      else if (resolved.program.kind !== "pure") errors.push(`STATEFUL_NESTED_DEPENDENCY:${dependency.toolId}@${dependency.version}`);
    }
    if (this.#hasDependencyCycle(record.program)) errors.push("DEPENDENCY_CYCLE");
    return [...new Set(errors)];
  }

  #hasDependencyCycle(program: ToolProgram, path: readonly string[] = []): boolean {
    const key = versionKey(program.toolId, program.version);
    if (path.includes(key)) return true;
    return program.requires.some((dependency) => {
      const record = this.inspect(dependency.toolId, dependency.version);
      return record !== undefined && this.#hasDependencyCycle(record.program, [...path, key]);
    });
  }

  test(toolId: string, version: number): ToolEvidence {
    const record = this.inspect(toolId, version);
    if (record === undefined) throw new Error("NOT_FOUND");
    const validation = this.validate(toolId, version);
    if (validation.length > 0) throw new Error(`INVALID_TOOL:${validation.join(",")}`);
    const results: { index: number; passed: boolean; detail: string }[] = [];
    let deterministic = true;
    record.program.tests.forEach((test, index) => {
      const input = "input" in test ? test.input : test as unknown as Record<string, unknown>;
      const cleanedInput = Object.fromEntries(Object.entries(input).filter(([key]) => !["expected", "error"].includes(key)));
      const expected = test.expected ?? (test as unknown as { expected?: unknown }).expected;
      const expectedError = test.error ?? (test as unknown as { error?: string }).error;
      const first = executeTool(record.program, cleanedInput, this.#resolve, this.#limits);
      const second = executeTool(record.program, cleanedInput, this.#resolve, this.#limits);
      const firstJson = first.ok ? JSON.stringify(toolValueToJson(first.value)) : first.error;
      const secondJson = second.ok ? JSON.stringify(toolValueToJson(second.value)) : second.error;
      if (firstJson !== secondJson || first.steps !== second.steps) deterministic = false;
      const passed = expectedError !== undefined
        ? !first.ok && first.error === expectedError
        : first.ok && expectedMatches(first.value, expected);
      results.push({ index, passed, detail: firstJson });
    });
    const evidence: ToolEvidence = {
      deterministic,
      passed: results.filter((result) => result.passed).length,
      failed: results.filter((result) => !result.passed).length,
      results,
    };
    this.#versions.set(versionKey(toolId, version), { ...record, state: "tested", evidence });
    return evidence;
  }

  readonly #resolve: (toolId: string, version: number) => ToolProgram | undefined = (toolId, version) => {
    const record = this.inspect(toolId, version);
    return record?.program;
  };

  recordShadowTrial(toolId: string, version: number, trialId: string, effectsIntercepted: boolean): RegisteredToolVersion {
    if (!effectsIntercepted) throw new Error("SHADOW_EFFECTS_NOT_INTERCEPTED");
    const record = this.inspect(toolId, version);
    if (record === undefined || record.state !== "tested") throw new Error("TESTED_VERSION_REQUIRED");
    const updated = { ...record, shadowTrialId: trialId };
    this.#versions.set(versionKey(toolId, version), updated);
    return updated;
  }

  register(toolId: string, version: number): RegisteredToolVersion {
    const record = this.inspect(toolId, version);
    if (record === undefined || record.state !== "tested" || record.evidence === null) throw new Error("TESTS_REQUIRED");
    if (!record.evidence.deterministic || record.evidence.failed > 0 || record.evidence.passed === 0) throw new Error("TESTS_FAILED");
    if (record.program.kind !== "pure" && record.shadowTrialId === null) throw new Error("SHADOW_TRIAL_REQUIRED");
    const active = [...this.#versions.values()].filter((candidate) => candidate.state === "available").length;
    if (active >= 32) throw new Error("ACTIVE_VERSION_LIMIT");
    const available = { ...record, state: "available" as const };
    this.#versions.set(versionKey(toolId, version), available);
    return available;
  }

  fork(toolId: string, version: number, program: ToolProgram, creatorId: string, createdAt: string): RegisteredToolVersion {
    const source = this.inspect(toolId, version);
    if (source === undefined) throw new Error("SOURCE_NOT_FOUND");
    return this.draft(program, {
      creatorId,
      createdAt,
      purpose: `Fork of ${source.program.toolId}@${source.program.version}: ${source.purpose}`,
      expectedBenefit: source.expectedBenefit,
      risk: source.risk,
    });
  }

  run(
    toolId: string,
    version: number,
    input: Readonly<Record<string, unknown>>,
    authorization: ToolRunAuthorization,
  ): ToolRunResult {
    const record = this.inspect(toolId, version);
    const key = versionKey(toolId, version);
    const reject = (reason: string): ToolRunResult => {
      this.#journal(key, record?.digest ?? "missing", authorization, input, null, "rejected", reason);
      return { ok: false, error: reason, steps: 0 };
    };
    if (record === undefined || record.state !== "available") return reject("TOOL_NOT_AVAILABLE");
    if (authorization.paused) return reject("PAUSED");
    if (record.program.kind !== "pure") {
      if (authorization.mandateId === null || authorization.mandateToolDigest !== record.digest) return reject("MANDATE_DIGEST");
      if (authorization.mandateExpiresAt === null || Date.parse(authorization.now) >= Date.parse(authorization.mandateExpiresAt)) {
        return reject("MANDATE_EXPIRED");
      }
    }
    const allowed = new Set(authorization.participantCapabilities);
    const mandateAllowed = new Set(authorization.mandateCapabilities);
    for (const capability of record.program.requestedCapabilities) {
      if (!allowed.has(capability) || (record.program.kind !== "pure" && !mandateAllowed.has(capability))) {
        return reject("CAPABILITY_DENIED");
      }
    }
    const currentState = this.#states.get(key) ?? {};
    let result = executeTool(
      record.program,
      input,
      this.#resolve,
      this.#limits,
      0,
      [versionKey(record.program.toolId, record.program.version)],
      [],
      authorization.now,
      currentState,
    );
    if (result.ok && Object.keys(result.stateUpdates).length > 0) {
      const nextState = { ...currentState, ...result.stateUpdates };
      const stateBytes = new TextEncoder().encode(JSON.stringify(toolValueToJson(nextState))).byteLength;
      if (stateBytes > 16_384) result = { ok: false, error: "STATE_LIMIT", steps: result.steps };
      else this.#states.set(key, nextState);
    }
    const output = result.ok ? toolValueToJson(result.value) : null;
    this.#journal(key, record.digest, authorization, input, output, result.ok ? "ok" : "failed", result.ok ? "OK" : result.error);
    return result;
  }

  #journal(
    key: string,
    digest: string,
    authorization: ToolRunAuthorization,
    input: unknown,
    output: unknown,
    result: "ok" | "rejected" | "failed",
    reason: string,
  ): void {
    this.#runs.push({
      toolKey: key,
      digest,
      responsibleMemberId: authorization.responsibleMemberId,
      permissionRevision: authorization.permissionRevision,
      inputDigest: `sha256:${sha256Hex(canonicalJson(input))}`,
      outputDigest: output === null ? null : `sha256:${sha256Hex(canonicalJson(output))}`,
      result,
      reason,
    });
  }

  quarantine(toolId: string, version: number, reason: string): void {
    const target = this.inspect(toolId, version);
    if (target === undefined) throw new Error("NOT_FOUND");
    this.#versions.set(versionKey(toolId, version), { ...target, state: "quarantined", retirementReason: reason });
    for (const [key, candidate] of this.#versions) {
      if (candidate.program.requires.some((dependency) => dependency.toolId === toolId && dependency.version === version)) {
        this.#versions.set(key, { ...candidate, state: "quarantined", retirementReason: `DEPENDENCY:${toolId}@${version}` });
      }
    }
  }

  deprecate(toolId: string, version: number, reason: string): void {
    const target = this.inspect(toolId, version);
    if (target === undefined) throw new Error("NOT_FOUND");
    this.#versions.set(versionKey(toolId, version), { ...target, state: "deprecated", retirementReason: reason });
  }

  history(): readonly ToolRunJournalEntry[] {
    return this.#runs.map((run) => ({ ...run }));
  }
}

function expectedMatches(actual: import("./interpreter").ToolValue, expected: unknown): boolean {
  if (actual instanceof Decimal) {
    if (typeof expected !== "string" && typeof expected !== "number" && typeof expected !== "bigint") return false;
    try {
      return actual.eq(Decimal.parse(expected));
    } catch {
      return false;
    }
  }
  return JSON.stringify(toolValueToJson(actual)) === JSON.stringify(expected);
}

