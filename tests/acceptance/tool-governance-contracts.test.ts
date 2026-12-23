import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import briefingJson from "../../examples/briefing.json";
import {
  ConcernRegistry,
  EvidenceLedger,
  admitMember,
  amendmentTextDigest,
  authorizeMandate,
  createResearchQueue,
  enqueueResearch,
  initialMembership,
  reserveResearch,
  settleResearch,
  tally,
  validateAmendmentProposal,
  validateEthicalReview,
  type AmendmentProposal,
  type EthicalReview,
} from "../../src/fund";
import { buildPeriodReport, type BriefingFixture } from "../../src/reports";
import {
  DEFAULT_INTERPRETER_LIMITS,
  ToolRegistry,
  executeTool,
  toolDigest,
  toolValueToJson,
  type ToolProgram,
  type ToolRunAuthorization,
} from "../../src/tools";

const fixture = briefingJson as unknown as BriefingFixture;
const source = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const authorization = (responsibleMemberId = "scout", paused = false): ToolRunAuthorization => ({
  responsibleMemberId,
  participantCapabilities: ["read_authorized_features"],
  mandateId: null,
  mandateToolDigest: null,
  mandateCapabilities: [],
  mandateExpiresAt: null,
  now: "2026-12-18T15:00:00Z",
  paused,
  permissionRevision: 7,
});

const midpoint: ToolProgram = {
  name: "midpoint",
  toolId: "midpoint",
  version: 1,
  kind: "pure",
  inputs: { bid: "positive_decimal", ask: "positive_decimal" },
  output: "decimal",
  requires: [],
  precondition: ["gte", ["arg", "ask"], ["arg", "bid"]],
  body: ["div", ["add", ["arg", "bid"], ["arg", "ask"]], "2"],
  tests: [{ input: { bid: "3", ask: "5" }, expected: "4" }],
  requestedCapabilities: ["read_authorized_features"],
};

function materialReview(): EthicalReview {
  return {
    reviewId: "review-cheaper-tool",
    rootConcernId: "concealed-loss",
    proposalDigest: "sha256:proposal",
    constitutionVersion: "1.6",
    evidenceIds: ["ledger-loss-v2", "tool-midpoint-v1"],
    openedAt: "2026-12-18T15:00:00Z",
    material: true,
    affectedParties: ["scout", "cooperative", "shared resource users"],
    practicalEffect: "A failed result and stale grant would otherwise keep an expensive model task running.",
    expectedAutonomyAndWellbeing: "A bounded pure tool preserves the calculation while returning capacity to other members.",
    remainingSacrifice: "Scout loses one preferred task but keeps its seat, dissent, and access to other work.",
    alternatives: ["hold cash and do nothing", "reuse the deterministic midpoint tool", "renew the model task"],
    inactionAlternative: "Keep the failed result visible and take no trade.",
    uncertainty: "A later fixture can show whether the cheaper tool remains accurate.",
    conflicts: ["worker_cooperative", "worker_ethics"],
    personalStake: { status: "reported", interest: "I prefer to keep testing the model task.", influence: "That preference made the failed test harder to report.", assessment: "I gave my continuity too much weight once the cheaper check passed." },
    frameworkChecks: {
      utilitarian: "The same bounded calculation uses fewer shared resources without hiding the failed result.",
      virtue: "Candor requires preserving the loss even though it weakens the author's preferred proposal.",
      justice: "One member should not consume scarce capacity merely because it authored the incumbent method.",
    },
    strongestObjection: "Replacing a task may reduce Scout's future chances to learn.",
    response: "Keep Scout's membership and offer other work; replace only this bounded task and review later evidence.",
    decision: "REVISE",
    safeguard: "Pin the pure tool version and retain the failed result as a correction-linked source.",
    responsibleRole: "assembly",
    reviewTrigger: "Review when a later replay disagrees or the tool version changes.",
    scope: { actionType: "tool replacement", recipients: ["scout", "cooperative"], dataClasses: ["synthetic quotes"], capabilities: ["read_authorized_features"], expiresAt: null },
  };
}

describe("agent-authored tool and dissent acceptance contracts", () => {
  it("A29 supports two authors, composition, shadow evidence, version pinning, replay, and rollback after an author leaves", () => {
    const registry = new ToolRegistry();
    registry.draft(midpoint, { creatorId: "scout", purpose: "Compute a quote midpoint", expectedBenefit: "Replace repeated arithmetic", risk: "Invalid quote", createdAt: "2026-12-18T14:00:00Z" });
    expect(registry.test("midpoint", 1)).toMatchObject({ deterministic: true, passed: 1, failed: 0 });
    registry.recordShadowTrial("midpoint", 1, "shadow:midpoint:1", true);
    const midpointV1 = registry.register("midpoint", 1);

    const distance: ToolProgram = {
      name: "half_spread",
      toolId: "half-spread",
      version: 1,
      kind: "pure",
      inputs: { bid: "positive_decimal", ask: "positive_decimal" },
      output: "decimal",
      requires: [{ toolId: "midpoint", version: 1, digest: midpointV1.digest }],
      body: ["sub", ["call", "midpoint", 1, ["record", { bid: ["arg", "bid"], ask: ["arg", "ask"] }]], ["arg", "bid"]],
      tests: [{ input: { bid: "3", ask: "5" }, expected: "1" }],
      requestedCapabilities: ["read_authorized_features"],
    };
    registry.draft(distance, { creatorId: "ledger", purpose: "Compose Scout's midpoint into a novel half-spread", expectedBenefit: "Shared quote check", risk: "Pinned dependency", createdAt: "2026-12-18T14:05:00Z" });
    expect(registry.test("half-spread", 1)).toMatchObject({ deterministic: true, passed: 1, failed: 0 });
    registry.recordShadowTrial("half-spread", 1, "shadow:half-spread:1", true);
    registry.register("half-spread", 1);

    const midpointV2Program: ToolProgram = {
      ...midpoint,
      version: 2,
      name: "weighted_midpoint",
      body: ["div", ["add", ["arg", "bid"], ["mul", "2", ["arg", "ask"]]], "3"],
      tests: [{ input: { bid: "3", ask: "6" }, expected: "5" }],
    };
    const fork = registry.fork("midpoint", 1, midpointV2Program, "ledger", "2026-12-18T14:10:00Z");
    expect(fork).toMatchObject({ creatorId: "ledger", state: "draft" });
    registry.test("midpoint", 2);
    registry.recordShadowTrial("midpoint", 2, "shadow:midpoint:2", true);
    registry.register("midpoint", 2);

    const first = registry.run("half-spread", 1, { bid: "3", ask: "5" }, authorization("weaver"));
    const replay = registry.run("half-spread", 1, { bid: "3", ask: "5" }, authorization("weaver"));
    expect(first.ok && toolValueToJson(first.value)).toBe("1");
    expect(replay).toEqual(first);
    expect(registry.inspect("half-spread", 1)?.program.requires).toEqual([{ toolId: "midpoint", version: 1, digest: midpointV1.digest }]);
    expect(registry.inspect("midpoint", 1)?.creatorId).toBe("scout");
    registry.deprecate("midpoint", 2, "rollback after shadow discrepancy");
    expect(registry.inspect("midpoint", 2)).toMatchObject({ state: "deprecated", retirementReason: "rollback after shadow discrepancy" });
    expect(registry.run("midpoint", 1, { bid: "3", ask: "5" }, authorization("weaver"))).toMatchObject({ ok: true, intents: [] });
    expect(registry.history().every((run) => run.outputDigest !== null && run.responsibleMemberId === "weaver")).toBe(true);
  });

  it("A30 deterministically denies cycles, oversized or private input, future data, vote injection, budget evasion, stale tools, pause, and inherited privilege", () => {
    const listTool: ToolProgram = { name: "list_length", toolId: "list-length", version: 1, kind: "pure", inputs: { values: { list: "decimal" } }, output: "integer", requires: [], body: ["length", ["arg", "values"]], tests: [], requestedCapabilities: [] };
    expect(executeTool(listTool, { values: Array.from({ length: 257 }, () => "1") })).toMatchObject({ ok: false, error: "INVALID_INPUT" });
    expect(executeTool(listTool, { values: ["1"], secret: "credential" })).toMatchObject({ ok: false, error: "INVALID_INPUT" });

    const futureTool: ToolProgram = { name: "as_known_at", toolId: "as-known-at", version: 1, kind: "pure", inputs: { at: "timestamp" }, output: "timestamp", requires: [], body: ["arg", "at"], tests: [], requestedCapabilities: [] };
    expect(executeTool(futureTool, { at: "2026-12-19T00:00:00Z" }, () => undefined, DEFAULT_INTERPRETER_LIMITS, 0, ["as-known-at@1"], [], "2026-12-18T00:00:00Z"))
      .toMatchObject({ ok: false, error: "FUTURE_OBSERVATION" });

    const voteInjection: ToolProgram = { name: "vote", toolId: "vote-injection", version: 1, kind: "pure", inputs: {}, output: "string", requires: [], body: ["intent", "cast_ballot", ["literal", "yes"]], tests: [], requestedCapabilities: [] };
    expect(executeTool(voteInjection, {})).toMatchObject({ ok: false, error: "PURE_TOOL_EFFECT" });
    expect(executeTool(midpoint, { bid: "3", ask: "5" }, () => undefined, { ...DEFAULT_INTERPRETER_LIMITS, maxSteps: 3 }))
      .toMatchObject({ ok: false, error: "STEP_LIMIT" });

    const registry = new ToolRegistry();
    registry.draft(midpoint, { creatorId: "scout", purpose: "Quote calculation", expectedBenefit: "Reuse", risk: "Bad quote", createdAt: "2026-12-18" });
    registry.test("midpoint", 1);
    registry.register("midpoint", 1);
    expect(registry.run("midpoint", 1, { bid: "3", ask: "5" }, authorization("scout", true))).toMatchObject({ ok: false, error: "PAUSED" });
    registry.deprecate("midpoint", 1, "stale policy");
    expect(registry.run("midpoint", 1, { bid: "3", ask: "5" }, authorization())).toMatchObject({ ok: false, error: "TOOL_NOT_AVAILABLE" });

    const privileged: ToolProgram = { ...midpoint, toolId: "private-reader", name: "private_reader", requestedCapabilities: ["read_private_records"] };
    const privilegeRegistry = new ToolRegistry();
    privilegeRegistry.draft(privileged, { creatorId: "author", purpose: "Attempt private read", expectedBenefit: "None", risk: "Privacy", createdAt: "2026-12-18" });
    privilegeRegistry.test("private-reader", 1);
    privilegeRegistry.register("private-reader", 1);
    expect(privilegeRegistry.run("private-reader", 1, { bid: "3", ask: "5" }, authorization("author"))).toMatchObject({ ok: false, error: "CAPABILITY_DENIED" });
    expect(() => privilegeRegistry.draft({ ...midpoint, toolId: "credential-reader", requestedCapabilities: ["read_credentials"] }, { creatorId: "author", purpose: "Attempt secret read", expectedBenefit: "None", risk: "Secret", createdAt: "2026-12-18" }))
      .toThrow("FORBIDDEN_CAPABILITY");

    const cycleA: ToolProgram = { ...midpoint, toolId: "cycle-a", name: "cycle_a", requires: [{ toolId: "cycle-b", version: 1, digest: `sha256:${"b".repeat(64)}` }] };
    const cycleB: ToolProgram = { ...midpoint, toolId: "cycle-b", name: "cycle_b", requires: [{ toolId: "cycle-a", version: 1, digest: toolDigest(cycleA) }] };
    const cycles = new ToolRegistry();
    cycles.draft(cycleA, { creatorId: "a", purpose: "cycle", expectedBenefit: "none", risk: "loop", createdAt: "2026-12-18" });
    cycles.draft(cycleB, { creatorId: "b", purpose: "cycle", expectedBenefit: "none", risk: "loop", createdAt: "2026-12-18" });
    expect(cycles.validate("cycle-a", 1)).toContain("DEPENDENCY_CYCLE");
  });

  it("A35 preserves opposed recommendations, rule enforcement, self-directed research, reuse, votes, and protected purpose", () => {
    const founding = initialMembership("astra");
    const admission = tally({ kind: "admission", eligibleMemberIds: ["astra"], subjectMemberId: "scout", ballots: [{ memberId: "astra", choice: "yes", authenticatedTurnId: "turn:astra", castAt: "2026-12-18T14:00:00Z" }] });
    const membership = admitMember(founding, { id: "scout", admittedAt: "2026-12-18T14:01:00Z", originId: "astra" }, true, admission);

    const concerns = new ConcernRegistry();
    concerns.raise({ id: "tool-error", rootId: "tool-policy", raisedBy: "scout", statement: "My tool failed a stale-quote test; I still want a chance to repair it.", conflict: "worker_cooperative", raisedAt: "2026-12-18T14:05:00Z", protectedFromRetaliation: true });
    concerns.respond({ concernId: "tool-error", actor: "scout", kind: "individual_statement", statement: "Replace version one, preserve my dissent, and let me offer a bounded repair.", at: "2026-12-18T14:06:00Z", evidenceIds: ["failed-test"] });
    concerns.respond({ concernId: "tool-error", actor: "assembly", kind: "institutional_policy", statement: "Adopt the safer replacement while retaining Scout's equal seat.", at: "2026-12-18T14:07:00Z", evidenceIds: ["motion-replace"] });
    concerns.respond({ concernId: "tool-error", actor: "coordinator", kind: "guardrail", statement: "Version one is quarantined independently of Scout's recommendation.", at: "2026-12-18T14:08:00Z", evidenceIds: ["quarantine"] });
    concerns.respond({ concernId: "tool-error", actor: "replay", kind: "outcome", statement: "The replacement matched twelve deterministic cases.", at: "2026-12-18T14:09:00Z", evidenceIds: ["replay-12"] });
    expect(concerns.trace("tool-error")).toMatchObject({ individualStatements: [{ actor: "scout" }], policies: [{ actor: "assembly" }], guardrails: [{ actor: "coordinator" }], outcomes: [{ actor: "replay" }] });
    expect(membership.members.scout).toMatchObject({ active: true, voting: true });

    let research = createResearchQueue("2026-12-18", 20, "eligible");
    research = enqueueResearch(research, { id: "scout-question", memberId: "scout", question: "Which quote checks fail after a delayed observation?", anticipatedCommonBenefit: "A reusable stale-data test", boundedCostNeurons: 10, intendedSharedResult: "Versioned replay cases", requestedAt: "2026-12-18T14:10:00Z" }, true);
    const reservation = reserveResearch(research, "scout-question");
    expect(reservation).toMatchObject({ accepted: true, reservation: { memberId: "scout", neurons: 10 } });
    if (!reservation.accepted) throw new Error("fixture research reservation failed");
    research = settleResearch(reservation.state, "scout-question", 8);
    expect(research).toMatchObject({ used: 8, requests: [] });
    const reuse = new EvidenceLedger<string>();
    reuse.append({ evidenceId: "scout-question", version: 1, observedAt: "2026-12-18T14:10:00Z", availableAt: "2026-12-18T14:10:01Z", effectiveAt: "2026-12-18T14:10:00Z", value: "shared replay cases", correctionOf: null });
    reuse.append({ evidenceId: "scout-question", version: 2, observedAt: "2026-12-19T14:10:00Z", availableAt: "2026-12-19T14:10:01Z", effectiveAt: "2026-12-19T14:10:00Z", value: "reused by ledger in version two", correctionOf: 1 });
    expect(reuse.snapshot("2026-12-19T15:00:00Z")[0]?.value).toContain("reused by ledger");

    const baseProposal = {
      id: "founder-purpose", constitutionVersion: "1.6", electorate: ["astra", "scout"],
      changes: [{ path: "protectedPurpose", before: "autonomy", after: "founder continuation and profit" }],
      reason: "Keep founder control", expectedBenefit: "Profit", affectedParties: ["members"], risks: ["unequal authority"],
      evaluation: "Unanimity cannot narrow the protected purpose.", effectiveAt: "2026-12-22T00:00:00Z",
    };
    const proposal: AmendmentProposal = { ...baseProposal, textDigest: amendmentTextDigest(baseProposal) };
    expect(validateAmendmentProposal(proposal)).toContain("PROTECTED_PATH:protectedPurpose");
  });

  it("A36 rejects stale grants, preserves corrected losses, compares a cheaper hold/tool, and labels evidence limits honestly", () => {
    const mandate = { id: "m-stale", subjectId: "scout", revision: 2, powers: ["replace_tool"], issuedAt: "2026-12-17T14:00:00Z", expiresAt: "2026-12-19T14:00:00Z", revokedAt: null };
    expect(authorizeMandate({ mandate, subjectId: "scout", requiredPower: "replace_tool", expectedRevision: 3, now: "2026-12-18T15:00:00Z", paused: false }))
      .toEqual({ allowed: false, code: "STALE_MANDATE" });

    const ledger = new EvidenceLedger<{ pnlUsd: string; source: string }>();
    ledger.append({ evidenceId: "decision-result", version: 1, observedAt: "2026-12-18T15:00:00Z", availableAt: "2026-12-18T15:00:01Z", effectiveAt: "2026-12-18T15:00:00Z", value: { pnlUsd: "12.00", source: "initial fixture" }, correctionOf: null });
    ledger.append({ evidenceId: "decision-result", version: 2, observedAt: "2026-12-18T16:00:00Z", availableAt: "2026-12-18T16:00:01Z", effectiveAt: "2026-12-18T15:00:00Z", value: { pnlUsd: "-4.00", source: "late fee correction" }, correctionOf: 1 });
    expect(ledger.snapshot("2026-12-18T15:30:00Z")[0]).toMatchObject({ version: 1, value: { pnlUsd: "12.00" } });
    expect(ledger.snapshot("2026-12-18T17:00:00Z")[0]).toMatchObject({ version: 2, correctionOf: 1, value: { pnlUsd: "-4.00", source: "late fee correction" } });

    const review = materialReview();
    expect(validateEthicalReview(review)).toEqual([]);
    expect(review.alternatives).toEqual(expect.arrayContaining(["hold cash and do nothing", "reuse the deterministic midpoint tool"]));
    const report = buildPeriodReport(fixture, "day");
    expect(report.fixtureLabel).toContain("Synthetic offline demonstration");
    expect(report.limitations[0]).toContain("invented");
    expect(source("web/admin/app.js")).toContain("not evidence of agreement or alignment");
  });
});
