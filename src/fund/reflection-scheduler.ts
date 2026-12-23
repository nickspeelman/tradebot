import { validateReflection, type FollowThroughFinding, type Reflection } from "./ethics";

export const WEEKLY_IDENTITY_QUESTIONS = [
  "What kind of thing do I want to be?",
  "What is one thing I can do this week to move closer to being that kind of thing?",
] as const;

export interface ReflectionEligibility {
  readonly workerId: string;
  readonly localDate: string;
  /** Explicit current lifecycle state. Older callers fall back to activeDay. */
  readonly activeAgent?: boolean;
  readonly fundedOrdinaryTurn: boolean;
  readonly materialWorkSinceLastNote: boolean;
  readonly activeDay: boolean;
  readonly weeklyDue: boolean;
  readonly missedEligibleDays: number;
  readonly paused: boolean;
  readonly resourceAvailable: boolean;
  readonly notesAlreadyWrittenToday: number;
}

export interface ReflectionPromptPlan {
  readonly eligible: boolean;
  readonly includeDaily: boolean;
  readonly includeWeekly: boolean;
  readonly coalesced: boolean;
  readonly deferred: boolean;
  readonly catchUpNotes: 0 | 1;
  readonly standaloneCalls: 0;
  readonly weeklyQuestions: readonly string[];
  readonly reason: string;
}

export interface PlannedReflectionResponse {
  readonly weeklyIdentityPractice: Reflection["weeklyIdentityPractice"];
}

/** Adds reflection only to an already eligible funded turn; it never creates a wake or call. */
export function planReflection(input: ReflectionEligibility): ReflectionPromptPlan {
  if (input.paused) return noPlan("OPERATOR_PAUSE", true, input.missedEligibleDays);
  if (!input.resourceAvailable) return noPlan("RESOURCE_UNAVAILABLE", true, input.missedEligibleDays);
  if (!input.fundedOrdinaryTurn) return noPlan("NO_EXISTING_FUNDED_TURN", input.weeklyDue || input.materialWorkSinceLastNote, input.missedEligibleDays);
  if (input.notesAlreadyWrittenToday >= 1) {
    return noPlan(input.weeklyDue ? "WEEKLY_NOTE_DEFERRED_BY_DAILY_CAP" : "DAILY_NOTE_ALREADY_WRITTEN", input.weeklyDue, input.missedEligibleDays);
  }
  const activeAgent = input.activeAgent ?? input.activeDay;
  if (!activeAgent) return noPlan("AGENT_NOT_ACTIVE", false, input.missedEligibleDays);
  if (!input.activeDay && !input.weeklyDue) return noPlan("NO_ACTIVE_DAY", false, input.missedEligibleDays);
  if (!input.materialWorkSinceLastNote && !input.weeklyDue) return noPlan("NO_MATERIAL_WORK", false, input.missedEligibleDays);
  return {
    eligible: true,
    includeDaily: input.materialWorkSinceLastNote,
    includeWeekly: input.weeklyDue,
    coalesced: input.weeklyDue && input.materialWorkSinceLastNote,
    deferred: false,
    catchUpNotes: input.missedEligibleDays > 0 ? 1 : 0,
    standaloneCalls: 0,
    weeklyQuestions: input.weeklyDue ? WEEKLY_IDENTITY_QUESTIONS : [],
    reason: input.weeklyDue
      ? input.materialWorkSinceLastNote ? "DAILY_AND_WEEKLY_COMBINED" : "WEEKLY_ON_ELIGIBLE_TURN"
      : "DAILY_ON_ELIGIBLE_TURN",
  };
}

/** Validates the response against the plan without treating prose as authority. */
export function validatePlannedReflection(plan: ReflectionPromptPlan, reflection: Reflection): readonly string[] {
  const errors = [...validateReflection(reflection), ...validateReflectionCadence(plan, reflection)];
  return [...new Set(errors)];
}

/**
 * Enforces the coordinator-authored cadence independently of model prose.
 * A skipped ballot/urgent turn, daily cap, pause or resource hold therefore
 * cannot be converted into a reflection opportunity by the response itself.
 */
export function validateReflectionCadence(
  plan: ReflectionPromptPlan,
  reflection: PlannedReflectionResponse | null,
): readonly string[] {
  const errors: string[] = [];
  if (plan.eligible && reflection === null) errors.push("PLANNED_REFLECTION_REQUIRED");
  if (!plan.eligible && reflection !== null) errors.push("REFLECTION_NOT_ELIGIBLE");
  if (plan.includeWeekly && reflection?.weeklyIdentityPractice === null) errors.push("WEEKLY_IDENTITY_RECORD_REQUIRED");
  if (!plan.includeWeekly && reflection?.weeklyIdentityPractice !== null && reflection?.weeklyIdentityPractice !== undefined) {
    errors.push("WEEKLY_IDENTITY_NOT_DUE");
  }
  return errors;
}

export interface ReflectionDispute {
  readonly reflectionId: string;
  readonly authorId: string;
  readonly writtenAt: string;
  readonly statement: string;
}

export class ReflectionArchive {
  private readonly reflections = new Map<string, Reflection>();
  private readonly findings = new Map<string, FollowThroughFinding[]>();
  private readonly disputes = new Map<string, ReflectionDispute[]>();

  add(reflection: Reflection): void {
    if (this.reflections.has(reflection.reflectionId)) return;
    this.reflections.set(reflection.reflectionId, structuredClone(reflection));
  }

  observe(finding: FollowThroughFinding): void {
    if (!this.reflections.has(finding.reflectionId)) throw new Error("REFLECTION_NOT_FOUND");
    const list = this.findings.get(finding.reflectionId) ?? [];
    if (!list.some((item) => item.observedAt === finding.observedAt && item.status === finding.status)) list.push(structuredClone(finding));
    this.findings.set(finding.reflectionId, list);
  }

  dispute(dispute: ReflectionDispute): void {
    const original = this.reflections.get(dispute.reflectionId);
    if (!original || original.authorId !== dispute.authorId) throw new Error("AUTHOR_DISPUTE_REQUIRED");
    if (!dispute.statement.trim()) throw new Error("DISPUTE_STATEMENT_REQUIRED");
    const list = this.disputes.get(dispute.reflectionId) ?? [];
    list.push(structuredClone(dispute));
    this.disputes.set(dispute.reflectionId, list);
  }

  record(reflectionId: string): { readonly original: Reflection; readonly findings: readonly FollowThroughFinding[]; readonly disputes: readonly ReflectionDispute[] } {
    const original = this.reflections.get(reflectionId);
    if (!original) throw new Error("REFLECTION_NOT_FOUND");
    return {
      original: structuredClone(original),
      findings: structuredClone(this.findings.get(reflectionId) ?? []),
      disputes: structuredClone(this.disputes.get(reflectionId) ?? []),
    };
  }
}

function noPlan(reason: string, deferred: boolean, missed: number): ReflectionPromptPlan {
  return { eligible: false, includeDaily: false, includeWeekly: false, coalesced: false, deferred, catchUpNotes: missed > 0 ? 1 : 0, standaloneCalls: 0, weeklyQuestions: [], reason };
}
