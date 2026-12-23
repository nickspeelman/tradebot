export interface BrokerActivityEvidence {
  readonly id: string;
  readonly activity_type: string;
  readonly order_id: string | null;
}

export interface BrokerIntervention {
  readonly type: string;
  readonly reason: "UNOWNED_ORDER_ACTIVITY" | "EXTERNAL_OR_UNSUPPORTED_ACCOUNT_ACTIVITY";
}

export interface ActivityWindowAssessment {
  readonly overlap: boolean;
  readonly interventions: readonly BrokerIntervention[];
  readonly safe: boolean;
}

/**
 * The activity endpoint is a bounded overlap window, not an authoritative
 * complete ledger. A full page must contain the previous watermark, and only
 * fills belonging to coordinator-owned provider orders are accepted.
 */
export function assessBrokerActivityWindow(
  activities: readonly BrokerActivityEvidence[],
  ownedProviderIds: ReadonlySet<string>,
  previousWatermark: string | null,
  pageLimit = 100,
  verifiedOpeningCreditId?: string,
): ActivityWindowAssessment {
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000) throw new Error("ACTIVITY_PAGE_LIMIT_INVALID");
  if (activities.length > pageLimit) throw new Error("ACTIVITY_PAGE_LIMIT_EXCEEDED");
  const seen = new Set<string>();
  const interventions: BrokerIntervention[] = [];
  for (const activity of activities) {
    if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(activity.id) || seen.has(activity.id)) {
      throw new Error(seen.has(activity.id) ? "DUPLICATE_ACTIVITY_ID" : "ACTIVITY_ID_INVALID");
    }
    seen.add(activity.id);
    if ((activity.activity_type === "CSD" || activity.activity_type === "JNLC") && activity.id === verifiedOpeningCreditId) continue;
    if (activity.activity_type === "FILL") {
      if (activity.order_id === null || !ownedProviderIds.has(activity.order_id)) {
        interventions.push({ type: activity.activity_type, reason: "UNOWNED_ORDER_ACTIVITY" });
      }
    } else {
      interventions.push({ type: activity.activity_type, reason: "EXTERNAL_OR_UNSUPPORTED_ACCOUNT_ACTIVITY" });
    }
  }
  const overlap = activities.length < pageLimit
    || (previousWatermark !== null && activities.some((activity) => activity.id === previousWatermark));
  return { overlap, interventions, safe: overlap && interventions.length === 0 };
}

export interface BrokerSafetyInput {
  readonly expectedAccountId: string | null;
  readonly observedAccountId: string;
  readonly accountStatus: string;
  readonly restrictionsEffective: boolean;
  readonly tradingBlocked: boolean;
  readonly accountBlocked: boolean;
}

export interface BrokerSafetyAssessment {
  readonly safe: boolean;
  readonly accountMatches: boolean;
  readonly reasons: readonly string[];
}

/** Account identity, active state and broker restrictions are independent gates. */
export function assessBrokerSafety(input: BrokerSafetyInput): BrokerSafetyAssessment {
  const accountMatches = input.expectedAccountId === null || input.expectedAccountId === input.observedAccountId;
  const reasons: string[] = [];
  if (!accountMatches) reasons.push("BROKER_ACCOUNT_IDENTITY_DRIFT");
  if (input.accountStatus !== "ACTIVE") reasons.push("BROKER_ACCOUNT_NOT_ACTIVE");
  if (!input.restrictionsEffective) reasons.push("BROKER_RESTRICTIONS_NOT_EFFECTIVE");
  if (input.tradingBlocked) reasons.push("BROKER_TRADING_BLOCKED");
  if (input.accountBlocked) reasons.push("BROKER_ACCOUNT_BLOCKED");
  return { safe: reasons.length === 0, accountMatches, reasons };
}

/** Validates the provider's cumulative quantity against deduplicated local fills. */
export function validateCumulativeFilledQuantity(
  appliedFillQuantities: readonly number[],
  providerFilledQuantity: number,
  requestedQuantity: number,
): number {
  if (!Number.isSafeInteger(providerFilledQuantity) || providerFilledQuantity < 0
    || !Number.isSafeInteger(requestedQuantity) || requestedQuantity < 1) {
    throw new Error("CUMULATIVE_FILL_INPUT_INVALID");
  }
  let applied = 0;
  for (const quantity of appliedFillQuantities) {
    if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error("CUMULATIVE_FILL_INPUT_INVALID");
    applied += quantity;
    if (!Number.isSafeInteger(applied)) throw new Error("CUMULATIVE_FILL_OVERFLOW");
  }
  if (applied !== providerFilledQuantity || providerFilledQuantity > requestedQuantity) {
    throw new Error("CUMULATIVE_FILL_MISMATCH");
  }
  return applied;
}
