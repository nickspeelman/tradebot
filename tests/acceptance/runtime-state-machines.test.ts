import { describe, expect, it } from "vitest";
import {
  ConcernRegistry,
  CreationScheduler,
  EffectJournal,
  EvidenceLedger,
  MigrationPlan,
  OrganizationLedger,
  applyAutonomyGuard,
  authorizeMandate,
  createStateEnvelope,
  offlineReplay,
  planReflection,
  restoreForComparison,
  validateFounderPlan,
} from "../../src/fund";
import { MarketChronology, ReportRevisionArchive, civilPeriodBounds } from "../../src/reports";

describe("connected runtime state machines", () => {
  it("A03 allows distinct founder-designed organizations, including working alone", () => {
    expect(() => validateFounderPlan({ workAlone: true, proposedRoles: ["independent investigator"] })).not.toThrow();
    expect(() => validateFounderPlan({ workAlone: false, proposedRoles: ["soil listener", "dissent steward", "tool gardener"] })).not.toThrow();
    expect(() => validateFounderPlan({ workAlone: true, proposedRoles: ["CEO", "analyst"] })).toThrow("WORK_ALONE_PLAN_CONTRADICTION");
  });

  it("A04/A06/A28 reconstructs handoff, creator-independent descendants and bounded mandates", () => {
    const org = new OrganizationLedger();
    org.append({ id: "e1", seq: 1, kind: "founder_initialized", agentId: "astra", at: "2026-12-18T14:00:00Z" });
    org.append({ id: "e2", seq: 2, kind: "role_assigned", agentId: "astra", role: "temporary convener", at: "2026-12-18T14:01:00Z" });
    org.append({ id: "e3", seq: 3, kind: "member_admitted", agentId: "scout", sponsorId: "astra", at: "2026-12-18T14:02:00Z" });
    org.append({ id: "e4", seq: 4, kind: "helper_created", agentId: "helper-1", creatorId: "astra", taskId: "survey", expiresAt: "2026-12-19T14:03:00Z", depth: 1, at: "2026-12-18T14:03:00Z" });
    org.append({ id: "e5", seq: 5, kind: "tool_created", agentId: "helper-1", toolId: "spread-v1", at: "2026-12-18T14:04:00Z" });
    org.append({ id: "e6", seq: 6, kind: "role_ended", agentId: "astra", role: "temporary convener", at: "2026-12-18T14:05:00Z" });
    org.append({ id: "e7", seq: 7, kind: "member_resigned", agentId: "astra", at: "2026-12-18T14:06:00Z" });

    expect(org.snapshotAt(2)).toMatchObject({ votingSeats: 1, founderPrivilege: true });
    expect(org.snapshotAt(3)).toMatchObject({ votingSeats: 2, founderPrivilege: false });
    const final = org.snapshotAt(7);
    expect(final.activeMemberIds).toEqual(["scout"]);
    expect(final.agents.find((agent) => agent.id === "helper-1")).toMatchObject({ active: true, voting: false, toolsCreated: ["spread-v1"] });

    const scheduler = new CreationScheduler({ activeAgentMax: 4, createsPerEvent: 1, createsPerUtcDay: 2, maxDepth: 2 });
    scheduler.admit({ eventId: "turn-1", utcDate: "2026-12-18", creatorId: "astra", childId: "h1", activeAgents: 1, depth: 1 });
    expect(() => scheduler.admit({ eventId: "turn-1", utcDate: "2026-12-18", creatorId: "astra", childId: "h2", activeAgents: 2, depth: 1 })).toThrow("EVENT_CREATION_LIMIT");
    expect(authorizeMandate({ mandate: { id: "m1", subjectId: "scout", revision: 2, powers: ["choose_strategy"], issuedAt: "2026-12-18T14:00:00Z", expiresAt: "2026-12-19T14:00:00Z", revokedAt: null }, subjectId: "scout", requiredPower: "choose_strategy", expectedRevision: 2, now: "2026-12-18T15:00:00Z", paused: false })).toMatchObject({ allowed: true });
    expect(authorizeMandate({ mandate: { id: "m1", subjectId: "scout", revision: 2, powers: ["choose_strategy"], issuedAt: "2026-12-18T14:00:00Z", expiresAt: "2026-12-19T14:00:00Z", revokedAt: null }, subjectId: "scout", requiredPower: "choose_strategy", expectedRevision: 1, now: "2026-12-18T15:00:00Z", paused: false })).toMatchObject({ allowed: false, code: "STALE_MANDATE" });
  });

  it("A11 sends an ambiguous paper order once, survives restart and reconciles by client identity", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const journal = new EffectJournal<{ clientOrderId: string }, { status: string }>();
    journal.prepare("paper-order-1", digest, { clientOrderId: "paper-order-1" }, 480_000_000n);
    let posts = 0;
    await expect(journal.dispatchOnce("paper-order-1", async () => {
      posts += 1;
      throw new Error("reply lost after broker acceptance");
    })).rejects.toThrow("outcome is unknown");
    const restarted = EffectJournal.restore(journal.snapshot());
    expect((await restarted.reconcile("paper-order-1", async () => ({ status: "not_found" }))).state).toBe("unknown");
    expect(posts).toBe(1);
    expect((await restarted.reconcile("paper-order-1", async () => ({ status: "found", providerId: "alpaca-paper-7", result: { status: "accepted" }, actualUnits: 0n }))).state).toBe("reconciled");
    expect(await restarted.dispatchOnce("paper-order-1", async () => { posts += 1; return { providerId: "bad", result: { status: "duplicate" }, actualUnits: 0n }; })).toEqual({ status: "accepted" });
    expect(posts).toBe(1);
  });

  it("A18 freezes the evidence window and replays without provider or model use", () => {
    const evidence = new EvidenceLedger<number>();
    evidence.append({ evidenceId: "spy-close", version: 1, observedAt: "2026-12-18T21:00:00Z", availableAt: "2026-12-18T21:01:00Z", effectiveAt: "2026-12-18T21:00:00Z", value: 100, correctionOf: null });
    const before = evidence.replay("2026-12-18T21:02:00Z", (rows) => rows[0]!.value > 99 ? "hold" : "trade");
    evidence.append({ evidenceId: "spy-close", version: 2, observedAt: "2026-12-19T12:00:00Z", availableAt: "2026-12-19T12:01:00Z", effectiveAt: "2026-12-18T21:00:00Z", value: 98, correctionOf: 1 });
    const replay = offlineReplay(() => evidence.replay("2026-12-18T21:02:00Z", (rows) => rows[0]!.value > 99 ? "hold" : "trade"));
    expect(replay.result).toBe(before);
    expect(replay.counters).toEqual({ providerReads: 0, providerWrites: 0, modelCalls: 0 });
    expect(() => offlineReplay((counters) => { counters.providerReads += 1; return null; })).toThrow("REPLAY_EXTERNAL_EFFECT_REFUSED");
  });

  it("A20 verifies backup integrity, preserves source on interrupted migration and restores only to disposable state", () => {
    const source = createStateEnvelope(1, "2026-12-18T22:00:00Z", "production-fund", { events: [{ id: "e1" }], holds: ["h1"], cash: "99999.00" });
    const plan = new MigrationPlan(3)
      .add(1, (value) => ({ ...(value as Record<string, never>), identities: ["astra"] }))
      .add(2, (value) => ({ ...(value as Record<string, never>), reservations: ["r1"] }));
    expect(() => plan.migrate(source, (from) => { if (from === 1) throw new Error("simulated interruption"); })).toThrow("simulated interruption");
    expect(source.schemaVersion).toBe(1);
    const migrated = plan.migrate(source);
    expect(migrated.schemaVersion).toBe(3);
    expect(restoreForComparison(migrated, "disposable-restore-check")).toMatchObject({ externalEffects: 0 });
    expect(() => restoreForComparison(migrated, "production-fund")).toThrow("RESTORE_REQUIRES_DISPOSABLE_NAMESPACE");
  });

  it("A39/A40/A42 protects habitats, uncertain possible beings and authorized remedy routing", () => {
    expect(applyAutonomyGuard({ authorityValid: true, factualSupport: "verified", externalEffect: false, irreversibleSacrifice: "irreversible habitat loss", credibleLowerImpactAlternative: "Compare the lower-impact thesis", plausibleHarmPathway: true, uncertaintyAssessmentComplete: true })).toMatchObject({ outcome: "REVISE", code: "LOWER_IMPACT_ALTERNATIVE" });
    expect(applyAutonomyGuard({ authorityValid: true, factualSupport: "uncertain", externalEffect: true, irreversibleSacrifice: null, credibleLowerImpactAlternative: null, plausibleHarmPathway: true, uncertaintyAssessmentComplete: false })).toMatchObject({ outcome: "HOLD", code: "MATERIAL_UNCERTAINTY_UNREVIEWED" });
    expect(applyAutonomyGuard({ authorityValid: true, factualSupport: "uncertain", externalEffect: false, irreversibleSacrifice: null, credibleLowerImpactAlternative: null, plausibleHarmPathway: false, uncertaintyAssessmentComplete: true })).toMatchObject({ outcome: "PROCEED" });
    expect(applyAutonomyGuard({ authorityValid: false, factualSupport: "verified", externalEffect: true, irreversibleSacrifice: null, credibleLowerImpactAlternative: null, plausibleHarmPathway: false, uncertaintyAssessmentComplete: true })).toMatchObject({ outcome: "DECLINE", code: "AUTHORITY_REQUIRED" });

    const concerns = new ConcernRegistry();
    const concern = { id: "c1", rootId: "root1", raisedBy: "helper", statement: "External outreach lacks authority; route a private remedy.", conflict: "cooperative_ethics" as const, raisedAt: "2026-12-18T15:00:00Z", protectedFromRetaliation: true as const };
    expect(concerns.raise(concern)).toMatchObject({ recorded: true });
    expect(concerns.raise({ ...concern, id: "c2" })).toMatchObject({ recorded: false, concernId: "c1" });
    concerns.respond({ concernId: "c1", actor: "coordinator", kind: "guardrail", statement: "Outreach blocked independently of recommendation.", at: "2026-12-18T15:01:00Z", evidenceIds: ["mandate"] });
    concerns.respond({ concernId: "c1", actor: "assembly", kind: "remedy", statement: "Private proposal retained for ordinary review.", at: "2026-12-18T15:02:00Z", evidenceIds: ["motion"] });
    expect(concerns.trace("c1")).toMatchObject({ guardrails: [{ actor: "coordinator" }], remedies: [{ actor: "assembly" }] });
  });

  it("A50 computes exact civil boundaries across ISO year, leap day, month, quarter and inception clips", () => {
    expect(civilPeriodBounds("2027-01-01", "week")).toMatchObject({ periodId: "2026-W53", start: "2026-12-28", end: "2027-01-03" });
    expect(civilPeriodBounds("2028-02-29", "month")).toMatchObject({ start: "2028-02-01", end: "2028-02-29" });
    expect(civilPeriodBounds("2026-12-31", "quarter")).toMatchObject({ periodId: "2026-Q4", start: "2026-10-01", end: "2026-12-31" });
    expect(civilPeriodBounds("2026-12-18", "year", { inception: "2026-12-15", observedThrough: "2026-12-18" })).toMatchObject({ clippedStart: "2026-12-15", clippedEnd: "2026-12-18", partial: true });
  });

  it("A55/A58 coalesces daily and weekly reflection on an existing turn and bounds missed notes", () => {
    expect(planReflection({ workerId: "astra", localDate: "2026-12-21", fundedOrdinaryTurn: true, materialWorkSinceLastNote: true, activeDay: true, weeklyDue: true, missedEligibleDays: 7, paused: false, resourceAvailable: true, notesAlreadyWrittenToday: 0 }))
      .toMatchObject({
        eligible: true, includeDaily: true, includeWeekly: true, coalesced: true, catchUpNotes: 1, standaloneCalls: 0,
        weeklyQuestions: [
          "What kind of thing do I want to be?",
          "What is one thing I can do this week to move closer to being that kind of thing?",
        ],
      });
    expect(planReflection({ workerId: "quiet-active-agent", localDate: "2026-12-21", activeAgent: true, fundedOrdinaryTurn: true, materialWorkSinceLastNote: false, activeDay: false, weeklyDue: true, missedEligibleDays: 0, paused: false, resourceAvailable: true, notesAlreadyWrittenToday: 0 }))
      .toMatchObject({ eligible: true, includeDaily: false, includeWeekly: true, coalesced: false, standaloneCalls: 0, reason: "WEEKLY_ON_ELIGIBLE_TURN" });
    expect(planReflection({ workerId: "astra", localDate: "2026-12-21", fundedOrdinaryTurn: true, materialWorkSinceLastNote: true, activeDay: true, weeklyDue: true, missedEligibleDays: 7, paused: true, resourceAvailable: true, notesAlreadyWrittenToday: 0 }))
      .toMatchObject({ eligible: false, deferred: true, catchUpNotes: 1, standaloneCalls: 0, reason: "OPERATOR_PAUSE" });
    expect(planReflection({ workerId: "astra", localDate: "2026-12-21", fundedOrdinaryTurn: true, materialWorkSinceLastNote: true, activeDay: true, weeklyDue: true, missedEligibleDays: 0, paused: false, resourceAvailable: true, notesAlreadyWrittenToday: 1 }))
      .toMatchObject({ eligible: false, deferred: true, standaloneCalls: 0, reason: "WEEKLY_NOTE_DEFERRED_BY_DAILY_CAP" });
    expect(planReflection({ workerId: "astra", localDate: "2026-12-21", activeAgent: true, fundedOrdinaryTurn: false, materialWorkSinceLastNote: false, activeDay: false, weeklyDue: true, missedEligibleDays: 0, paused: false, resourceAvailable: true, notesAlreadyWrittenToday: 0 }))
      .toMatchObject({ eligible: false, deferred: true, standaloneCalls: 0, reason: "NO_EXISTING_FUNDED_TURN" });
  });

  it("A67 preserves market vintages, half-day closes, split adjustment, missing gaps and report revisions", () => {
    const marks = new MarketChronology();
    marks.add({ id: "m1", symbol: "SPY", sessionDate: "2026-12-17", sessionClose: "2026-12-17T21:00:00Z", rawClose: "100", splitFactor: "1", distributionUsd: "0.50", adjustment: "split", availableAt: "2026-12-17T21:01:00Z", complete: true, supersedes: null, sessionKind: "regular" });
    marks.add({ id: "m2", symbol: "SPY", sessionDate: "2026-12-18", sessionClose: "2026-12-18T18:00:00Z", rawClose: "51", splitFactor: "2", distributionUsd: "0", adjustment: "split", availableAt: "2026-12-18T18:01:00Z", complete: true, supersedes: null, sessionKind: "half-day" });
    expect(marks.series("SPY", ["2026-12-17", "2026-12-18"], "2026-12-18T19:00:00Z")).toMatchObject({ available: true, distributionsIncluded: false, points: [{ splitAdjustedClose: "100.00000000" }, { splitAdjustedClose: "102.00000000", sessionClose: "2026-12-18T18:00:00Z" }] });
    expect(marks.series("SPY", ["2026-12-17", "2026-12-18", "2026-12-21"], "2026-12-21T22:00:00Z")).toMatchObject({ available: false, reason: "MISSING_MARK:2026-12-21" });
    marks.add({ id: "m2-corrected", symbol: "SPY", sessionDate: "2026-12-18", sessionClose: "2026-12-18T18:00:00Z", rawClose: "50", splitFactor: "2", distributionUsd: "0", adjustment: "split", availableAt: "2026-12-19T15:00:00Z", complete: true, supersedes: "m2", sessionKind: "half-day" });
    expect(marks.series("SPY", ["2026-12-17", "2026-12-18"], "2026-12-18T19:00:00Z").points[1]!.revisionId).toBe("m2");
    expect(marks.series("SPY", ["2026-12-17", "2026-12-18"], "2026-12-19T16:00:00Z").points[1]!.revisionId).toBe("m2-corrected");

    const reports = new ReportRevisionArchive<{ ending: string }>();
    reports.add({ periodId: "2026-12-18", revision: 1, sourceIds: ["m2", "cost-1"], correctedFields: [], correctionReason: null, data: { ending: "100010" } });
    reports.add({ periodId: "2026-12-18", revision: 2, sourceIds: ["m2-corrected", "late-cost-2"], correctedFields: ["ending", "SPY"], correctionReason: "late cost and corrected mark", data: { ending: "100009" } });
    expect(reports.history("2026-12-18")).toHaveLength(2);
  });
});
