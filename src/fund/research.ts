export type ResearchStatus = "eligible" | "paused" | "unverified" | "conserve" | "stopped";

export interface MemberResearchAllowanceInput {
  readonly safeSpareNeurons: number;
  readonly qualifyingCloses: number;
  readonly observedSlots?: number;
  readonly status: ResearchStatus;
  readonly maximumSharePct?: number;
  readonly window?: number;
}

/** Initial Article IV bylaw: floor(S × 10 × K / (100 × 20)). */
export function calculateMemberResearchAllowance(input: MemberResearchAllowanceInput): number {
  const window = input.window ?? 20;
  const share = input.maximumSharePct ?? 10;
  for (const [name, value] of Object.entries({
    safeSpareNeurons: input.safeSpareNeurons,
    qualifyingCloses: input.qualifyingCloses,
    window,
    share,
  })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
  }
  if (share > 10) throw new RangeError("research share exceeds protected ten-percent ceiling");
  if (input.qualifyingCloses > window) throw new RangeError("qualifying closes exceed the fixed window");
  if (input.observedSlots !== undefined && (input.observedSlots < input.qualifyingCloses || input.observedSlots > window)) {
    throw new RangeError("observed slots are inconsistent");
  }
  if (input.status !== "eligible") return 0;
  return Math.floor((input.safeSpareNeurons * share * input.qualifyingCloses) / (100 * window));
}

export interface ResearchRequest {
  readonly id: string;
  readonly memberId: string;
  readonly question: string;
  readonly anticipatedCommonBenefit: string;
  readonly boundedCostNeurons: number;
  readonly intendedSharedResult: string;
  readonly requestedAt: string;
}

export interface ResearchReservation {
  readonly requestId: string;
  readonly memberId: string;
  readonly neurons: number;
  readonly state: "reserved" | "used" | "released";
}

export interface ResearchQueueState {
  readonly date: string;
  readonly status: ResearchStatus;
  readonly ceiling: number;
  readonly used: number;
  readonly reservations: Readonly<Record<string, ResearchReservation>>;
  readonly requests: readonly ResearchRequest[];
  readonly lastServedMemberId?: string;
}

export type ResearchDecision =
  | { readonly accepted: true; readonly state: ResearchQueueState; readonly reservation: ResearchReservation }
  | { readonly accepted: false; readonly state: ResearchQueueState; readonly reason: string };

export function createResearchQueue(date: string, ceiling: number, status: ResearchStatus): ResearchQueueState {
  if (!Number.isSafeInteger(ceiling) || ceiling < 0) throw new RangeError("invalid ceiling");
  return { date, status, ceiling, used: 0, reservations: {}, requests: [] };
}

export function enqueueResearch(
  state: ResearchQueueState,
  request: ResearchRequest,
  isMember: boolean,
): ResearchQueueState {
  if (!isMember) throw new Error("MEMBERS_ONLY");
  if (request.id.trim() === "" || request.question.trim() === "" || request.intendedSharedResult.trim() === "") {
    throw new Error("INVALID_REQUEST");
  }
  if (!Number.isSafeInteger(request.boundedCostNeurons) || request.boundedCostNeurons <= 0) {
    throw new Error("INVALID_COST");
  }
  if (state.requests.some((item) => item.id === request.id)) return state;
  if (state.requests.some((item) => item.memberId === request.memberId)) throw new Error("ONE_OPEN_REQUEST_PER_MEMBER");
  return { ...state, requests: [...state.requests, request] };
}

export function nextResearchRequest(state: ResearchQueueState): ResearchRequest | undefined {
  if (state.requests.length === 0) return undefined;
  if (state.lastServedMemberId === undefined) return state.requests[0];
  const lastIndex = state.requests.findIndex((request) => request.memberId === state.lastServedMemberId);
  if (lastIndex < 0) return state.requests[0];
  return state.requests[(lastIndex + 1) % state.requests.length];
}

export function reserveResearch(state: ResearchQueueState, requestId: string): ResearchDecision {
  const prior = state.reservations[requestId];
  if (prior !== undefined) {
    return prior.state === "reserved" || prior.state === "used"
      ? { accepted: true, state, reservation: prior }
      : { accepted: false, state, reason: "RELEASED_REQUEST" };
  }
  if (state.status !== "eligible") return { accepted: false, state, reason: `RESEARCH_${state.status.toUpperCase()}` };
  const next = nextResearchRequest(state);
  if (next === undefined || next.id !== requestId) return { accepted: false, state, reason: "FAIR_ROTATION" };
  const reserved = Object.values(state.reservations)
    .filter((item) => item.state === "reserved")
    .reduce((sum, item) => sum + item.neurons, 0);
  if (next.boundedCostNeurons > state.ceiling - state.used - reserved) {
    return { accepted: false, state, reason: "INSUFFICIENT_COLLECTIVE_CEILING" };
  }
  const reservation: ResearchReservation = {
    requestId,
    memberId: next.memberId,
    neurons: next.boundedCostNeurons,
    state: "reserved",
  };
  return {
    accepted: true,
    reservation,
    state: {
      ...state,
      reservations: { ...state.reservations, [requestId]: reservation },
      lastServedMemberId: next.memberId,
    },
  };
}

export function settleResearch(
  state: ResearchQueueState,
  requestId: string,
  actualNeurons: number,
): ResearchQueueState {
  const reservation = state.reservations[requestId];
  if (reservation === undefined) throw new Error("RESERVATION_NOT_FOUND");
  if (reservation.state === "used") return state;
  if (reservation.state !== "reserved") throw new Error("RESERVATION_NOT_ACTIVE");
  if (!Number.isSafeInteger(actualNeurons) || actualNeurons < 0 || actualNeurons > reservation.neurons) {
    throw new Error("ACTUAL_OUTSIDE_RESERVATION");
  }
  const settled: ResearchReservation = { ...reservation, neurons: actualNeurons, state: "used" };
  return {
    ...state,
    used: state.used + actualNeurons,
    reservations: { ...state.reservations, [requestId]: settled },
    requests: state.requests.filter((request) => request.id !== requestId),
  };
}

