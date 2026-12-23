import { describe, expect, it } from "vitest";
import { DEFAULT_INTERPRETER_LIMITS, executeTool, toolValueToJson, type ToolProgram } from "../../src/tools/interpreter";
import { ToolRegistry } from "../../src/tools/registry";

const spread: ToolProgram = {
  name: "spread_bps", toolId: "spread", version: 1, kind: "pure",
  inputs: { bid: "positive_decimal", ask: "positive_decimal" }, output: "decimal", requires: [],
  precondition: ["gt", ["arg", "ask"], ["arg", "bid"]],
  body: ["div", ["mul", "20000", ["sub", ["arg", "ask"], ["arg", "bid"]]], ["add", ["arg", "ask"], ["arg", "bid"]]],
  requestedCapabilities: ["read_authorized_features"],
  tests: [
    { input: { bid: "1.98", ask: "2.02" }, expected: "200.00" },
    { input: { bid: "2.01", ask: "2.00" }, error: "PRECONDITION" },
    { input: { bid: "0.00", ask: "2.00" }, error: "INVALID_INPUT" },
  ],
};

const auth = (digest: string | null = null) => ({
  responsibleMemberId: "scout", participantCapabilities: ["read_authorized_features"], mandateId: null,
  mandateToolDigest: digest, mandateCapabilities: [], mandateExpiresAt: null,
  now: "2026-12-18T12:00:00Z", paused: false, permissionRevision: 1,
});

describe("bounded agent-authored tools", () => {
  it("runs the supplied spread calculator deterministically with exact decimals", () => {
    const result = executeTool(spread, { bid: "1.98", ask: "2.02" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(toolValueToJson(result.value)).toBe("200");
    expect(executeTool(spread, { bid: "2.01", ask: "2.00" })).toMatchObject({ ok: false, error: "PRECONDITION" });
  });

  it("supports author-test-register-run without human approval for a pure tool", () => {
    const registry = new ToolRegistry();
    registry.draft(spread, { creatorId: "scout", purpose: "Measure spread", expectedBenefit: "Shared calculation", risk: "Bad quote", createdAt: "2026-12-18" });
    expect(registry.test("spread", 1)).toMatchObject({ deterministic: true, passed: 3, failed: 0 });
    const available = registry.register("spread", 1);
    expect(available.state).toBe("available");
    expect(registry.run("spread", 1, { bid: "1.98", ask: "2.02" }, auth())).toMatchObject({ ok: true });
  });

  it("rejects pause, unapproved workflow versions, effects in pure tools, and nested step evasion", () => {
    const registry = new ToolRegistry();
    registry.draft(spread, { creatorId: "scout", purpose: "Measure", expectedBenefit: "Reuse", risk: "None", createdAt: "2026-12-18" });
    registry.test("spread", 1); registry.register("spread", 1);
    expect(registry.run("spread", 1, { bid: "1.98", ask: "2.02" }, { ...auth(), paused: true })).toMatchObject({ ok: false, error: "PAUSED" });
    const effectTool: ToolProgram = {
      ...spread, toolId: "effect", name: "effect", tests: [], body: ["intent", "submit_order", ["record", { qty: "1" }]], output: { record: { qty: "decimal" } },
    };
    expect(executeTool(effectTool, { bid: "1.98", ask: "2.02" })).toMatchObject({ ok: false, error: "PURE_TOOL_EFFECT" });
    const lowLimits = { ...DEFAULT_INTERPRETER_LIMITS, maxSteps: 4 };
    expect(executeTool(spread, { bid: "1.98", ask: "2.02" }, () => undefined, lowLimits)).toMatchObject({ ok: false, error: "STEP_LIMIT" });
    const timestampTool: ToolProgram = {
      name: "timestamp", toolId: "time", version: 1, kind: "pure", inputs: { at: "timestamp" }, output: "timestamp",
      requires: [], body: ["arg", "at"], tests: [], requestedCapabilities: [],
    };
    expect(executeTool(timestampTool, { at: "2027-01-01T00:00:00Z" }, () => undefined,
      DEFAULT_INTERPRETER_LIMITS, 0, ["time@1"], [], "2026-12-18T00:00:00Z"))
      .toMatchObject({ ok: false, error: "FUTURE_OBSERVATION" });
  });

  it("requires pinned declared dependencies and quarantines dependents", () => {
    const registry = new ToolRegistry();
    registry.draft(spread, { creatorId: "scout", purpose: "Measure", expectedBenefit: "Reuse", risk: "None", createdAt: "2026-12-18" });
    registry.test("spread", 1); const base = registry.register("spread", 1);
    const composed: ToolProgram = {
      name: "spread_copy", toolId: "copy", version: 1, kind: "pure", inputs: spread.inputs, output: "decimal",
      requires: [{ toolId: "spread", version: 1, digest: base.digest }], precondition: [],
      body: ["call", "spread", 1, ["record", { bid: ["arg", "bid"], ask: ["arg", "ask"] }]],
      requestedCapabilities: ["read_authorized_features"], tests: [{ input: { bid: "1.98", ask: "2.02" }, expected: "200" }],
    };
    registry.draft(composed, { creatorId: "ledger", purpose: "Compose", expectedBenefit: "Reuse", risk: "Dependency", createdAt: "2026-12-18" });
    expect(registry.test("copy", 1).failed).toBe(0); registry.register("copy", 1);
    registry.quarantine("spread", 1, "invalid output");
    expect(registry.inspect("copy", 1)?.state).toBe("quarantined");
  });

  it("keeps bounded named state explicit and separate from pure tools", () => {
    const counter: ToolProgram = {
      name: "counter", toolId: "counter", version: 1, kind: "stateful", inputs: { increment: "decimal" }, output: "decimal",
      requires: [], precondition: [],
      body: ["state_set", "count", ["add", ["state_get", "count", "0"], ["arg", "increment"]]],
      requestedCapabilities: [], tests: [],
    };
    const first = executeTool(counter, { increment: "1" });
    expect(first).toMatchObject({ ok: true, stateUpdates: { count: expect.anything() } });
    if (!first.ok) throw new Error(first.error);
    const second = executeTool(counter, { increment: "1" }, () => undefined, DEFAULT_INTERPRETER_LIMITS,
      0, ["counter@1"], [], undefined, first.stateUpdates);
    expect(second.ok && toolValueToJson(second.value)).toBe("2");
    const illegalPure = { ...counter, toolId: "pure-counter", kind: "pure" as const };
    expect(executeTool(illegalPure, { increment: "1" })).toMatchObject({ ok: false, error: "PURE_TOOL_STATE" });
  });
});

