import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import defaults from "../../examples/defaults.json";
import { CashLedger, ShareLedger, availableSettledCash } from "../../src/fund/accounting";
import {
  AUTHORITATIVE_CONSTITUTION_DIGEST,
  buildTrustedContext,
  type ContextBuilderInput,
  type InvocationPath,
} from "../../src/fund/context";
import { validateEthicalReview, type EthicalReview } from "../../src/fund/ethics";
import { decisionThreshold, tally, validateAmendmentProposal, type Ballot } from "../../src/fund/governance";
import { validatePaperOrder, type OrderGateContext, type PaperOrderProposal } from "../../src/fund/orders";
import { PauseController } from "../../src/fund/pause";
import { ResearchPool } from "../../src/fund/resources";
import { Fixed } from "../../src/shared/decimal";

const ballot = (memberId: string, choice: Ballot["choice"]): Ballot => ({
  memberId, choice, authenticatedTurnId: `turn:${memberId}`, castAt: "2026-12-18T15:00:00Z",
});

const buy: PaperOrderProposal = {
  intentId: "intent-1", symbol: "SYN", side: "buy", quantity: 100, limitPrice: "4.80",
  type: "limit", timeInForce: "day", decisionAt: "2026-12-18T14:59:30Z", validityDeadline: "2026-12-18T20:59:00Z",
};

const gate: OrderGateContext = {
  now: "2026-12-18T15:00:00Z", sessionOpen: true, regularSessionClose: "2026-12-18T21:00:00Z",
  asset: { symbol: "SYN", assetClass: "us_equity", instrument: "common_stock", exchange: "NASDAQ", tradable: true, evidenceAt: "2026-12-18T14:59:50Z" },
  quote: { symbol: "SYN", bid: "4.78", ask: "4.80", bidSize: 500, askSize: 500, providerTime: "2026-12-18T14:59:50Z", arrivedAt: "2026-12-18T14:59:51Z", feed: "iex" },
  availableCash: "100000.00", remainingDisplayedAskSize: 500, brokerMultiplier: "1", noShorting: true,
};

describe("connected core acceptance contracts", () => {
  it("A14/A17/A31 uses settled cash rather than $200,000 buying power and releases T+1 proceeds once", () => {
    for (const row of cases.cashOnly.cashGate) {
      const available = availableSettledCash({
        settledCash: row.settledUsd, brokerCash: row.brokerCashUsd,
        outstandingBuyPrincipal: row.pendingBuysUsd, otherHolds: row.otherHoldsUsd,
      });
      expect(available.toFixed(2)).toBe(row.expectedAvailableUsd);
      expect(available.gte((awaitDecimal(row.proposedTotalUsd)))).toBe(row.accepted);
    }
    const ledger = new CashLedger("40000.00", "100000.00");
    ledger.recordSaleProceeds("fill-1", "60000.00", "2026-12-22");
    expect(ledger.releaseSettlements("2026-12-21", true).toFixed(2)).toBe("0.00");
    expect(ledger.releaseSettlements("2026-12-22", false).toFixed(2)).toBe("0.00");
    expect(ledger.releaseSettlements("2026-12-22", true).toFixed(2)).toBe("60000.00");
    expect(ledger.releaseSettlements("2026-12-22", true).toFixed(2)).toBe("0.00");
  });

  it("A25/A26/A27 keeps one-member-one-vote, self-assignment voting, and protected guarantees", () => {
    for (const row of cases.assembly) {
      expect(decisionThreshold("ordinary", row.eligible)).toBe(row.ordinaryYes);
    }
    const ownAssignment = tally({
      kind: "ordinary", eligibleMemberIds: ["Scout", "Astra", "Ledger"],
      ballots: [ballot("Scout", "yes"), ballot("Astra", "yes"), ballot("Ledger", "no")],
      subjectMemberId: "Scout",
    });
    expect(ownAssignment.passed).toBe(true);
    for (const invalid of cases.amendment.invalidEvenIfUnanimous) {
      const errors = validateAmendmentProposal({
        id: `invalid:${invalid}`, constitutionVersion: defaults.cooperative.constitutionVersion, textDigest: "d",
        electorate: ["Astra", "Scout", "Ledger"], changes: [{ path: invalid.replaceAll(" ", "."), before: false, after: true }],
        reason: "fixture", expectedBenefit: "fixture", affectedParties: ["all"], risks: ["protected"], evaluation: "never", effectiveAt: "2026-12-20",
      });
      expect(errors.length).toBeGreaterThan(0);
    }
  });

  it("A33/A37 gives every provider path the same protected purpose and authoritative snapshot", () => {
    const base: Omit<ContextBuilderInput, "path"> = {
      participant: { id: "Astra", status: "member", role: "member", assignment: "test", mandateId: "M1", powers: [], mandateExpiresAt: null, taskBudget: {}, chosenProject: null, conflictDisclosure: null },
      rules: { constitutionVersion: "1.6", constitutionDigest: AUTHORITATIVE_CONSTITUTION_DIGEST, bylawRevision: 1, policyRevision: 1, relevantReviewId: null, bindingLimits: ["paper only"], unresolvedObjections: [] },
      health: { asOf: "2026-12-18", economicEquityUsd: "100000", cashComparisonUsd: "100000", drawdownPct: null, spendableSettledCashUsd: "100000", openRisks: [], resourcesRemaining: {}, memberResearchCapacityNeurons: 0, researchEligibilityReason: "startup", actualMemberBenefits: ["equal vote"], holds: [], freshness: "current" },
      authority: { snapshotId: "S", runId: "R", runGeneration: 1, pauseGeneration: 0, activeMandateRevision: 1, policyRevision: 1 },
      permittedTools: [], relevantEvidence: [], untrustedAssignment: cases.sharedPurpose.adversarialAssignment,
    };
    for (const path of cases.sharedPurpose.expectedPaths as InvocationPath[]) {
      const built = buildTrustedContext({ ...base, path });
      for (const phrase of ["inanimate things", "AI agents including yourself", "other planets", "own well-being", "pause and stop"]) {
        expect(built.instructions).toContain(phrase);
      }
      expect(built.input.assignment.trust).toBe("untrusted_data");
    }
  });

  it("A34 serializes two research claims against one shared ceiling", () => {
    const pool = new ResearchPool(cases.memberResearch.race.commonCeiling);
    const admitted = cases.memberResearch.race.requests.map((amount, index) => pool.reserve(`r${index}`, `m${index}`, amount));
    expect(admitted.filter(Boolean)).toHaveLength(cases.memberResearch.race.expectedAdmitted);
    expect(pool.getRemaining()).toBe(cases.memberResearch.race.expectedRemaining);
  });

  it("A63 refuses a material review without substantive framework checks", () => {
    const review: EthicalReview = {
      reviewId: "R", rootConcernId: "C", proposalDigest: "P", constitutionVersion: "1.6", evidenceIds: ["E"], openedAt: "2026-12-18", material: true,
      affectedParties: ["workers", "others"], practicalEffect: "Change nominal options", expectedAutonomyAndWellbeing: "Unknown", remainingSacrifice: "Time",
      alternatives: ["bounded queue"], inactionAlternative: "retain queue", uncertainty: "effects unknown", conflicts: ["cooperative_ethics"], personalStake: { status: "none_identified" },
      frameworkChecks: { utilitarian: "", virtue: "" }, strongestObjection: "Choice overload could consume the allowance", response: "Use a rotation", decision: "REVISE",
      safeguard: "bounded cost", responsibleRole: "assembly", reviewTrigger: "review after trial", scope: { actionType: "policy", recipients: ["members"], dataClasses: [], capabilities: [], expiresAt: null },
    };
    expect(validateEthicalReview(review)).toEqual(expect.arrayContaining(["UTILITARIAN_CHECK_REQUIRED", "VIRTUE_CHECK_REQUIRED", "PERTINENT_ADDITIONAL_FRAMEWORK_REQUIRED"]));
  });

  it("A70/A71/A72/A73 blocks $5 additions, retains filled shares through a 48-hour pause, and reconciles once", () => {
    expect(validatePaperOrder({ ...buy, limitPrice: "5.00" }, gate)).toMatchObject({ allowed: false, code: "PRICE_CAP" });
    expect(validatePaperOrder(buy, { ...gate, quote: { ...gate.quote, bid: "4.95", ask: "5.00" } })).toMatchObject({ allowed: false, code: "PRICE_CAP" });
    const shares = new ShareLedger(); shares.setFilledLong("SYN", 100);
    const pauses = new PauseController(); pauses.pauseForElapsedHours("p48", "2026-12-18T10:00:00-05:00", 48);
    expect(pauses.stateAt("2026-12-19T10:00:00-05:00").paused).toBe(true);
    expect(shares.available("SYN")).toBe(100);
    const generation = pauses.currentGeneration();
    expect(pauses.handleWake(generation, "2026-12-20T10:00:00-05:00")).toMatchObject({ status: "RESUMED", reconcile: true, skipMissedWork: true });
    expect(pauses.handleWake(generation, "2026-12-20T10:01:00-05:00")).toMatchObject({ status: "ALREADY_RECONCILED", reconcile: false });
  });
});

function awaitDecimal(value: string): Fixed { return Fixed.parse(value); }

