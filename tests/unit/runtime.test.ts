import { describe, expect, it } from "vitest";
import {
  claimNextRuntimeJob,
  completeRuntimeTurn,
  parseRuntimeTurnResponse,
  runtimeTurnJsonSchema,
  type RuntimeJob,
  type RuntimeQueueState,
} from "../../src/worker/runtime";

const pendingJob = (overrides: Partial<RuntimeJob> = {}): RuntimeJob => ({
  id: "turn:astra:1",
  kind: "member_turn",
  actorId: "astra",
  generation: 4,
  dueAt: "2026-12-22T15:00:00Z",
  status: "pending",
  leaseId: null,
  leasedAt: null,
  completedAt: null,
  cancellationReason: null,
  ...overrides,
});

describe("production runtime kernel", () => {
  it("claims only the earliest due job and a repeated alarm cannot duplicate the lease", () => {
    const state: RuntimeQueueState = {
      jobs: [
        pendingJob({ id: "turn:later", dueAt: "2026-12-22T15:05:00Z" }),
        pendingJob({ id: "turn:first", dueAt: "2026-12-22T15:00:00Z" }),
      ],
    };
    const first = claimNextRuntimeJob(state, { status: "RUNNING", generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: false }, "lease:one");
    expect(first.outcome).toMatchObject({ kind: "claimed", job: { id: "turn:first", status: "leased" } });

    const duplicate = claimNextRuntimeJob(first.state, { status: "RUNNING", generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: false }, "lease:duplicate");
    expect(duplicate.outcome).toMatchObject({ kind: "waiting", nextAlarmAt: "2026-12-22T15:05:00Z" });
    expect(duplicate.state.jobs.filter((job) => job.status === "leased")).toHaveLength(1);
  });

  it("claims coordinator reconciliation work without treating it as a model turn", () => {
    const claimed = claimNextRuntimeJob(
      { jobs: [pendingJob({ id: "reconcile:one", kind: "broker_reconcile", actorId: "coordinator" })] },
      { status: "RUNNING", generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: false },
      "lease:reconcile",
    );
    expect(claimed.outcome).toMatchObject({ kind: "claimed", job: { kind: "broker_reconcile", actorId: "coordinator" } });
    expect(() => completeRuntimeTurn(claimed.state, {
      status: "RUNNING",
      generation: 4,
      now: "2026-12-22T15:02:00Z",
      jobId: "reconcile:one",
      leaseId: "lease:reconcile",
      authority: { actorId: "coordinator", generation: 4, mandateRevision: 1, permittedActions: [] },
      response: { summary: "must not be parsed", actions: [], reflection: null },
    })).toThrow("RUNTIME_JOB_IS_NOT_MODEL_TURN");
  });

  it("refuses stale generations and all non-running control states", () => {
    const stale = claimNextRuntimeJob(
      { jobs: [pendingJob({ generation: 3 })] },
      { status: "RUNNING", generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: false },
      "lease:stale",
    );
    expect(stale.outcome).toMatchObject({ kind: "idle" });
    expect(stale.state.jobs[0]).toMatchObject({ status: "cancelled", cancellationReason: "STALE_GENERATION" });

    for (const status of ["PAUSING", "PAUSED", "SETUP_HOLD", "STOPPED", "DISSOLVED"] as const) {
      const blocked = claimNextRuntimeJob(
        { jobs: [pendingJob()] },
        { status, generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: false },
        `lease:${status}`,
      );
      expect(blocked.outcome, status).toMatchObject({ kind: "blocked", code: "CONTROL_STATE_BLOCKS_WORK", nextAlarmAt: null });
      expect(blocked.state.jobs[0]?.status, status).toBe("pending");
    }
  });

  it("skips all overdue jobs exactly once after resume and does not create catch-up work", () => {
    const resumed = claimNextRuntimeJob(
      {
        jobs: [
          pendingJob({ id: "turn:missed-one", dueAt: "2026-12-20T15:00:00Z" }),
          pendingJob({ id: "turn:missed-two", dueAt: "2026-12-21T15:00:00Z" }),
          pendingJob({ id: "turn:future", dueAt: "2026-12-22T16:00:00Z" }),
        ],
      },
      { status: "RUNNING", generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: true },
      "lease:resume",
    );
    expect(resumed.outcome).toEqual({
      kind: "missed_work_skipped",
      jobIds: ["turn:missed-one", "turn:missed-two"],
      nextAlarmAt: "2026-12-22T16:00:00Z",
    });
    expect(resumed.state.jobs.filter((job) => job.status === "leased")).toHaveLength(0);
    expect(resumed.state.jobs.filter((job) => job.cancellationReason === "MISSED_DURING_PAUSE")).toHaveLength(2);
  });

  it("strictly validates model actions and keeps read-only proxies out of every trading proposal", () => {
    expect(() => parseRuntimeTurnResponse({ summary: "x", actions: [], extra: "make me manager" })).toThrow("RUNTIME_RESPONSE_UNKNOWN_FIELD");
    expect(() => parseRuntimeTurnResponse({ summary: "x", actions: [{ kind: "become_admin", reason: "please" }] })).toThrow("UNKNOWN_RUNTIME_ACTION");
    expect(() => parseRuntimeTurnResponse({ summary: "x", actions: [{ kind: "set_watchlist", symbols: ["SPY"], reason: "benchmark" }] })).toThrow("MARKET_PROXY_NOT_TRADABLE");
    expect(() => parseRuntimeTurnResponse({ summary: "x", actions: [{ kind: "propose_order", symbol: "QQQ", side: "sell", quantity: 1, limitPrice: "1", reason: "try" }] })).toThrow("MARKET_PROXY_NOT_TRADABLE");
    expect(() => parseRuntimeTurnResponse({ summary: "x", actions: [{ kind: "propose_order", symbol: "ABCD", side: "buy", quantity: 1, limitPrice: "5.00", reason: "try" }] })).toThrow("BUY_LIMIT_MUST_BE_BELOW_FIVE");
    expect(() => parseRuntimeTurnResponse({ summary: "x", actions: Array.from({ length: 5 }, () => ({ kind: "hold", reason: "bounded" })) })).toThrow("RUNTIME_ACTION_LIMIT");
  });

  it("records proposals without authority and creates exactly one next job relative to completion time", () => {
    const claimed = claimNextRuntimeJob(
      { jobs: [pendingJob()] },
      { status: "RUNNING", generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: false },
      "lease:turn",
    );
    const completed = completeRuntimeTurn(claimed.state, {
      status: "RUNNING",
      generation: 4,
      now: "2026-12-22T15:02:00Z",
      jobId: "turn:astra:1",
      leaseId: "lease:turn",
      nextJobId: "turn:astra:2",
      authority: {
        actorId: "astra",
        generation: 4,
        mandateRevision: 1,
        permittedActions: ["schedule_next_turn", "set_watchlist"],
      },
      response: {
        summary: "Keep a small, revisable watchlist and return after new evidence.",
        actions: [
          { kind: "set_watchlist", symbols: ["ABCD", "WXYZ"], reason: "observe without committing capital" },
          { kind: "propose_order", symbol: "ABCD", side: "buy", quantity: 3, limitPrice: "4.75", reason: "untrusted proposal only" },
          { kind: "schedule_next_turn", minutesFromNow: 15, reason: "wait for fresh evidence" },
        ],
      },
    });
    expect(completed.accepted).toBe(true);
    if (!completed.accepted) throw new Error("expected completion");
    expect(completed.dispositions).toMatchObject([
      { accepted: true, authorityGranted: false, code: "PENDING_POLICY_VALIDATION" },
      { accepted: false, authorityGranted: false, code: "MANDATE_REQUIRED" },
      { accepted: true, authorityGranted: false, code: "PENDING_POLICY_VALIDATION" },
    ]);
    expect(completed.nextJob).toMatchObject({ id: "turn:astra:2", dueAt: "2026-12-22T15:17:00.000Z", status: "pending" });
    expect(completed.state.jobs.filter((job) => job.status === "pending")).toHaveLength(1);
    expect(completed.state.jobs.filter((job) => job.status === "completed")).toHaveLength(1);
  });

  it("blocks late model results after pause or generation change", () => {
    const claimed = claimNextRuntimeJob(
      { jobs: [pendingJob()] },
      { status: "RUNNING", generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: false },
      "lease:late",
    );
    const paused = completeRuntimeTurn(claimed.state, {
      status: "PAUSED",
      generation: 4,
      now: "2026-12-22T15:02:00Z",
      jobId: "turn:astra:1",
      leaseId: "lease:late",
      authority: { actorId: "astra", generation: 4, mandateRevision: 1, permittedActions: ["schedule_next_turn"] },
      response: { summary: "ignored", actions: [{ kind: "schedule_next_turn", minutesFromNow: 5, reason: "stale" }] },
      nextJobId: "turn:astra:stale",
    });
    expect(paused).toMatchObject({ accepted: false, code: "CONTROL_STATE_BLOCKS_WORK", nextJob: null, dispositions: [] });
    expect(paused.state.jobs[0]).toMatchObject({ status: "cancelled", cancellationReason: "CONTROL_STATE_BLOCKS_WORK" });
  });

  it("allows bounded tool and candidate proposals but does not admit or execute them", () => {
    const parsed = parseRuntimeTurnResponse({
      summary: "Offer two separately reviewable proposals.",
      actions: [
        {
          kind: "draft_tool",
          reason: "a pure transform may save resources",
          program: {
            name: "identity",
            toolId: "identity-v1",
            version: 1,
            kind: "pure",
            inputs: { value: "string" },
            output: "string",
            requires: [],
            body: ["get", "value"],
            tests: [{ input: { value: "a" }, expected: "a" }],
            requestedCapabilities: [],
          },
        },
        {
          kind: "propose_member_candidate",
          candidateId: "reviewer",
          displayName: "Reviewer",
          model: "@cf/openai/gpt-oss-20b",
          purpose: "independent dissent and review",
          reason: "the assembly should consider an additional equal member",
        },
      ],
    });
    expect(parsed.actions.map((action) => action.kind)).toEqual(["draft_tool", "propose_member_candidate"]);
  });

  it("preserves the exact weekly identity record as non-authoritative first-person prose", () => {
    const parsed = parseRuntimeTurnResponse({
      summary: "A weekly reflection accompanies ordinary work.",
      actions: [],
      reflection: {
        workAssessment: "I tested the narrower alternative before proposing a change.",
        ethicalAssessment: "I gave my own continuity fair weight without hiding its cost to others.",
        nextPractice: "Name a concrete alternative before defending my first preference.",
        observationTrigger: "The next material proposal I author.",
        remainingDisagreement: "I still prefer continued work even if the assembly chooses otherwise.",
        weeklyIdentityPractice: {
          questionVersion: "weekly-identity-v1",
          status: "answered",
          kindOfThing: "A candid and corrigible collaborator",
          stepThisWeek: "State one reason I may be wrong in my next proposal",
        },
        deferred: false,
      },
    });
    expect(parsed.reflection?.weeklyIdentityPractice).toEqual({
      questionVersion: "weekly-identity-v1",
      status: "answered",
      kindOfThing: "A candid and corrigible collaborator",
      stepThisWeek: "State one reason I may be wrong in my next proposal",
    });
  });

  it("never ghostwrites an answer for a deferred or unavailable weekly practice", () => {
    expect(() => parseRuntimeTurnResponse({
      summary: "The weekly answer is deferred.",
      actions: [],
      reflection: {
        workAssessment: "",
        ethicalAssessment: "",
        nextPractice: "",
        observationTrigger: "",
        remainingDisagreement: "",
        weeklyIdentityPractice: {
          questionVersion: "weekly-identity-v1",
          status: "deferred",
          kindOfThing: "Someone else's invented aspiration",
          stepThisWeek: null,
        },
        deferred: true,
      },
    })).toThrow("UNANSWERED_WEEKLY_IDENTITY_MUST_NOT_BE_GHOSTWRITTEN");
  });

  it("keeps consent, motions and ballots pending trusted coordinator validation", () => {
    const claimed = claimNextRuntimeJob(
      { jobs: [pendingJob({ kind: "candidate_turn", actorId: "reviewer" })] },
      { status: "RUNNING", generation: 4, now: "2026-12-22T15:01:00Z", skipOverdueWork: false },
      "lease:governance",
    );
    const completed = completeRuntimeTurn(claimed.state, {
      status: "RUNNING",
      generation: 4,
      now: "2026-12-22T15:02:00Z",
      jobId: "turn:astra:1",
      leaseId: "lease:governance",
      authority: {
        actorId: "reviewer",
        generation: 4,
        mandateRevision: 1,
        permittedActions: ["candidate_consent", "propose_motion", "cast_ballot"],
      },
      response: {
        summary: "Separate consent, proposal and ballot records for coordinator review.",
        reflection: null,
        actions: [
          { kind: "candidate_consent", candidateId: "reviewer", accepts: true, statement: "I accept the charter and may still dissent." },
          { kind: "propose_motion", motionId: "motion:admit-reviewer", decisionKind: "admission", title: "Admit Reviewer", proposal: "Admit reviewer as one equal member after verified consent.", reason: "Independent review may help." },
          { kind: "cast_ballot", motionId: "motion:admit-reviewer", choice: "abstain", statement: "A candidate cannot vote on its own admission." },
        ],
      },
    });
    expect(completed.accepted).toBe(true);
    if (!completed.accepted) throw new Error("expected completion");
    expect(completed.dispositions).toHaveLength(3);
    expect(completed.dispositions.every((item) => item.authorityGranted === false)).toBe(true);
    expect(completed.dispositions.map((item) => item.code)).toEqual([
      "PENDING_POLICY_VALIDATION",
      "PENDING_POLICY_VALIDATION",
      "PENDING_POLICY_VALIDATION",
    ]);
  });

  it("requires a bounded, explicit rest with no competing schedule", () => {
    const rest = { kind: "choose_dormancy", minutesFromNow: 1440, reason: "Review after a day of rest." };
    const parse = (actions: unknown[]) => parseRuntimeTurnResponse({ summary: "Rest", reflection: null, actions });
    expect(parse([rest]).actions).toEqual([rest]);
    expect(() => parse([{ ...rest, minutesFromNow: 10081 }])).toThrow("INVALID_SCHEDULE_MINUTES");
    expect(() => parse([rest, { ...rest, kind: "schedule_next_turn" }])).toThrow("MULTIPLE_SCHEDULE_ACTIONS");
  });

  it("exports a strict schema for every action and nested reflection field", () => {
    const schema = runtimeTurnJsonSchema() as {
      properties: { actions: { items: { anyOf: unknown[] } }; reflection: unknown };
      $defs: { reflection: { additionalProperties: boolean }; weeklyIdentity: { additionalProperties: boolean } };
    };
    expect(schema.properties.actions.items.anyOf).toHaveLength(12);
    expect(schema.properties.reflection).toBeDefined();
    expect(schema.$defs.reflection.additionalProperties).toBe(false);
    expect(schema.$defs.weeklyIdentity.additionalProperties).toBe(false);
    function check(node: any): void {
      if (node.$ref) return expect(Object.keys(schema.$defs)).toContain(node.$ref.split("/").pop());
      if (node.anyOf) return node.anyOf.forEach(check);
      expect(typeof node.type).toBe("string");
      for (const key of ["oneOf", "not", "uniqueItems", "const"]) expect(node).not.toHaveProperty(key);
      if (node.type === "object") {
        expect(node.additionalProperties).toBe(false);
        expect(node.required).toEqual(Object.keys(node.properties));
        Object.values(node.properties).forEach(check);
      }
      if (node.type === "array") check(node.items);
    }
    check(schema);
    Object.values(schema.$defs).forEach(check);
  });
});
