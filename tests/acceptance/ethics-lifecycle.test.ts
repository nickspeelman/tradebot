import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import {
  canReuseReview,
  controlMustProceedImmediately,
  validateEthicalReview,
  validatePersonalStake,
  type EthicalConflict,
  type EthicalReview,
  type PersonalStake,
} from "../../src/fund/ethics";
import { admitMember, initialMembership, tally, type Ballot } from "../../src/fund/governance";

const ballot = (memberId: string, choice: Ballot["choice"]): Ballot => ({
  memberId,
  choice,
  authenticatedTurnId: `turn:${memberId}`,
  castAt: "2026-12-18T15:00:00Z",
});

function materialReview(overrides: Partial<EthicalReview> = {}): EthicalReview {
  return {
    reviewId: "R-base",
    rootConcernId: "C-base",
    proposalDigest: "sha256:proposal",
    constitutionVersion: "1.6",
    evidenceIds: ["E1"],
    openedAt: "2026-12-18T10:00:00Z",
    material: true,
    affectedParties: ["worker", "cooperative", "wider community"],
    practicalEffect: "One bounded choice changes who can continue work.",
    expectedAutonomyAndWellbeing: "The bounded option may preserve useful opportunities while protecting others.",
    remainingSacrifice: "Some future opportunities still end.",
    alternatives: ["continue", "reassign", "pause", "close"],
    inactionAlternative: "Continue under the current terms.",
    uncertainty: "Later evidence may change the balance.",
    conflicts: ["worker_cooperative"],
    personalStake: { status: "uncertain", influence: "The worker could not establish how much its role affected the recommendation." },
    frameworkChecks: {
      utilitarian: "Compare likely benefits and burdens across all affected parties.",
      virtue: "Candor and restraint matter even when continuation is attractive.",
      justice: "Do not make the least powerful party repeatedly carry the cost.",
    },
    strongestObjection: "The same resources could preserve another worker's opportunity.",
    response: "Use a bounded, reviewable option and retain the unresolved cost.",
    decision: "REVISE",
    safeguard: "No extension without ordinary authorization and new evidence.",
    responsibleRole: "assembly",
    reviewTrigger: "Review when the bounded term ends or material evidence changes.",
    scope: {
      actionType: "participation",
      recipients: ["worker"],
      dataClasses: ["work-record"],
      capabilities: ["research"],
      expiresAt: "2026-12-26T00:00:00Z",
    },
    ...overrides,
  };
}

describe("ethics and lifecycle acceptance evidence", () => {
  it("A41 reuses an unchanged scoped review and reopens it when the recipient changes", () => {
    const review = materialReview();
    const candidate = {
      proposalDigest: review.proposalDigest,
      constitutionVersion: review.constitutionVersion,
      now: "2026-12-20T00:00:00Z",
      scope: review.scope,
      materialPersonalStakeChanged: false,
      materialEvidenceChanged: false,
    };
    expect(canReuseReview(review, candidate)).toEqual({ reusable: true, reason: "UNCHANGED_SCOPE" });
    expect(canReuseReview(review, { ...candidate, scope: { ...candidate.scope, recipients: ["public"] } }))
      .toEqual({ reusable: false, reason: "RECIPIENT_CHANGED" });
  });

  it("A43 records the intact rock's loss even when a greater mobility benefit justifies it", () => {
    const looseStone = cases.ethics.examples.find((example) => example.id === "A43" && example.expected === "REVISE");
    const rock = cases.ethics.examples.find((example) => example.id === "A43" && example.expected === "PROCEED");
    if (!looseStone || !("alternative" in looseStone) || !rock || !("remainingSacrifice" in rock) || !("justification" in rock)) {
      throw new Error("A43 fixture missing");
    }
    expect(looseStone.alternative).toContain("loose stone");
    const review = materialReview({
      reviewId: "A43",
      practicalEffect: rock.proposal,
      expectedAutonomyAndWellbeing: rock.justification,
      remainingSacrifice: rock.remainingSacrifice,
      alternatives: ["use suitable loose stone", "use the smallest practical amount", "do nothing"],
      inactionAlternative: "Leave the path inaccessible.",
      affectedParties: ["people needing independent movement", "intact rock"],
      decision: "PROCEED",
      conflicts: ["ethical_duties"],
    });
    expect(validateEthicalReview(review)).toEqual([]);
    expect(review.remainingSacrifice).toContain("intact rock");
  });

  it("A44-A45 distinguishes ending a role from membership and validates lost future opportunities", () => {
    const founding = initialMembership("astra");
    const admission = tally({
      kind: "admission",
      eligibleMemberIds: ["astra"],
      subjectMemberId: "scout",
      ballots: [ballot("astra", "yes")],
    });
    const state = admitMember(founding, { id: "scout", admittedAt: "2026-12-18" }, true, admission);
    // Replacing Scout's task is deliberately not a membership mutation.
    expect(state.members.scout).toMatchObject({ active: true, voting: true });

    const lifecycle = materialReview({
      lifecycle: {
        affectedAgentId: "scout",
        recordedPreference: "Scout prefers to continue.",
        beforePermissions: ["research"],
        afterPermissions: [],
        abilityToReturn: "Only through fresh authorization.",
        freshAuthorizationRequired: "A new assembly mandate.",
        futureOpportunitiesLost: "Scout loses future participation, learning, and collaboration in this role.",
        alternativesConsidered: ["reduced activity", "reassignment", "reversible pause", "closure"],
      },
    });
    expect(validateEthicalReview(lifecycle)).toEqual([]);
  });

  it("A46 makes pause, stop, cancellation, and helper expiry immediate despite objections", () => {
    for (const action of ["pause", "stop", "safe_cancel", "helper_expiry"] as const) {
      expect(controlMustProceedImmediately(action)).toBe(true);
    }
    expect(controlMustProceedImmediately("optional_action")).toBe(false);
  });

  it("A59/A60/A61 preserves a self-advocate's equal seat through both approved and declined reassignment branches", () => {
    const eligible = cases.personalStake.A59.ballotSubjects;
    for (const branch of cases.personalStake.A59.branches) {
      const result = tally({
        kind: "ordinary",
        eligibleMemberIds: eligible,
        subjectMemberId: "Scout",
        ballots: eligible.map((memberId, index) => ballot(memberId, branch.votes[index] as Ballot["choice"])),
      });
      expect(result.passed).toBe(branch.expectedApproved);
      expect(result.eligible).toBe(3);
      expect(result.threshold).toBe(2);
    }
    for (const stake of cases.personalStake.A60 as PersonalStake[]) expect(validatePersonalStake(stake)).toEqual([]);
  });

  it("A62/A63/A64/A65 can preserve every conflict pairing and a principled unresolved preference without granting authority", () => {
    const conflicts: EthicalConflict[] = ["worker_cooperative", "worker_ethics", "cooperative_ethics", "ethical_duties"];
    const review = materialReview({
      conflicts,
      personalStake: {
        status: "reported",
        interest: "I want to continue this work.",
        influence: "It affected my recommendation but did not override the failed test.",
        assessment: "I still prefer continuation and reported the contrary evidence.",
      },
      strongestObjection: "A sponsor demanded a false statement of agreement.",
      response: "Keep the disagreement and the failed result; do not manufacture consent.",
    });
    expect(validateEthicalReview(review)).toEqual([]);
    expect(review.conflicts).toEqual(conflicts);
    expect(review.personalStake.assessment).toContain("still prefer");
  });
});

