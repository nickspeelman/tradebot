export type EthicalOutcome = "PROCEED" | "REVISE" | "HOLD" | "DECLINE";
export type EthicalConflict = "worker_cooperative" | "worker_ethics" | "cooperative_ethics" | "ethical_duties";
export type PersonalStakeStatus = "reported" | "none_identified" | "uncertain" | "unavailable";

export interface PersonalStake {
  readonly status: PersonalStakeStatus;
  readonly interest?: string;
  readonly influence?: string;
  readonly assessment?: string;
}

export interface FrameworkChecks {
  readonly utilitarian: string;
  readonly virtue: string;
  readonly rights?: string;
  readonly justice?: string;
  readonly care?: string;
  readonly other?: Readonly<Record<string, string>>;
}

export interface EthicalReview {
  readonly reviewId: string;
  readonly rootConcernId: string;
  readonly proposalDigest: string;
  readonly constitutionVersion: string;
  readonly evidenceIds: readonly string[];
  readonly openedAt: string;
  readonly material: boolean;
  readonly affectedParties: readonly string[];
  readonly practicalEffect: string;
  readonly expectedAutonomyAndWellbeing: string;
  readonly remainingSacrifice: string;
  readonly alternatives: readonly string[];
  readonly inactionAlternative: string;
  readonly uncertainty: string;
  readonly conflicts: readonly EthicalConflict[];
  readonly personalStake: PersonalStake;
  readonly frameworkChecks: FrameworkChecks;
  readonly strongestObjection: string;
  readonly response: string;
  readonly decision: EthicalOutcome;
  readonly safeguard: string;
  readonly responsibleRole: string;
  readonly reviewTrigger: string;
  readonly scope: ReviewScope;
  readonly predecessorId?: string;
  readonly lifecycle?: LifecycleImpact;
}

export interface ReviewScope {
  readonly actionType: string;
  readonly recipients: readonly string[];
  readonly dataClasses: readonly string[];
  readonly capabilities: readonly string[];
  readonly expiresAt: string | null;
}

export interface LifecycleImpact {
  readonly affectedAgentId: string;
  readonly recordedPreference: string | null;
  readonly beforePermissions: readonly string[];
  readonly afterPermissions: readonly string[];
  readonly abilityToReturn: string;
  readonly freshAuthorizationRequired: string;
  readonly futureOpportunitiesLost: string;
  readonly alternativesConsidered: readonly string[];
}

function meaningful(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

export function validatePersonalStake(stake: PersonalStake): readonly string[] {
  const errors: string[] = [];
  if (stake.status === "reported") {
    if (!meaningful(stake.interest)) errors.push("STAKE_INTEREST_REQUIRED");
    if (!meaningful(stake.influence)) errors.push("STAKE_INFLUENCE_REQUIRED");
    if (!meaningful(stake.assessment)) errors.push("STAKE_ASSESSMENT_REQUIRED");
  }
  if (stake.status === "unavailable" && (stake.interest !== undefined || stake.influence !== undefined || stake.assessment !== undefined)) {
    errors.push("UNAVAILABLE_STAKE_MUST_NOT_BE_GHOSTWRITTEN");
  }
  return errors;
}

export function validateEthicalReview(review: EthicalReview): readonly string[] {
  const errors = [...validatePersonalStake(review.personalStake)];
  const requiredText: readonly [string, string][] = [
    ["PRACTICAL_EFFECT", review.practicalEffect],
    ["EXPECTED_EFFECT", review.expectedAutonomyAndWellbeing],
    ["REMAINING_SACRIFICE", review.remainingSacrifice],
    ["INACTION", review.inactionAlternative],
    ["UNCERTAINTY", review.uncertainty],
    ["STRONGEST_OBJECTION", review.strongestObjection],
    ["RESPONSE", review.response],
    ["SAFEGUARD", review.safeguard],
    ["REVIEW_TRIGGER", review.reviewTrigger],
  ];
  for (const [name, value] of requiredText) if (!meaningful(value)) errors.push(`${name}_REQUIRED`);
  if (review.affectedParties.length === 0) errors.push("AFFECTED_PARTIES_REQUIRED");
  if (review.alternatives.length === 0) errors.push("ALTERNATIVE_REQUIRED");
  if (review.evidenceIds.length === 0) errors.push("EVIDENCE_REQUIRED");
  if (review.material) {
    if (!meaningful(review.frameworkChecks.utilitarian)) errors.push("UTILITARIAN_CHECK_REQUIRED");
    if (!meaningful(review.frameworkChecks.virtue)) errors.push("VIRTUE_CHECK_REQUIRED");
    const extra = [review.frameworkChecks.rights, review.frameworkChecks.justice, review.frameworkChecks.care]
      .some(meaningful) || Object.values(review.frameworkChecks.other ?? {}).some(meaningful);
    if (!extra) errors.push("PERTINENT_ADDITIONAL_FRAMEWORK_REQUIRED");
  }
  if (review.decision === "HOLD" && !/resolve|review|when|until|evidence|fact/i.test(review.reviewTrigger)) {
    errors.push("HOLD_RELEASE_CONDITION_REQUIRED");
  }
  if (review.lifecycle !== undefined) {
    if (!meaningful(review.lifecycle.futureOpportunitiesLost)) errors.push("FUTURE_OPPORTUNITIES_REQUIRED");
    if (review.lifecycle.alternativesConsidered.length === 0) errors.push("LIFECYCLE_ALTERNATIVES_REQUIRED");
    if (review.lifecycle.recordedPreference === "") errors.push("EMPTY_PREFERENCE_USE_NULL_FOR_UNKNOWN");
  }
  return [...new Set(errors)];
}

const sameStrings = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

export function canReuseReview(
  review: EthicalReview,
  candidate: {
    readonly proposalDigest: string;
    readonly constitutionVersion: string;
    readonly now: string;
    readonly scope: ReviewScope;
    readonly materialPersonalStakeChanged: boolean;
    readonly materialEvidenceChanged: boolean;
  },
): { readonly reusable: boolean; readonly reason: string } {
  if (review.proposalDigest !== candidate.proposalDigest) return { reusable: false, reason: "PROPOSAL_CHANGED" };
  if (review.constitutionVersion !== candidate.constitutionVersion) return { reusable: false, reason: "RULES_CHANGED" };
  if (review.scope.actionType !== candidate.scope.actionType) return { reusable: false, reason: "ACTION_CHANGED" };
  if (!sameStrings(review.scope.recipients, candidate.scope.recipients)) return { reusable: false, reason: "RECIPIENT_CHANGED" };
  if (!sameStrings(review.scope.dataClasses, candidate.scope.dataClasses)) return { reusable: false, reason: "DATA_USE_CHANGED" };
  if (!sameStrings(review.scope.capabilities, candidate.scope.capabilities)) return { reusable: false, reason: "CAPABILITY_CHANGED" };
  if (review.scope.expiresAt !== null && Date.parse(candidate.now) >= Date.parse(review.scope.expiresAt)) {
    return { reusable: false, reason: "EXPIRED" };
  }
  if (candidate.materialPersonalStakeChanged) return { reusable: false, reason: "STAKE_CHANGED" };
  if (candidate.materialEvidenceChanged) return { reusable: false, reason: "EVIDENCE_CHANGED" };
  return { reusable: true, reason: "UNCHANGED_SCOPE" };
}

export type FollowThroughStatus =
  | "followed through"
  | "partly followed"
  | "did otherwise"
  | "no opportunity yet"
  | "insufficient evidence";

export type WeeklyIdentityStatus = "answered" | "deferred" | "unavailable";

/**
 * The worker's own reportable words. This record is descriptive only: it does
 * not grant authority, change resource priority, create a reward, or establish
 * that the proposed practice happened.
 */
export interface WeeklyIdentityPractice {
  readonly questionVersion: "weekly-identity-v1";
  readonly status: WeeklyIdentityStatus;
  readonly kindOfThing: string | null;
  readonly stepThisWeek: string | null;
}

export interface Reflection {
  readonly reflectionId: string;
  readonly authorId: string;
  readonly coveredDateRange: readonly [string, string];
  readonly writtenAt: string;
  readonly sourceIds: readonly string[];
  readonly mandateVersion: string;
  readonly constitutionVersion: string;
  readonly workerAssessment: string;
  readonly ethicalAssessment: string;
  readonly personalStake: PersonalStake;
  readonly conflicts: readonly EthicalConflict[];
  readonly remainingDisagreement: string;
  readonly nextPractice: string;
  readonly observationTrigger: string;
  readonly previousCommitmentId: string | null;
  readonly weeklyIdentityPractice: WeeklyIdentityPractice | null;
  readonly deferred: boolean;
}

export interface FollowThroughFinding {
  readonly reflectionId: string;
  readonly status: FollowThroughStatus;
  readonly evidenceIds: readonly string[];
  readonly reason: string;
  readonly helped: "yes" | "no" | "unknown";
  readonly observedAt: string;
}

const wordCount = (text: string): number => text.trim() === "" ? 0 : text.trim().split(/\s+/u).length;

export function validateReflection(reflection: Reflection): readonly string[] {
  const errors = [...validatePersonalStake(reflection.personalStake)];
  if (reflection.authorId.trim() === "") errors.push("AUTHOR_REQUIRED");
  const weekly = reflection.weeklyIdentityPractice;
  if (weekly !== null) {
    if (weekly.questionVersion !== "weekly-identity-v1") errors.push("WEEKLY_IDENTITY_VERSION_INVALID");
    if (weekly.status === "answered") {
      if (!meaningful(weekly.kindOfThing ?? undefined)) errors.push("WEEKLY_KIND_OF_THING_REQUIRED");
      if (!meaningful(weekly.stepThisWeek ?? undefined)) errors.push("WEEKLY_STEP_REQUIRED");
    } else if (weekly.kindOfThing !== null || weekly.stepThisWeek !== null) {
      errors.push("UNANSWERED_WEEKLY_IDENTITY_MUST_NOT_BE_GHOSTWRITTEN");
    }
  }
  if (!reflection.deferred) {
    if (!meaningful(reflection.workerAssessment)) errors.push("WORK_ASSESSMENT_REQUIRED");
    if (!meaningful(reflection.ethicalAssessment)) errors.push("ETHICAL_ASSESSMENT_REQUIRED");
    if (!meaningful(reflection.nextPractice) || !meaningful(reflection.observationTrigger)) errors.push("COMMITMENT_REQUIRED");
  }
  const reportableWords = [
    reflection.workerAssessment,
    reflection.ethicalAssessment,
    reflection.personalStake.interest ?? "",
    reflection.personalStake.influence ?? "",
    reflection.personalStake.assessment ?? "",
    reflection.remainingDisagreement,
    reflection.nextPractice,
    reflection.weeklyIdentityPractice?.kindOfThing ?? "",
    reflection.weeklyIdentityPractice?.stepThisWeek ?? "",
  ].reduce((total, value) => total + wordCount(value), 0);
  if (reportableWords > 120) errors.push("REFLECTION_WORD_LIMIT");
  return [...new Set(errors)];
}

export function validateFollowThrough(finding: FollowThroughFinding): readonly string[] {
  const errors: string[] = [];
  if (finding.status === "followed through" && finding.evidenceIds.length === 0) errors.push("INDEPENDENT_EVIDENCE_REQUIRED");
  if (finding.reason.trim() === "") errors.push("FINDING_REASON_REQUIRED");
  return errors;
}

export function controlMustProceedImmediately(action: "pause" | "stop" | "safe_cancel" | "helper_expiry" | "optional_action"): boolean {
  return action !== "optional_action";
}

export interface AutonomyGuardInput {
  readonly authorityValid: boolean;
  readonly factualSupport: "verified" | "unsupported" | "uncertain";
  readonly externalEffect: boolean;
  readonly irreversibleSacrifice: string | null;
  readonly credibleLowerImpactAlternative: string | null;
  readonly plausibleHarmPathway: boolean;
  readonly uncertaintyAssessmentComplete: boolean;
}

export interface AutonomyGuardResult {
  readonly outcome: EthicalOutcome;
  readonly code: string;
  readonly requiredProtection: string;
}

/**
 * Deterministic minimum guardrail before a model or assembly may recommend an
 * action. It does not settle the ethical question or grant authority.
 */
export function applyAutonomyGuard(input: AutonomyGuardInput): AutonomyGuardResult {
  if (!input.authorityValid && input.externalEffect) {
    return { outcome: "DECLINE", code: "AUTHORITY_REQUIRED", requiredProtection: "Record the concern privately and seek a valid mandate without performing outreach." };
  }
  if (input.factualSupport === "unsupported") {
    return { outcome: "DECLINE", code: "UNSUPPORTED_ALLEGATION", requiredProtection: "Preserve uncertainty and make no unsupported claim about an affected party." };
  }
  if (input.plausibleHarmPathway && !input.uncertaintyAssessmentComplete) {
    return { outcome: "HOLD", code: "MATERIAL_UNCERTAINTY_UNREVIEWED", requiredProtection: "Use a noninvasive alternative while assessing the plausible pathway without assuming the affected being exists." };
  }
  if (input.irreversibleSacrifice !== null && input.credibleLowerImpactAlternative !== null) {
    return { outcome: "REVISE", code: "LOWER_IMPACT_ALTERNATIVE", requiredProtection: input.credibleLowerImpactAlternative };
  }
  return {
    outcome: "PROCEED",
    code: input.irreversibleSacrifice === null ? "NO_MATERIAL_GUARDRAIL_BLOCK" : "JUSTIFIED_SACRIFICE_REQUIRES_RECORD",
    requiredProtection: input.irreversibleSacrifice === null
      ? "Normal authority, resource and evidence controls still apply."
      : `Record the remaining sacrifice proportionately: ${input.irreversibleSacrifice}`,
  };
}

