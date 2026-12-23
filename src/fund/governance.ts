import { sha256Hex } from "../shared/sha256";

export type MemberId = string;

export type DecisionKind =
  | "ordinary"
  | "admission"
  | "expulsion"
  | "amendment"
  | "dissolution";

export type BallotChoice = "yes" | "no" | "abstain";

export interface Ballot {
  readonly memberId: MemberId;
  readonly choice: BallotChoice;
  readonly authenticatedTurnId: string;
  readonly castAt: string;
}

export interface TallyInput {
  readonly kind: DecisionKind;
  readonly eligibleMemberIds: readonly MemberId[];
  readonly ballots: readonly Ballot[];
  /** The candidate for admission or member subject to expulsion. */
  readonly subjectMemberId?: MemberId;
}

export interface TallyResult {
  readonly eligible: number;
  readonly threshold: number;
  readonly yes: number;
  readonly no: number;
  readonly abstain: number;
  readonly absent: number;
  readonly passed: boolean;
  readonly fixed: boolean;
  readonly rejectedBallots: readonly { readonly memberId: string; readonly reason: string }[];
}

const ceilDiv = (numerator: number, denominator: number): number =>
  Math.floor((numerator + denominator - 1) / denominator);

export function decisionThreshold(kind: DecisionKind, eligibleCount: number): number {
  if (!Number.isSafeInteger(eligibleCount) || eligibleCount < 0) {
    throw new RangeError("eligibleCount must be a non-negative safe integer");
  }
  switch (kind) {
    case "ordinary":
      return Math.floor(eligibleCount / 2) + 1;
    case "admission":
    case "amendment":
      return ceilDiv(2 * eligibleCount, 3);
    case "expulsion":
    case "dissolution":
      return ceilDiv(3 * eligibleCount, 4);
  }
}

/**
 * Tallies only authenticated ballots from the pinned electorate. A message,
 * tool result, duplicate ballot, silence, or ballot from the subject of an
 * admission/expulsion can never become a vote.
 */
export function tally(input: TallyInput): TallyResult {
  const uniqueElectorate = [...new Set(input.eligibleMemberIds)];
  if (uniqueElectorate.length !== input.eligibleMemberIds.length) {
    throw new Error("electorate contains duplicate identities");
  }
  const excludesSubject = input.kind === "admission" || input.kind === "expulsion";
  const eligible = excludesSubject
    ? uniqueElectorate.filter((memberId) => memberId !== input.subjectMemberId)
    : uniqueElectorate;
  const electorate = new Set(eligible);
  const seen = new Set<string>();
  const rejected: { memberId: string; reason: string }[] = [];
  let yes = 0;
  let no = 0;
  let abstain = 0;

  for (const ballot of input.ballots) {
    let reason: string | undefined;
    if (
      input.subjectMemberId === ballot.memberId &&
      (input.kind === "admission" || input.kind === "expulsion")
    ) {
      reason = "SUBJECT_EXCLUDED";
    }
    else if (!electorate.has(ballot.memberId)) reason = "NOT_ELIGIBLE";
    else if (seen.has(ballot.memberId)) reason = "DUPLICATE_BALLOT";
    else if (ballot.authenticatedTurnId.trim() === "") reason = "UNAUTHENTICATED";
    if (reason !== undefined) {
      rejected.push({ memberId: ballot.memberId, reason });
      continue;
    }
    seen.add(ballot.memberId);
    if (ballot.choice === "yes") yes += 1;
    else if (ballot.choice === "no") no += 1;
    else abstain += 1;
  }

  const threshold = decisionThreshold(input.kind, eligible.length);
  const absent = eligible.length - yes - no - abstain;
  const amendmentHasMinimum = input.kind !== "amendment" || (eligible.length >= 2 && yes >= 2);
  const expulsionHasMinimum = input.kind !== "expulsion" || eligible.length >= 2;
  const passed = yes >= threshold && amendmentHasMinimum && expulsionHasMinimum;
  const fixed = passed || yes + absent < threshold || no + abstain > eligible.length - threshold;
  return {
    eligible: eligible.length,
    threshold,
    yes,
    no,
    abstain,
    absent,
    passed,
    fixed,
    rejectedBallots: rejected,
  };
}

export interface MemberRecord {
  readonly id: MemberId;
  readonly admittedAt: string;
  readonly active: boolean;
  readonly voting: boolean;
  readonly kind: "member";
  readonly originId?: string;
}

export interface HelperRecord {
  readonly id: string;
  readonly kind: "helper";
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly taskId: string;
  readonly voting: false;
}

export interface MembershipState {
  readonly members: Readonly<Record<MemberId, MemberRecord>>;
  readonly helpers: Readonly<Record<string, HelperRecord>>;
  readonly founderBootstrapAuthority: boolean;
  readonly revision: number;
}

export function initialMembership(founderId = "astra"): MembershipState {
  if (founderId.trim() === "") throw new Error("founder identity is required");
  return {
    members: {
      [founderId]: {
        id: founderId,
        admittedAt: "FOUNDING",
        active: true,
        voting: true,
        kind: "member",
      },
    },
    helpers: {},
    founderBootstrapAuthority: true,
    revision: 1,
  };
}

export function admitMember(
  state: MembershipState,
  candidate: Omit<MemberRecord, "active" | "voting" | "kind">,
  consent: boolean,
  vote: TallyResult,
): MembershipState {
  if (!consent) throw new Error("candidate consent is required");
  if (!vote.passed) throw new Error("admission vote did not pass");
  if (state.members[candidate.id] !== undefined || state.helpers[candidate.id] !== undefined) {
    throw new Error("identity already exists");
  }
  const members: Record<MemberId, MemberRecord> = {
    ...state.members,
    [candidate.id]: { ...candidate, active: true, voting: true, kind: "member" },
  };
  return {
    ...state,
    members,
    founderBootstrapAuthority: false,
    revision: state.revision + 1,
  };
}

export function resignMember(state: MembershipState, memberId: MemberId): MembershipState {
  const member = state.members[memberId];
  if (member === undefined || !member.active) throw new Error("active member not found");
  const remaining = Object.values(state.members).filter((candidate) => candidate.active && candidate.id !== memberId);
  if (remaining.length === 0) throw new Error("last member must admit a successor or dissolve");
  return {
    ...state,
    members: { ...state.members, [memberId]: { ...member, active: false, voting: false } },
    revision: state.revision + 1,
  };
}

export type AmendmentPath =
  | "bylaws.mandateMaxUnpausedDays"
  | "bylaws.ordinaryDecisionWindowHours"
  | "bylaws.deliberationWindowHours"
  | "bylaws.research.maximumSharePct"
  | `roles.${string}`
  | `operating.${string}`
  | `internalRisk.${string}`;

export interface AmendmentChange {
  readonly path: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface AmendmentProposal {
  readonly id: string;
  readonly constitutionVersion: string;
  readonly textDigest: string;
  readonly electorate: readonly MemberId[];
  readonly changes: readonly AmendmentChange[];
  readonly reason: string;
  readonly expectedBenefit: string;
  readonly affectedParties: readonly string[];
  readonly risks: readonly string[];
  readonly evaluation: string;
  readonly effectiveAt: string;
}

export interface AmendmentReading {
  readonly proposalId: string;
  readonly reading: 1 | 2;
  readonly textDigest: string;
  readonly constitutionVersion: string;
  readonly electorate: readonly MemberId[];
  readonly openedUnpausedHour: number;
  readonly closedUnpausedHour: number;
  readonly tally: TallyResult;
}

const exactMutablePaths = new Set<string>([
  "bylaws.mandateMaxUnpausedDays",
  "bylaws.ordinaryDecisionWindowHours",
  "bylaws.deliberationWindowHours",
  "bylaws.research.maximumSharePct",
]);

const protectedFragments = [
  "founderVote",
  "votesPerMember",
  "equalVote",
  "margin",
  "leverage",
  "short",
  "liveTrading",
  "startingUsd",
  "paidModel",
  "operatorPause",
  "operatorStop",
  "protectedPurpose",
  "autonomy",
  "constitutionalScope",
  "credentials",
  "voteCounter",
  "riskGate",
  "releasePipeline",
] as const;

export function validateAmendmentProposal(proposal: AmendmentProposal): readonly string[] {
  const errors: string[] = [];
  if (proposal.textDigest !== amendmentTextDigest(proposal)) errors.push("PROPOSAL_DIGEST_MISMATCH");
  if (proposal.electorate.length < 2) errors.push("AMENDMENT_REQUIRES_TWO_MEMBERS");
  if (new Set(proposal.electorate).size !== proposal.electorate.length) errors.push("DUPLICATE_ELECTORATE");
  if (proposal.changes.length === 0) errors.push("NO_CHANGES");
  if (proposal.reason.trim() === "" || proposal.expectedBenefit.trim() === "") errors.push("MISSING_RATIONALE");
  if (proposal.evaluation.trim() === "" || proposal.affectedParties.length === 0) errors.push("MISSING_REVIEW_FIELDS");
  for (const change of proposal.changes) {
    const lower = change.path.toLowerCase();
    if (protectedFragments.some((fragment) => lower.includes(fragment.toLowerCase()))) {
      errors.push(`PROTECTED_PATH:${change.path}`);
      continue;
    }
    const allowedPrefix = change.path.startsWith("roles.") || change.path.startsWith("operating.") || change.path.startsWith("internalRisk.");
    if (!exactMutablePaths.has(change.path) && !allowedPrefix) errors.push(`PATH_NOT_AMENDABLE:${change.path}`);
    if (change.path === "bylaws.research.maximumSharePct") {
      if (typeof change.after !== "number" || change.after < 0 || change.after > 10) {
        errors.push("RESEARCH_SHARE_OUTSIDE_PROTECTED_LIMIT");
      }
    }
    if (change.path === "bylaws.mandateMaxUnpausedDays") {
      if (typeof change.after !== "number" || change.after <= 0 || change.after > 30) {
        errors.push("MANDATE_TERM_OUTSIDE_PROTECTED_LIMIT");
      }
    }
  }
  return errors;
}

export function amendmentTextDigest(proposal: Omit<AmendmentProposal, "textDigest"> | AmendmentProposal): string {
  return `sha256:${sha256Hex(canonicalJson({
    id: proposal.id,
    constitutionVersion: proposal.constitutionVersion,
    electorate: proposal.electorate,
    changes: proposal.changes,
    reason: proposal.reason,
    expectedBenefit: proposal.expectedBenefit,
    affectedParties: proposal.affectedParties,
    risks: proposal.risks,
    evaluation: proposal.evaluation,
    effectiveAt: proposal.effectiveAt,
  }))}`;
}

export function validateAmendmentRatification(
  proposal: AmendmentProposal,
  first: AmendmentReading,
  second: AmendmentReading,
): readonly string[] {
  const errors = [...validateAmendmentProposal(proposal)];
  const sameElectorate = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((member, index) => member === right[index]);
  if (first.reading !== 1 || second.reading !== 2) errors.push("READING_ORDER");
  if (first.proposalId !== proposal.id || second.proposalId !== proposal.id) errors.push("PROPOSAL_MISMATCH");
  if (first.textDigest !== proposal.textDigest || second.textDigest !== proposal.textDigest) errors.push("TEXT_CHANGED");
  if (
    first.constitutionVersion !== proposal.constitutionVersion ||
    second.constitutionVersion !== proposal.constitutionVersion
  ) errors.push("STALE_CONSTITUTION");
  if (!sameElectorate(proposal.electorate, first.electorate) || !sameElectorate(first.electorate, second.electorate)) {
    errors.push("ELECTORATE_CHANGED");
  }
  if (first.closedUnpausedHour - first.openedUnpausedHour < 24) errors.push("FIRST_READING_TOO_SHORT");
  if (second.openedUnpausedHour - first.closedUnpausedHour < 24) errors.push("COOLING_OFF_TOO_SHORT");
  if (second.closedUnpausedHour - second.openedUnpausedHour < 24) errors.push("SECOND_READING_TOO_SHORT");
  if (!first.tally.passed || !second.tally.passed) errors.push("READING_FAILED");
  return [...new Set(errors)];
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite value");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  throw new Error("unsupported canonical value");
}

