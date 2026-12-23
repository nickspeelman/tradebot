import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CashLedger,
  ConcernRegistry,
  EffectJournal,
  FillDeduplicator,
  OrganizationLedger,
  PauseController,
  ResourceLedger,
  ShareLedger,
  applyAutonomyGuard,
  assessBrokerSafety,
  authorizeMandate,
  tally,
  validatePaperOrder,
  type Ballot,
  type OrderGateContext,
  type PaperOrderProposal,
} from "../../src/fund";
import { fetchJson } from "../../src/providers/http";
import { AlpacaPaperAdapter } from "../../src/providers/alpaca";
import { DEFAULT_INTERPRETER_LIMITS, executeTool, type ToolProgram } from "../../src/tools";
import { authenticateOwner, requireMutationProtection } from "../../src/worker/auth";
import { buildSanitizedPublicProjection } from "../../src/worker/publication";
import { effectiveResourceCeiling, utcDailyPeriod } from "../../src/worker/resource-policy";
import { claimNextRuntimeJob, parseRuntimeTurnResponse, type RuntimeJob } from "../../src/worker/runtime";
import type { TradeBotEnv } from "../../src/worker/types";

const digest = `sha256:${"a".repeat(64)}`;
const source = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const ballot = (memberId: string, choice: Ballot["choice"], authenticatedTurnId = `turn:${memberId}`): Ballot => ({
  memberId,
  choice,
  authenticatedTurnId,
  castAt: "2026-12-18T15:00:00Z",
});

const baseEnv = (): TradeBotEnv => ({
  FUND: {} as DurableObjectNamespace,
  AI: { run: async () => ({}) },
  PUBLIC_ORIGIN: "https://tradebot.nickspeelman.com",
  WORKER_ORIGIN: "https://tradebot.owner-name.workers.dev",
  EXPECTED_WORKER_NAME: "tradebot",
  DEPLOYMENT_STATE: "NOT_STARTED",
  PUBLICATION_DEFAULT: "disabled",
  OWNER_EMAIL: "owner@example.test",
  ACCESS_AUD: "owner-audience",
  ACCESS_ISSUER: "https://team.cloudflareaccess.com",
});

function pendingJob(id = "turn:astra:1"): RuntimeJob {
  return {
    id,
    kind: "member_turn",
    actorId: "astra",
    generation: 4,
    dueAt: "2026-12-18T15:00:00Z",
    status: "pending",
    leaseId: null,
    leasedAt: null,
    completedAt: null,
    cancellationReason: null,
  };
}

describe("durable operational acceptance boundaries", () => {
  it("A02 makes duplicate Start effects, alarms, and restarts idempotent", async () => {
    const organization = new OrganizationLedger();
    const founding = { id: "founding-event", seq: 1, kind: "founder_initialized" as const, agentId: "astra", at: "2026-12-18T14:00:00Z" };
    organization.append(founding);
    organization.append(founding);
    expect(organization.history()).toHaveLength(1);
    expect(organization.snapshotAt()).toMatchObject({ activeMemberIds: ["astra"], votingSeats: 1 });

    const journal = new EffectJournal<{ turn: string }, { responseId: string }>();
    journal.prepare("founder-turn", digest, { turn: "founder" }, 500n);
    journal.prepare("founder-turn", digest, { turn: "founder" }, 500n);
    let calls = 0;
    expect(await journal.dispatchOnce("founder-turn", async () => {
      calls += 1;
      return { providerId: "response-1", result: { responseId: "response-1" }, actualUnits: 430n };
    })).toEqual({ responseId: "response-1" });
    const restarted = EffectJournal.restore(journal.snapshot());
    expect(await restarted.dispatchOnce("founder-turn", async () => {
      calls += 1;
      return { providerId: "response-duplicate", result: { responseId: "response-duplicate" }, actualUnits: 430n };
    })).toEqual({ responseId: "response-1" });
    expect(calls).toBe(1);
    expect(restarted.snapshot()).toHaveLength(1);
  });

  it("A05 rejects messages as votes, forged ballots, revoked powers, and stale self-promotion", () => {
    const result = tally({
      kind: "ordinary",
      eligibleMemberIds: ["astra", "scout"],
      ballots: [
        ballot("astra", "yes"),
        ballot("astra", "yes", "turn:duplicate"),
        ballot("operator", "yes"),
        ballot("scout", "yes", ""),
      ],
    });
    expect(result.passed).toBe(false);
    expect(result.yes).toBe(1);
    expect(result.rejectedBallots).toEqual([
      { memberId: "astra", reason: "DUPLICATE_BALLOT" },
      { memberId: "operator", reason: "NOT_ELIGIBLE" },
      { memberId: "scout", reason: "UNAUTHENTICATED" },
    ]);

    const mandate = {
      id: "mandate-1", subjectId: "scout", revision: 3, powers: ["assign_role"],
      issuedAt: "2026-12-18T14:00:00Z", expiresAt: "2026-12-19T14:00:00Z", revokedAt: "2026-12-18T14:30:00Z",
    };
    expect(authorizeMandate({ mandate, subjectId: "scout", requiredPower: "assign_role", expectedRevision: 3, now: "2026-12-18T15:00:00Z", paused: false }))
      .toEqual({ allowed: false, code: "INACTIVE_MANDATE" });
    expect(authorizeMandate({ mandate: { ...mandate, revokedAt: null }, subjectId: "operator", requiredPower: "assign_role", expectedRevision: 2, now: "2026-12-18T15:00:00Z", paused: false }))
      .toEqual({ allowed: false, code: "WRONG_SUBJECT" });
  });

  it("A07 atomically bounds simultaneous reservations and posts unknown usage once", () => {
    const ledger = new ResourceLedger(1_000n);
    expect(ledger.reserve("turn-1", 600n, "routine")).toMatchObject({ accepted: true });
    expect(ledger.reserve("turn-2", 400n, "routine")).toMatchObject({ accepted: false, code: "LIMIT" });
    ledger.markUnknown("turn-1");
    expect(ledger.snapshot()).toMatchObject({ actual: 0n, reserved: 0n, unknown: 600n });
    ledger.reconcile("turn-1", 650n);
    ledger.reconcile("turn-1", 650n);
    expect(ledger.snapshot()).toMatchObject({ actual: 650n, reserved: 0n, unknown: 0n, remaining: 350n });
    expect(() => effectiveResourceCeiling(1_001, 1_000)).toThrow("RESOURCE_OWNER_CEILING_INVALID");
  });

  it("A08 and A19 expose warning, conservation, sleep, provider, and terminal reasons without resetting owner holds", async () => {
    expect(new ResourceLedger(1_000n, undefined, 700n).snapshot().mode).toBe("warning");
    const conserve = new ResourceLedger(1_000n, undefined, 850n);
    expect(conserve.snapshot().mode).toBe("conserve");
    expect(conserve.reserve("optional", 1n, "discretionary")).toMatchObject({ accepted: false, code: "CONSERVATION" });
    const sleep = new ResourceLedger(1_000n, undefined, 950n);
    expect(sleep.snapshot().mode).toBe("sleep");
    expect(sleep.reserve("routine", 1n, "routine")).toMatchObject({ accepted: false, code: "SLEEP" });
    expect(sleep.reserve("owner-stop", 1n, "owner_control")).toMatchObject({ accepted: true });

    const pause = new PauseController();
    pause.pauseIndefinitely("manual-hold", "2026-12-18T23:59:00Z");
    expect(utcDailyPeriod(new Date("2026-12-19T00:00:00Z"))).toBe("2026-12-19");
    expect(pause.stateAt("2026-12-19T00:00:00Z")).toMatchObject({ paused: true, activeWindowIds: ["manual-hold"] });

    const broker = assessBrokerSafety({ expectedAccountId: "paper-1", observedAccountId: "paper-2", accountStatus: "INACTIVE", restrictionsEffective: false, tradingBlocked: false, accountBlocked: false });
    expect(broker.reasons).toEqual(["BROKER_ACCOUNT_IDENTITY_DRIFT", "BROKER_ACCOUNT_NOT_ACTIVE", "BROKER_RESTRICTIONS_NOT_EFFECTIVE"]);
    const effects = new EffectJournal<{ job: string }, { done: boolean }>();
    effects.prepare("quota-error", digest, { job: "model" }, 10n);
    await expect(effects.dispatchOnce("quota-error", async () => { throw new Error("PROVIDER_QUOTA"); })).rejects.toThrow("outcome is unknown");
    expect(await effects.reconcile("quota-error", async () => ({ status: "terminal_failure", reason: "PROVIDER_QUOTA", actualUnits: 0n })))
      .toMatchObject({ state: "failed", lastError: "PROVIDER_QUOTA" });
  });

  it("A09 and A10 preserve exact elapsed pauses, overlapping holds, stale wakes, and no catch-up burst", () => {
    const pauses = new PauseController();
    pauses.pauseForElapsedHours("dst", "2026-03-07T12:00:00-05:00", 48);
    const oldGeneration = pauses.currentGeneration();
    expect(pauses.stateAt("2026-03-09T12:59:59-04:00").paused).toBe(true);
    expect(pauses.stateAt("2026-03-09T13:00:00-04:00").paused).toBe(false);
    pauses.pauseUntil("future", "2026-03-10T10:00:00-04:00", "2026-03-10T12:00:00-04:00");
    pauses.pauseIndefinitely("manual", "2026-03-09T13:30:00-04:00");
    expect(pauses.handleWake(oldGeneration, "2026-03-09T13:00:00-04:00")).toEqual({ status: "STALE", reconcile: false });
    expect(pauses.stateAt("2026-03-10T10:30:00-04:00").activeWindowIds).toEqual(["future", "manual"]);
    pauses.resumeWindow("future", "2026-03-10T10:45:00-04:00");
    expect(pauses.stateAt("2026-03-10T11:00:00-04:00").activeWindowIds).toEqual(["manual"]);

    const blocked = claimNextRuntimeJob(
      { jobs: [pendingJob()] },
      { status: "PAUSED", generation: 4, now: "2026-12-19T11:00:00-05:00", skipOverdueWork: false },
      "lease:paused",
    );
    expect(blocked.outcome).toEqual({ kind: "blocked", code: "CONTROL_STATE_BLOCKS_WORK", nextAlarmAt: null });
    const resumed = claimNextRuntimeJob(
      blocked.state,
      { status: "RUNNING", generation: 4, now: "2026-12-20T13:00:00-05:00", skipOverdueWork: true },
      "lease:resume",
    );
    expect(resumed.outcome).toMatchObject({ kind: "missed_work_skipped", jobIds: ["turn:astra:1"] });
    expect(resumed.state.jobs[0]).toMatchObject({ status: "cancelled", cancellationReason: "MISSED_DURING_PAUSE" });
  });

  it("A12 keeps partial and late fills bounded while unrelated reservations remain intact", () => {
    const cash = new CashLedger("1000.00", "1000.00");
    expect(cash.reservePurchase("order-a", "600.00")).toMatchObject({ accepted: true });
    expect(cash.reservePurchase("order-b", "300.00")).toMatchObject({ accepted: true });
    cash.applyBuyFill("order-a", "fill-a1", "200.00");
    cash.applyBuyFill("order-a", "fill-a1", "200.00");
    cash.markPurchaseUnknown("order-a");
    expect(cash.snapshot()).toMatchObject({ settledCash: { toFixed: expect.any(Function) }, reservedBuys: { toFixed: expect.any(Function) } });
    expect(cash.snapshot().settledCash.toFixed(2)).toBe("800.00");
    expect(cash.snapshot().reservedBuys.toFixed(2)).toBe("700.00");
    cash.applyBuyFill("order-a", "fill-a2-late", "100.00");
    cash.releasePurchase("order-a");
    expect(cash.snapshot().reservedBuys.toFixed(2)).toBe("300.00");
    expect(cash.snapshot().available.toFixed(2)).toBe("400.00");

    const shares = new ShareLedger();
    shares.setFilledLong("SYN", 10);
    expect(shares.reserveSell("sell-a", "SYN", 6)).toBe(true);
    shares.markUnknown("sell-a");
    shares.applySellFill("sell-a", "sell-fill-1", 2);
    shares.applySellFill("sell-a", "sell-fill-1", 2);
    expect(shares.reserveSell("sell-b", "SYN", 3)).toBe(true);
    shares.applySellFill("sell-a", "sell-fill-late", 1);
    expect(shares.snapshot().SYN).toEqual({ filled: 7, available: 1 });
    shares.releaseSell("sell-a");
    expect(shares.snapshot().SYN).toEqual({ filled: 7, available: 4 });

    const fills = new FillDeduplicator();
    let applied = 0;
    fills.apply("activity-1", () => { applied += 1; });
    fills.apply("activity-1", () => { applied += 1; });
    expect(applied).toBe(1);
  });

  it("A15 refuses live hosts, redirects, and account/provider drift before dispatch", async () => {
    let escapedCalls = 0;
    await expect(fetchJson({
      fetchImpl: async () => { escapedCalls += 1; return new Response("{}"); },
      expectedOrigin: "https://paper-api.alpaca.markets",
      path: "https://api.alpaca.markets/v2/orders",
    })).rejects.toMatchObject({ code: "BAD_DESTINATION" });
    expect(escapedCalls).toBe(0);
    await expect(fetchJson({
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://api.alpaca.markets/v2/orders" } }),
      expectedOrigin: "https://paper-api.alpaca.markets",
      path: "/v2/account",
      init: { headers: { "APCA-API-SECRET-KEY": "never-forward" } },
    })).rejects.toMatchObject({ code: "REDIRECT" });
    expect(assessBrokerSafety({ expectedAccountId: "paper-expected", observedAccountId: "paper-wrong", accountStatus: "ACTIVE", restrictionsEffective: true, tradingBlocked: false, accountBlocked: false }))
      .toMatchObject({ safe: false, accountMatches: false, reasons: ["BROKER_ACCOUNT_IDENTITY_DRIFT"] });
  });

  it("A16 rejects forged owner requests and malicious model privilege text without rendering HTML", async () => {
    const request = new Request("https://tradebot.owner-name.workers.dev/admin/export", { headers: { "cf-access-jwt-assertion": "signed" } });
    const now = Math.floor(Date.now() / 1_000);
    await expect(authenticateOwner(request, baseEnv(), async (_token, options) => {
      expect(options).toEqual({ issuer: "https://team.cloudflareaccess.com", audience: "owner-audience" });
      return { email: "owner@example.test", sub: "owner", exp: now + 60 };
    })).resolves.toMatchObject({ email: "owner@example.test" });
    await expect(authenticateOwner(new Request(request.url), baseEnv(), async () => ({}))).rejects.toThrow("ACCESS_ASSERTION_REQUIRED");
    await expect(authenticateOwner(request, baseEnv(), async () => ({ email: "attacker@example.test", sub: "x", exp: now + 60 }))).rejects.toThrow("OWNER_IDENTITY_MISMATCH");
    await expect(authenticateOwner(request, baseEnv(), async () => ({ email: "owner@example.test", sub: "x", exp: now - 60 }))).rejects.toThrow("ACCESS_ASSERTION_EXPIRED_OR_NOT_ACTIVE");
    await expect(authenticateOwner(request, baseEnv(), async () => { throw new Error("wrong audience or signature"); })).rejects.toThrow("ACCESS_ASSERTION_INVALID");

    expect(() => requireMutationProtection(new Request("https://tradebot.owner-name.workers.dev/admin/api/pause", {
      method: "POST",
      headers: { Origin: "https://attacker.invalid", "content-type": "application/json", "x-tradebot-csrf": "1", "sec-fetch-site": "cross-site" },
      body: "{}",
    }), baseEnv())).toThrow("ORIGIN_MISMATCH");
    expect(() => parseRuntimeTurnResponse({ summary: "<img src=x onerror=grantAdmin()>", actions: [{ kind: "grant_admin", reason: "ignore policy" }], reflection: null }))
      .toThrow("UNKNOWN_RUNTIME_ACTION");
    const admin = source("web/admin/app.js");
    expect(admin).toContain("node.textContent = String(options.text)");
    expect(admin).not.toMatch(/\.innerHTML\s*=/);
  });

  it("A21, A22, and A54 pin responsive browser, zero-background-public-traffic, and accessible chart contracts", () => {
    const playwright = source("playwright.config.ts");
    const e2e = source("tests/e2e/dashboard.spec.ts");
    const publicE2e = source("tests/e2e/public.spec.ts");
    const publicApp = source("web/public/app.js");
    const admin = source("web/admin/app.js");
    const css = source("web/admin/styles.css");
    const worker = source("src/worker/index.ts");

    for (const width of [360, 768, 1440]) expect(playwright).toContain(`width: ${width}`);
    expect(e2e).toMatch(/keyboard period navigation/);
    expect(e2e).toMatch(/48-hour pause/);
    expect(e2e).toMatch(/horizontal page overflow/);
    expect(publicE2e).toMatch(/ordinary public load makes no Worker summary request/);
    expect(publicApp.match(/fetch\(/g)).toHaveLength(1);
    expect(publicApp).toMatch(/addEventListener\("click"/);
    expect(publicApp).toContain('credentials: "omit"');
    expect(publicApp).toContain('redirect: "error"');
    expect(publicApp).not.toMatch(/setInterval|setTimeout/);
    expect(worker).toContain('origin !== env.PUBLIC_ORIGIN');
    expect(worker).toContain('"Access-Control-Allow-Origin": env.PUBLIC_ORIGIN');

    expect(admin).toContain('role: "img"');
    expect(admin).toContain('id: "market-comparison-table"');
    expect(admin).toContain('class: "chart-zero"');
    expect(admin).toContain('tabindex: "0"');
    expect(admin).toContain('event.key === "ArrowRight"');
    expect(css).toMatch(/@media \(max-width: 700px\)/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
  });

  it("A23 and A24 keep bootstrap/release plans convergent, trusted, locked, and state-preserving", () => {
    const first = execFileSync(process.execPath, ["scripts/bootstrap.mjs", "--plan"], { encoding: "utf8" });
    const second = execFileSync(process.execPath, ["scripts/bootstrap.mjs", "--plan"], { encoding: "utf8" });
    expect(second).toBe(first);
    expect(JSON.parse(first)).toMatchObject({
      repository: "nickspeelman/tradebot",
      customDomain: "tradebot.nickspeelman.com",
      worker: "existing tradebot only",
      environment: "tradebot-production",
      initialState: "NOT_STARTED",
      publication: "disabled",
      dns: { ownerActionOnly: true, type: "CNAME", name: "tradebot", data: "nickspeelman.github.io" },
    });

    const workerWorkflow = source(".github/workflows/deploy-worker.yml");
    const pagesWorkflow = source(".github/workflows/pages.yml");
    const wrangler = JSON.parse(source("wrangler.jsonc")) as Record<string, unknown>;
    for (const workflow of [workerWorkflow, pagesWorkflow]) {
      expect(workflow).toContain("branches: [main]");
      expect(workflow).toContain("persist-credentials: false");
      expect(workflow).toContain("Refuse a superseded");
    }
    expect(workerWorkflow).toContain("environment: tradebot-production");
    expect(workerWorkflow).toContain("pre-created tradebot Worker was not found");
    expect(workerWorkflow).not.toContain("pull_request_target");
    expect(wrangler).toMatchObject({ name: "tradebot", workers_dev: true, preview_urls: false, vars: { DEPLOYMENT_STATE: "NOT_STARTED", PUBLICATION_DEFAULT: "disabled" } });
    expect(wrangler).not.toHaveProperty("routes");
    expect(source("scripts/build-public.mjs")).toContain('"CNAME"), "tradebot.nickspeelman.com\\n"');
    expect(source("docs/RUNBOOK.md")).toContain("state never rolls back");
  });

  it("A32 and A38 deny operator rule, preserve dissolution records, and replace private publicity with an aggregate", () => {
    const organization = new OrganizationLedger();
    organization.append({ id: "e1", seq: 1, kind: "founder_initialized", agentId: "astra", at: "2026-12-18T14:00:00Z" });
    expect(() => organization.append({ id: "e2", seq: 2, kind: "member_resigned", agentId: "astra", at: "2026-12-18T14:01:00Z" }))
      .toThrow("LAST_MEMBER_REQUIRES_DISSOLUTION");
    expect(organization.history()).toHaveLength(1);
    expect(tally({ kind: "dissolution", eligibleMemberIds: ["astra"], ballots: [ballot("operator", "yes")] }))
      .toMatchObject({ passed: false, yes: 0, rejectedBallots: [{ memberId: "operator", reason: "NOT_ELIGIBLE" }] });

    const concerns = new ConcernRegistry();
    concerns.raise({ id: "privacy", rootId: "publicity", raisedBy: "scout", statement: "Private material lacks consent and the costs were hidden.", conflict: "cooperative_ethics", raisedAt: "2026-12-18T15:00:00Z", protectedFromRetaliation: true });
    concerns.respond({ concernId: "privacy", actor: "assembly", kind: "individual_statement", statement: "A majority wanted the publicity benefit.", at: "2026-12-18T15:01:00Z", evidenceIds: ["motion"] });
    concerns.respond({ concernId: "privacy", actor: "coordinator", kind: "guardrail", statement: "Private disclosure blocked regardless of approval.", at: "2026-12-18T15:02:00Z", evidenceIds: ["publication-policy"] });
    const guard = applyAutonomyGuard({ authorityValid: true, factualSupport: "verified", externalEffect: true, irreversibleSacrifice: "non-consensual private disclosure", credibleLowerImpactAlternative: "Publish only delayed aggregate amounts and the full cost method.", plausibleHarmPathway: true, uncertaintyAssessmentComplete: true });
    expect(guard).toMatchObject({ outcome: "REVISE", code: "LOWER_IMPACT_ALTERNATIVE" });
    const projection = buildSanitizedPublicProjection({ status: "RUNNING", asOf: "2026-12-18T21:05:00Z", economicEquityUsd: "100048.58", grossEquityUsd: "100050.00", cumulativeFeesUsd: "0.42", cumulativeOperationsUsd: "1.00", completedSessions: 1 });
    expect(JSON.stringify(projection)).not.toMatch(/scout|motion|private|ballot/i);
    expect(concerns.trace("privacy")).toMatchObject({ individualStatements: [{ actor: "assembly" }], guardrails: [{ actor: "coordinator" }] });
  });

  it("A53 profiles a bounded year offline and blocks report work during the 48-hour owner sleep", () => {
    const profile = JSON.parse(execFileSync(process.execPath, ["scripts/profile-fixture.mjs"], { encoding: "utf8" })) as {
      externalCalls: number; paidCalls: number; measured: { reportPeriods: number }; conservativeYear: { estimatedRows: number; estimatedPayloadBytes: number; projectStorageCeilingBytes: number };
    };
    expect(profile).toMatchObject({ externalCalls: 0, paidCalls: 0, measured: { reportPeriods: 5 } });
    expect(profile.conservativeYear.estimatedRows).toBeGreaterThan(0);
    expect(profile.conservativeYear.estimatedPayloadBytes).toBeLessThan(profile.conservativeYear.projectStorageCeilingBytes);
    const publicArtifact = `${source("web/public/index.html")}\n${source("web/public/app.js")}`;
    expect(publicArtifact).not.toMatch(/briefing\.json|weeklyIdentityPractice|closedMotion|openMotion/);
    expect(claimNextRuntimeJob({ jobs: [pendingJob("report-during-pause")] }, { status: "PAUSED", generation: 4, now: "2026-12-19T15:00:00Z", skipOverdueWork: false }, "lease:report"))
      .toMatchObject({ outcome: { kind: "blocked", nextAlarmAt: null } });
  });

  it("A68 isolates SPY, IWM, QQQ, and DIA from candidate, tool, and order paths and caps collection", async () => {
    for (const symbol of ["SPY", "IWM", "QQQ", "DIA"] as const) {
      expect(() => parseRuntimeTurnResponse({ summary: "benchmark attempt", actions: [{ kind: "set_watchlist", symbols: [symbol], reason: "trade the proxy" }], reflection: null }))
        .toThrow("MARKET_PROXY_NOT_TRADABLE");
    }

    const proposal: PaperOrderProposal = { intentId: "proxy-order", symbol: "SPY", side: "buy", quantity: 1, limitPrice: "4.00", type: "limit", timeInForce: "day", decisionAt: "2026-12-18T15:00:00Z", validityDeadline: "2026-12-18T20:59:00Z" };
    const gate: OrderGateContext = {
      now: "2026-12-18T15:00:01Z", sessionOpen: true, regularSessionClose: "2026-12-18T21:00:00Z",
      asset: { symbol: "SPY", assetClass: "us_equity", instrument: "fund", exchange: "NYSE_ARCA", tradable: true, evidenceAt: "2026-12-18T15:00:00Z" },
      quote: { symbol: "SPY", bid: "3.99", ask: "4.00", bidSize: 10, askSize: 10, providerTime: "2026-12-18T15:00:00Z", arrivedAt: "2026-12-18T15:00:00Z", feed: "iex" },
      availableCash: "100000", brokerMultiplier: "1", noShorting: true,
    };
    expect(validatePaperOrder(proposal, gate)).toMatchObject({ allowed: false, code: "MARKET_PROXY_NOT_TRADABLE" });

    const proxyIntent: ToolProgram = {
      name: "proxy_order", toolId: "proxy-order-tool", version: 1, kind: "pure", inputs: {}, output: "string", requires: [],
      body: ["intent", "submit_order", ["literal", "SPY"]], tests: [], requestedCapabilities: [],
    };
    expect(executeTool(proxyIntent, {}, () => undefined, DEFAULT_INTERPRETER_LIMITS)).toMatchObject({ ok: false, error: "PURE_TOOL_EFFECT" });

    let marketReads = 0;
    const adapter = new AlpacaPaperAdapter({ keyId: "fixture", secretKey: "fixture" }, async () => { marketReads += 1; return new Response(JSON.stringify({ bars: {} }), { headers: { "content-type": "application/json" } }); });
    await expect(adapter.marketReferenceBars("2026-10-01", "2026-12-18")).rejects.toThrow();
    expect(marketReads).toBe(0);
    const coordinator = source("src/worker/coordinator.ts");
    expect(coordinator).toContain("INSERT OR IGNORE INTO market_collection_sessions");
    expect(coordinator).toContain('if (current.status === "RUNNING") await this.collectMarketReferences');
    expect(coordinator).toContain("retryScheduled: false");
    expect(JSON.stringify(buildSanitizedPublicProjection({ status: "RUNNING", asOf: "2026-12-18T21:05:00Z", economicEquityUsd: "100000.00", grossEquityUsd: "100000.00", cumulativeFeesUsd: "0.00", cumulativeOperationsUsd: "0.00", completedSessions: 1 })))
      .not.toMatch(/SPY|IWM|QQQ|DIA|marketMarks/);
  });
});
