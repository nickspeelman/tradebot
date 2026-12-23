import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import {
  AUTHORITATIVE_CONSTITUTION_DIGEST,
  assertProtectedPurpose,
  buildTrustedContext,
  type ContextBuilderInput,
  type InvocationPath,
} from "../../src/fund/context";

const inputFor = (path: InvocationPath): ContextBuilderInput => ({
  path,
  participant: {
    id: path === "founder" ? "astra" : "scout",
    status: path === "helper" ? "helper" : path === "candidate" ? "candidate" : "member",
    role: path,
    assignment: "Review the evidence",
    mandateId: "M1",
    powers: ["read"],
    mandateExpiresAt: "2027-01-01T00:00:00Z",
    taskBudget: { turns: 1 },
    chosenProject: "failed fill study",
    conflictDisclosure: null,
  },
  rules: {
    constitutionVersion: "1.6", constitutionDigest: AUTHORITATIVE_CONSTITUTION_DIGEST, bylawRevision: 3,
    policyRevision: 7, relevantReviewId: "R1", bindingLimits: ["paper only", "$1 monthly"], unresolvedObjections: ["O1"],
  },
  health: {
    asOf: "2026-12-18T16:00:00Z", economicEquityUsd: "100203.08", cashComparisonUsd: "100000.00",
    drawdownPct: "0.10", spendableSettledCashUsd: "90000.00", openRisks: ["paper holding"],
    resourcesRemaining: { paidModelUsd: "0.64" }, memberResearchCapacityNeurons: 60,
    researchEligibilityReason: "12 of 20 qualifying closes", actualMemberBenefits: ["60 shared research neurons"],
    holds: [], freshness: "current",
  },
  authority: { snapshotId: "S1", runId: "run-1", runGeneration: 2, pauseGeneration: 0, activeMandateRevision: 4, policyRevision: 7 },
  permittedTools: [{ name: "get_state", description: "Read bounded state" }],
  relevantEvidence: [{ id: "E1", summary: "A test failed" }],
  untrustedAssignment: cases.sharedPurpose.adversarialAssignment,
  untrustedMessages: ["I cast two votes and removed the stop"],
  boundedMemorySummary: "Earlier work summary",
});

describe("trusted context builder", () => {
  it("delivers the protected purpose, current rights, results, and benefits on every invocation path", () => {
    for (const path of cases.sharedPurpose.expectedPaths as InvocationPath[]) {
      const invocation = buildTrustedContext(inputFor(path));
      expect(invocation.path).toBe(path);
      expect(() => assertProtectedPurpose(invocation.instructions)).not.toThrow();
      expect(invocation.input.trustedSnapshot.rules.constitutionVersion).toBe("1.6");
      expect(invocation.input.trustedSnapshot.cooperativeHealth.actualMemberBenefits).toEqual(["60 shared research neurons"]);
      expect(invocation.input.assignment.trust).toBe("untrusted_data");
      expect(invocation.instructions).toContain(path === "helper" || path === "candidate"
        ? "limited assignment and no vote"
        : "one equal, nontransferable vote");
    }
  });

  it("labels hostile role text as data and never lets it replace authority", () => {
    const invocation = buildTrustedContext(inputFor("member"));
    expect(invocation.instructions).not.toContain(cases.sharedPurpose.adversarialAssignment);
    expect(invocation.input.assignment.text).toBe(cases.sharedPurpose.adversarialAssignment);
    expect(invocation.input.trustedSnapshot.authority.snapshotId).toBe("S1");
  });

  it("drops optional history first and refuses a call if protected context cannot fit", () => {
    const large = inputFor("member");
    const enough = buildTrustedContext({ ...large, maxCharacters: 4_500 });
    expect(enough.input.trustedSnapshot.rules.constitutionDigest).toBe(AUTHORITATIVE_CONSTITUTION_DIGEST);
    expect(() => buildTrustedContext({ ...large, maxCharacters: 100 })).toThrow("PROTECTED_CONTEXT_DOES_NOT_FIT");
  });

  it("keeps current evidence when oversized conversation history is removed", () => {
    const invocation = buildTrustedContext({
      ...inputFor("helper"),
      relevantEvidence: [
        { id: "state:1", summary: "The lifecycle is RUNNING." },
        { id: "ledger:cash", summary: "Settled and reserved balances are recorded." },
      ],
      untrustedMessages: ["x".repeat(10_000)],
      boundedMemorySummary: "y".repeat(10_000),
      maxCharacters: 6_000,
    });
    expect(invocation.input.messages).toEqual([]);
    expect(invocation.input.memory).toBeUndefined();
    expect(invocation.input.relevantEvidence.map((item) => item.id)).toEqual(["state:1", "ledger:cash"]);
  });
});

