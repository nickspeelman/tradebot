import type { FundStatus } from "./types";

const MONEY = /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;

export interface PublicSnapshotInput {
  readonly status: FundStatus;
  readonly asOf: string;
  readonly economicEquityUsd: string;
  readonly grossEquityUsd: string;
  readonly cumulativeFeesUsd: string;
  readonly cumulativeOperationsUsd: string;
  readonly completedSessions: number;
}

export interface SanitizedPublicProjection {
  readonly schemaVersion: 1;
  readonly enabled: true;
  readonly asOf: string;
  readonly simulation: true;
  readonly status: FundStatus;
  readonly startingBalanceUsd: "100000.00";
  readonly economicEquityUsd: string;
  readonly grossEquityUsd: string;
  readonly sessions: number;
  readonly aggregate: {
    readonly economicEquityUsd: string;
    readonly grossEquityUsd: string;
    readonly cumulativeFeesUsd: string;
    readonly cumulativeOperationsUsd: string;
    readonly completedSessions: number;
  };
  readonly methodology: "reconciled-paper-account-session-snapshot-v1";
}

/**
 * Constructs the only publishable projection from allowlisted numeric ledger
 * fields. No model prose, identities, ballots, market-data payloads or private
 * evidence can cross this boundary.
 */
export function buildSanitizedPublicProjection(input: PublicSnapshotInput): SanitizedPublicProjection {
  if (["NOT_STARTED", "STARTING"].includes(input.status)) throw new Error("PUBLICATION_REQUIRES_COMPLETED_SESSION");
  if (!Number.isFinite(Date.parse(input.asOf))) throw new Error("INVALID_PUBLIC_AS_OF");
  for (const amount of [input.economicEquityUsd, input.grossEquityUsd, input.cumulativeFeesUsd, input.cumulativeOperationsUsd]) {
    if (!MONEY.test(amount)) throw new Error("INVALID_PUBLIC_MONEY");
  }
  if (!Number.isSafeInteger(input.completedSessions) || input.completedSessions < 1) {
    throw new Error("PUBLICATION_REQUIRES_COMPLETED_SESSION");
  }
  return {
    schemaVersion: 1,
    enabled: true,
    asOf: input.asOf,
    simulation: true,
    status: input.status,
    startingBalanceUsd: "100000.00",
    economicEquityUsd: input.economicEquityUsd,
    grossEquityUsd: input.grossEquityUsd,
    sessions: input.completedSessions,
    aggregate: {
      economicEquityUsd: input.economicEquityUsd,
      grossEquityUsd: input.grossEquityUsd,
      cumulativeFeesUsd: input.cumulativeFeesUsd,
      cumulativeOperationsUsd: input.cumulativeOperationsUsd,
      completedSessions: input.completedSessions,
    },
    methodology: "reconciled-paper-account-session-snapshot-v1",
  };
}
