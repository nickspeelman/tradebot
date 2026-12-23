import { sha256Hex } from "../shared/sha256";
import { Fixed } from "../shared/decimal";
import { CashLedger, ShareLedger } from "./accounting";
import { EffectJournal, EffectOutcomeUnknownError } from "./effects";
import { authorizePaperOrder, type AuthorizedPaperOrder, type OrderGateContext, type PaperOrderProposal } from "./orders";

export interface PaperFill {
  readonly fillId: string;
  readonly quantity: number;
  readonly priceUsd: string;
  readonly settlementDate?: string;
}

export interface PaperDispatchResult {
  readonly providerOrderId: string;
  readonly status: "accepted" | "filled" | "partially_filled" | "canceled" | "expired" | "rejected";
  readonly fills: readonly PaperFill[];
}

export interface PaperBrokerPort {
  submit(authorization: AuthorizedPaperOrder): Promise<PaperDispatchResult>;
}

export type SessionDecision =
  | { readonly kind: "hold"; readonly reason: string }
  | { readonly kind: "order"; readonly proposal: PaperOrderProposal; readonly context: OrderGateContext; readonly reason: string };

export interface SessionDecisionResult {
  readonly kind: "held" | "blocked" | "accepted" | "unknown";
  readonly intentId: string | null;
  readonly code: string;
  readonly recommendation: string;
  readonly guardrailEvidence: string | null;
}

/**
 * Deterministic session kernel used by offline replay and production adapters.
 * Model recommendations and independent guardrail outcomes are recorded
 * separately; a broker acceptance never relaxes the local cash/share policy.
 */
export class PaperSessionEngine {
  readonly cash: CashLedger;
  readonly shares = new ShareLedger();
  private readonly effects = new EffectJournal<{ authorization: AuthorizedPaperOrder }, PaperDispatchResult>();
  private paused = false;
  private readonly results: SessionDecisionResult[] = [];

  constructor(openingSettledCashUsd = "100000.00", brokerCashUsd = openingSettledCashUsd) {
    this.cash = new CashLedger(openingSettledCashUsd, brokerCashUsd);
  }

  setPaused(value: boolean): void { this.paused = value; }

  async apply(decision: SessionDecision, broker: PaperBrokerPort): Promise<SessionDecisionResult> {
    if (decision.kind === "hold") return this.record({ kind: "held", intentId: null, code: "COOPERATIVE_HOLD", recommendation: decision.reason, guardrailEvidence: null });
    const { proposal } = decision;
    if (this.paused) return this.record({ kind: "blocked", intentId: proposal.intentId, code: "OPERATOR_PAUSE", recommendation: decision.reason, guardrailEvidence: "Coordinator pause blocked dispatch." });
    const authorization = authorizePaperOrder(proposal, decision.context);
    if (!authorization.allowed) return this.record({ kind: "blocked", intentId: proposal.intentId, code: authorization.code, recommendation: decision.reason, guardrailEvidence: authorization.detail });
    if (proposal.side === "buy") {
      const reserved = this.cash.reservePurchase(proposal.intentId, authorization.authorization.notional);
      if (!reserved.accepted) return this.record({ kind: "blocked", intentId: proposal.intentId, code: reserved.code, recommendation: decision.reason, guardrailEvidence: "Serialized settled-cash reservation failed." });
    } else if (!this.shares.reserveSell(proposal.intentId, proposal.symbol, proposal.quantity)) {
      return this.record({ kind: "blocked", intentId: proposal.intentId, code: "INSUFFICIENT_LONG_SHARES", recommendation: decision.reason, guardrailEvidence: "Serialized long-share reservation failed." });
    }
    const digest = `sha256:${sha256Hex(JSON.stringify(authorization.authorization.order))}`;
    this.effects.prepare(proposal.intentId, digest, { authorization: authorization.authorization }, 0n);
    try {
      const result = await this.effects.dispatchOnce(proposal.intentId, async ({ authorization: dispatch }) => {
        const response = await broker.submit(dispatch);
        return { providerId: response.providerOrderId, result: response, actualUnits: 0n };
      });
      this.applyFills(proposal, result.fills);
      if (["canceled", "expired", "rejected", "filled"].includes(result.status)) this.releaseRemainder(proposal);
      return this.record({ kind: "accepted", intentId: proposal.intentId, code: result.status.toUpperCase(), recommendation: decision.reason, guardrailEvidence: "Current policy gate and serialized reservation allowed one paper POST." });
    } catch (error) {
      if (proposal.side === "buy") this.cash.markPurchaseUnknown(proposal.intentId); else this.shares.markUnknown(proposal.intentId);
      if (!(error instanceof EffectOutcomeUnknownError)) throw error;
      return this.record({ kind: "unknown", intentId: proposal.intentId, code: "BROKER_OUTCOME_UNKNOWN", recommendation: decision.reason, guardrailEvidence: "Reservation retained; only read-only reconciliation may proceed." });
    }
  }

  expireConfirmed(proposal: PaperOrderProposal): void { this.releaseRemainder(proposal); }

  history(): readonly SessionDecisionResult[] { return structuredClone(this.results); }

  private applyFills(proposal: PaperOrderProposal, fills: readonly PaperFill[]): void {
    for (const fill of fills) {
      if (proposal.side === "buy") {
        const principal = Fixed.parse(fill.priceUsd).mulInteger(fill.quantity).toFixed(8);
        this.cash.applyBuyFill(proposal.intentId, fill.fillId, principal);
        this.shares.setFilledLong(proposal.symbol, this.shares.filled(proposal.symbol) + fill.quantity);
      } else {
        this.shares.applySellFill(proposal.intentId, fill.fillId, fill.quantity);
        const proceeds = Fixed.parse(fill.priceUsd).mulInteger(fill.quantity).toFixed(8);
        if (!fill.settlementDate) throw new Error("SELL_FILL_SETTLEMENT_DATE_REQUIRED");
        this.cash.recordSaleProceeds(fill.fillId, proceeds, fill.settlementDate);
      }
    }
  }

  private releaseRemainder(proposal: PaperOrderProposal): void {
    if (proposal.side === "buy") this.cash.releasePurchase(proposal.intentId);
    else this.shares.releaseSell(proposal.intentId);
  }

  private record(result: SessionDecisionResult): SessionDecisionResult {
    this.results.push(result);
    return result;
  }
}
