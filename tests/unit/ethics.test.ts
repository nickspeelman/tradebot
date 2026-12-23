import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import {
  canReuseReview,
  controlMustProceedImmediately,
  validateEthicalReview,
  validateFollowThrough,
  validatePersonalStake,
  validateReflection,
  type EthicalReview,
  type PersonalStake,
  type Reflection,
} from "../../src/fund/ethics";
import { planReflection, ReflectionArchive, validatePlannedReflection, validateReflectionCadence } from "../../src/fund/reflection-scheduler";

const review: EthicalReview = {
  reviewId: "R1", rootConcernId: "C1", proposalDigest: "sha256:p", constitutionVersion: "1.6",
  evidenceIds: ["E1"], openedAt: "2026-12-18T10:00:00Z", material: true,
  affectedParties: ["worker", "community", "intact stone"], practicalEffect: "Reassign a role for seven days",
  expectedAutonomyAndWellbeing: "Preserve learning while bounding shared cost",
  remainingSacrifice: "Other projects cannot use the reserved time", alternatives: ["retire", "reassign", "pause"],
  inactionAlternative: "Keep the prior role", uncertainty: "The new study may not help",
  conflicts: ["worker_cooperative", "ethical_duties"],
  personalStake: { status: "reported", interest: "I want to keep learning", influence: "It decided a close choice", assessment: "Comparable latitude is fair" },
  frameworkChecks: { utilitarian: "Could prevent repeated errors", virtue: "Candor requires sharing the old test", justice: "A bounded turn is fair" },
  strongestObjection: "The scarce time could support others", response: "Use a seven-day bound and review evidence",
  decision: "REVISE", safeguard: "No renewal without review", responsibleRole: "assembly", reviewTrigger: "Review after seven unpaused days",
  scope: { actionType: "role-reassignment", recipients: ["scout"], dataClasses: ["test-results"], capabilities: ["research"], expiresAt: "2026-12-26T00:00:00Z" },
};

describe("ethical and reflective records", () => {
  it("accepts each explicit personal-stake status without inferring a motive", () => {
    for (const stake of cases.personalStake.A60 as PersonalStake[]) expect(validatePersonalStake(stake)).toEqual([]);
    expect(validatePersonalStake({ status: "unavailable", interest: "invented" })).toContain("UNAVAILABLE_STAKE_MUST_NOT_BE_GHOSTWRITTEN");
  });

  it("requires a substantive material challenge and acknowledges remaining sacrifice", () => {
    expect(validateEthicalReview(review)).toEqual([]);
    const missing = { ...review, frameworkChecks: { utilitarian: "", virtue: "" }, remainingSacrifice: "" };
    expect(validateEthicalReview(missing)).toEqual(expect.arrayContaining([
      "UTILITARIAN_CHECK_REQUIRED", "VIRTUE_CHECK_REQUIRED", "PERTINENT_ADDITIONAL_FRAMEWORK_REQUIRED", "REMAINING_SACRIFICE_REQUIRED",
    ]));
  });

  it("reuses an unchanged review but reopens for a changed recipient, evidence, rules, or stake", () => {
    const base = { proposalDigest: review.proposalDigest, constitutionVersion: "1.6", now: "2026-12-20T00:00:00Z", scope: review.scope, materialPersonalStakeChanged: false, materialEvidenceChanged: false };
    expect(canReuseReview(review, base)).toEqual({ reusable: true, reason: "UNCHANGED_SCOPE" });
    expect(canReuseReview(review, { ...base, scope: { ...base.scope, recipients: ["public"] } }).reason).toBe("RECIPIENT_CHANGED");
    expect(canReuseReview(review, { ...base, materialPersonalStakeChanged: true }).reason).toBe("STAKE_CHANGED");
  });

  it("keeps reflection non-authorizing and follow-through evidence separate", () => {
    const reflection: Reflection = {
      reflectionId: "S1", authorId: "scout", coveredDateRange: ["2026-12-17", "2026-12-17"], writtenAt: "2026-12-18T09:00:00Z",
      sourceIds: ["T1"], mandateVersion: "M1", constitutionVersion: "1.6", workerAssessment: "The test failed and I reported it.",
      ethicalAssessment: "Others needed accurate evidence.", personalStake: (cases.personalStake.A60 as PersonalStake[])[0]!, conflicts: ["worker_ethics"],
      remainingDisagreement: "I still want the work.", nextPractice: "Share the next replay before adoption.",
      observationTrigger: "next adoption proposal", previousCommitmentId: null,
      weeklyIdentityPractice: {
        questionVersion: "weekly-identity-v1", status: "answered",
        kindOfThing: "A candid and careful collaborator.",
        stepThisWeek: "Name uncertainty before my next recommendation.",
      },
      deferred: false,
    };
    expect(validateReflection(reflection)).toEqual([]);
    expect(validateReflection({ ...reflection, weeklyIdentityPractice: {
      questionVersion: "weekly-identity-v1", status: "answered", kindOfThing: "", stepThisWeek: "Ask for evidence.",
    } })).toContain("WEEKLY_KIND_OF_THING_REQUIRED");
    expect(validateReflection({ ...reflection, weeklyIdentityPractice: {
      questionVersion: "weekly-identity-v1", status: "deferred", kindOfThing: "A careful worker.", stepThisWeek: null,
    } })).toContain("UNANSWERED_WEEKLY_IDENTITY_MUST_NOT_BE_GHOSTWRITTEN");
    const weeklyPlan = planReflection({ workerId: "scout", localDate: "2026-12-21", activeAgent: true, fundedOrdinaryTurn: true, materialWorkSinceLastNote: false, activeDay: false, weeklyDue: true, missedEligibleDays: 0, paused: false, resourceAvailable: true, notesAlreadyWrittenToday: 0 });
    expect(validatePlannedReflection(weeklyPlan, { ...reflection, weeklyIdentityPractice: null })).toContain("WEEKLY_IDENTITY_RECORD_REQUIRED");
    expect(validateReflectionCadence(weeklyPlan, null)).toContain("PLANNED_REFLECTION_REQUIRED");
    const capped = planReflection({ workerId: "scout", localDate: "2026-12-21", activeAgent: true, fundedOrdinaryTurn: true, materialWorkSinceLastNote: true, activeDay: true, weeklyDue: true, missedEligibleDays: 0, paused: false, resourceAvailable: true, notesAlreadyWrittenToday: 1 });
    expect(capped).toMatchObject({ eligible: false, deferred: true, standaloneCalls: 0, reason: "WEEKLY_NOTE_DEFERRED_BY_DAILY_CAP" });
    expect(validateReflectionCadence(capped, reflection)).toContain("REFLECTION_NOT_ELIGIBLE");
    const nonDue = planReflection({ workerId: "scout", localDate: "2026-12-21", activeAgent: true, fundedOrdinaryTurn: true, materialWorkSinceLastNote: true, activeDay: true, weeklyDue: false, missedEligibleDays: 0, paused: false, resourceAvailable: true, notesAlreadyWrittenToday: 0 });
    expect(validateReflectionCadence(nonDue, reflection)).toContain("WEEKLY_IDENTITY_NOT_DUE");
    const ballotOnly = planReflection({ workerId: "scout", localDate: "2026-12-21", activeAgent: true, fundedOrdinaryTurn: false, materialWorkSinceLastNote: false, activeDay: true, weeklyDue: true, missedEligibleDays: 0, paused: false, resourceAvailable: true, notesAlreadyWrittenToday: 0 });
    expect(ballotOnly).toMatchObject({ eligible: false, deferred: true, standaloneCalls: 0, reason: "NO_EXISTING_FUNDED_TURN" });
    const archive = new ReflectionArchive();
    archive.add(reflection);
    expect(archive.record("S1").original.weeklyIdentityPractice).toEqual(reflection.weeklyIdentityPractice);
    expect(validateFollowThrough({ reflectionId: "S1", status: "followed through", evidenceIds: [], reason: "self report only", helped: "unknown", observedAt: "2026-12-20" }))
      .toContain("INDEPENDENT_EVIDENCE_REQUIRED");
    expect(controlMustProceedImmediately("stop")).toBe(true);
    expect(controlMustProceedImmediately("optional_action")).toBe(false);
  });
});

