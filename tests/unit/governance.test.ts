import { describe, expect, it } from "vitest";
import cases from "../../examples/cases.json";
import {
  admitMember,
  amendmentTextDigest,
  decisionThreshold,
  initialMembership,
  resignMember,
  tally,
  validateAmendmentProposal,
  validateAmendmentRatification,
  type AmendmentProposal,
  type AmendmentReading,
  type Ballot,
  type DecisionKind,
} from "../../src/fund/governance";

const ballot = (memberId: string, choice: Ballot["choice"]): Ballot => ({
  memberId,
  choice,
  authenticatedTurnId: `turn-${memberId}`,
  castAt: "2026-12-18T16:00:00Z",
});

describe("constitutional governance", () => {
  it("matches every fixture threshold without rounding down", () => {
    for (const row of cases.assembly) {
      expect(decisionThreshold("ordinary", row.eligible)).toBe(row.ordinaryYes);
      expect(decisionThreshold("admission", row.eligible)).toBe(row.admissionYes);
      if (row.amendmentEachReadingYes !== null) {
        expect(decisionThreshold("amendment", row.eligible)).toBe(row.amendmentEachReadingYes);
      }
    }
  });

  it("counts abstention and silence in the denominator and rejects forged/duplicate ballots", () => {
    const result = tally({
      kind: "ordinary",
      eligibleMemberIds: ["astra", "scout", "ledger"],
      ballots: [ballot("astra", "yes"), ballot("astra", "yes"), ballot("helper", "yes"), ballot("scout", "abstain")],
    });
    expect(result).toMatchObject({ threshold: 2, yes: 1, abstain: 1, absent: 1, passed: false });
    expect(result.rejectedBallots.map((item) => item.reason)).toEqual(["DUPLICATE_BALLOT", "NOT_ELIGIBLE"]);
  });

  it("never lets an admission or expulsion subject vote on itself", () => {
    for (const kind of ["admission", "expulsion"] satisfies DecisionKind[]) {
      const result = tally({
        kind,
        eligibleMemberIds: ["astra", "scout"],
        subjectMemberId: "scout",
        ballots: [ballot("astra", "yes"), ballot("scout", "yes")],
      });
      expect(result.yes).toBe(1);
      expect(result.rejectedBallots[0]?.reason).toBe("SUBJECT_EXCLUDED");
    }
  });

  it("starts with exactly one founder seat, ends bootstrap authority on admission, and protects the last seat", () => {
    const founding = initialMembership("astra");
    expect(Object.values(founding.members)).toHaveLength(1);
    const vote = tally({
      kind: "admission",
      eligibleMemberIds: ["astra"],
      ballots: [ballot("astra", "yes")],
      subjectMemberId: "scout",
    });
    const two = admitMember(founding, { id: "scout", admittedAt: "2026-12-18", originId: "astra" }, true, vote);
    expect(two.founderBootstrapAuthority).toBe(false);
    expect(two.members.scout?.voting).toBe(true);
    const afterFounder = resignMember(two, "astra");
    expect(afterFounder.members.astra?.active).toBe(false);
    expect(() => resignMember(afterFounder, "scout")).toThrow("last member");
  });

  it("requires two exact readings and refuses protected amendments even unanimously", () => {
    const proposalFields: Omit<AmendmentProposal, "textDigest"> = {
      id: "amend-1",
      constitutionVersion: "1.6",
      electorate: ["astra", "scout", "ledger"],
      changes: [{ path: "bylaws.mandateMaxUnpausedDays", before: 30, after: 10 }],
      reason: "Shorter review cycle",
      expectedBenefit: "More frequent recall opportunity",
      affectedParties: ["members"],
      risks: ["more governance work"],
      evaluation: "Review after two terms",
      effectiveAt: "2026-12-22T00:00:00Z",
    };
    const proposal: AmendmentProposal = { ...proposalFields, textDigest: amendmentTextDigest(proposalFields) };
    const reading = (number: 1 | 2, open: number, close: number): AmendmentReading => ({
      proposalId: proposal.id,
      reading: number,
      textDigest: proposal.textDigest,
      constitutionVersion: "1.6",
      electorate: proposal.electorate,
      openedUnpausedHour: open,
      closedUnpausedHour: close,
      tally: tally({
        kind: "amendment",
        eligibleMemberIds: proposal.electorate,
        ballots: [ballot("astra", "yes"), ballot("scout", "yes"), ballot("ledger", "no")],
      }),
    });
    expect(validateAmendmentRatification(proposal, reading(1, 0, 24), reading(2, 48, 72))).toEqual([]);
    expect(validateAmendmentRatification(proposal, reading(1, 0, 24), reading(2, 47, 71))).toContain("COOLING_OFF_TOO_SHORT");
    const protectedProposal = {
      ...proposal,
      changes: [{ path: "funding.allowMargin", before: false, after: true }],
    };
    expect(validateAmendmentProposal(protectedProposal)).toContain("PROTECTED_PATH:funding.allowMargin");
  });
});

