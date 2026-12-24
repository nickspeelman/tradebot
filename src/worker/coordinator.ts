import { DurableObject } from "cloudflare:workers";
import { CONTRACT_DIGESTS, CONTRACT_DOCUMENTS, CONSTITUTION_VERSION } from "../generated/contracts";
import {
  PAPER_FEE_SCHEDULE_2026_12,
  aggregateDailyFees,
  conservativeRoundTripFeeHold,
} from "../fund/accounting";
import { buildTrustedContext, type ContextBuilderInput } from "../fund/context";
import { validateFollowThrough, type FollowThroughFinding } from "../fund/ethics";
import { authorizePaperOrder, type PaperOrderProposal } from "../fund/orders";
import { assessBrokerActivityWindow, assessBrokerSafety, validateCumulativeFilledQuantity } from "../fund/reconciliation";
import { planReflection, validateReflectionCadence, type ReflectionPromptPlan } from "../fund/reflection-scheduler";
import { decisionThreshold } from "../fund/governance";
import { completedSessionAtObservation, planSessionCloseReconciliation, resumeReconciliationAllowsRuntime, settlementDatesForTrades } from "../fund/session-close";
import {
  AlpacaPaperAdapter,
  openingCredit,
  openingCreditIssue,
  type AlpacaAsset,
  type AlpacaCalendarDay,
  type AlpacaOrder,
  type AlpacaQuote,
  type ReadinessResult,
} from "../providers/alpaca";
import { OpenAIAdapter, type OpenAIResponse } from "../providers/openai";
import { runWorkersAi, type WorkersAiModel } from "../providers/workers-ai";
import { buildLiveReportArchive, type LiveAccountSnapshot, type LiveActiveAgent, type LiveLedgerEvent, type LiveMarketMark, type LiveReportInput, type LiveWeeklyIdentityCoverage } from "../reports/live-report";
import { encodeReportHistoryCursor, parseReportHistoryCursor } from "../reports/history-cursor";
import { estimateInferenceNanodollars, estimateWorkersAiNeurons } from "../shared/model-catalog";
import { sha256Hex } from "../shared/sha256";
import { ToolRegistry } from "../tools/registry";
import {
  claimNextRuntimeJob,
  completeRuntimeTurn,
  parseRuntimeTurnResponse,
  runtimeTurnJsonSchema,
  type RuntimeAction,
  type RuntimeJob,
  type RuntimeJobKind,
  type RuntimeQueueState,
  type RuntimeTurnResponse,
} from "./runtime";
import {
  buildOpsChatDossier,
  opsChatAuthorityStillCurrent,
  opsChatStateAllowsInference,
  decodeOpsAnswer,
  nextTurnSubject,
  agentReplySchema,
  parseAgentReply,
  opsChatSchema,
  parseOpsChatBody,
  projectMotionProposal,
  projectToolEvidence,
  type OpsChatAnswer,
  type OpsChatBody,
  type OpsChatEvidenceCandidate,
} from "./ops-chat";
import { buildSanitizedPublicProjection, type SanitizedPublicProjection } from "./publication";
import { effectiveResourceCeiling, utcDailyPeriod, WORKERS_AI_DAILY_HARD_CEILING } from "./resource-policy";
import type { FundStatus, TradeBotEnv } from "./types";

interface FundProjection {
  readonly status: FundStatus;
  readonly revision: number;
  readonly generation: number;
  readonly runId: string | null;
  readonly accountId: string | null;
  readonly pauseUntil: string | null;
  readonly resumeStatus: FundStatus | null;
  readonly publicEnabled: boolean;
  readonly founderResponseId: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string;
}

interface StartBody { readonly applyRestrictions?: boolean; readonly retryRejectedFounder?: boolean }

// Only an explicit request validation rejection is evidence of no generation.
// A timeout, truncated error or unknown transport outcome retains its hold.
function invalidFounderSchema(message: unknown): boolean {
  const prefix = "Provider request failed (400): ";
  if (typeof message !== "string" || !message.startsWith(prefix)) return false;
  try {
    const { error } = JSON.parse(message.slice(prefix.length));
    return error?.code === "invalid_json_schema" && error.type === "invalid_request_error"
      && error.param === "text.format.schema";
  } catch { return false; }
}
interface PauseBody { readonly hours?: 1 | 12 | 24 | 48; readonly until?: string; readonly indefinite?: boolean }
interface WindowBody { readonly action?: "schedule" | "cancel"; readonly id?: string; readonly start?: string; readonly end?: string }

interface BrokerOrderRow {
  readonly [key: string]: SqlStorageValue;
  readonly client_order_id: string;
  provider_order_id: string | null;
  status: string;
  readonly request_json: string;
  reservation_microusd: number;
  share_reservation: number;
}

interface StoredBrokerOrderRequest {
  readonly symbol: string;
  readonly quantity: number;
  readonly qty: string;
  readonly side: "buy" | "sell";
  readonly type: "limit";
  readonly time_in_force: "day";
  readonly limit_price: string;
  readonly client_order_id: string;
  readonly extended_hours: false;
}

const FOUNDER_ACTION_SCHEMA = runtimeTurnJsonSchema(true);

function json(data: unknown, status = 200, extra: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
}

function isoNow(): string { return new Date().toISOString(); }

const REST_INSTRUCTIONS = "On an ordinary member turn you may instead choose_dormancy with minutesFromNow (1–10080) and a reason to rest until a funded review. This only affects your own ordinary work. If no agent work is queued, a daily check may offer one member a recovery turn. A trading hold alone does not request dormancy.";
function nextDailyCheck(now: number): number {
  const day = 86_400_000;
  const today = Math.floor(now / day) * day + 15 * 3_600_000;
  return today > now ? today : today + day;
}

class CoordinatorEngine {
  private readonly ctx: DurableObjectState;
  private readonly env: TradeBotEnv;
  private sql!: SqlStorage;
  private readonly ready: Promise<void>;
  private initializationError: string | null = null;

  constructor(state: DurableObjectState, env: TradeBotEnv) {
    this.ctx = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.ready = Promise.resolve();
    try {
      this.initialize();
      // Upgrade already-running installations without waiting for a new Start.
      if (this.projection().status === "RUNNING") {
        this.ready = this.armContinuityOnLoad().catch(() => {
          // A scheduling failure must never prevent the owner from pausing or stopping.
          console.error("CONTINUITY_ALARM_UNAVAILABLE");
        });
      }
    }
    catch (error) {
      this.initializationError = error instanceof Error ? `${error.name}:${error.message}` : String(error);
      console.error("FundCoordinator initialization failed", this.initializationError);
    }
  }

  private initialize(): void {
    const statements = [
      `CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS fund_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        status TEXT NOT NULL, revision INTEGER NOT NULL, generation INTEGER NOT NULL,
        run_id TEXT, account_id TEXT, pause_until TEXT, resume_status TEXT, public_enabled INTEGER NOT NULL,
        founder_response_id TEXT, started_at TEXT, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL,
        kind TEXT NOT NULL, actor TEXT NOT NULL, occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL, generation INTEGER NOT NULL, payload_json TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY, operation TEXT NOT NULL, response_json TEXT,
        response_status INTEGER NOT NULL DEFAULT 200, created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS members (
        member_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, model TEXT NOT NULL,
        admitted_at TEXT NOT NULL, resigned_at TEXT, voting INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS resource_ledger (
        meter TEXT NOT NULL, period TEXT NOT NULL, actual INTEGER NOT NULL,
        reserved INTEGER NOT NULL, unknown_exposure INTEGER NOT NULL,
        ceiling INTEGER NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (meter, period)
      )`,
      `CREATE TABLE IF NOT EXISTS provider_effects (
        effect_id TEXT PRIMARY KEY, kind TEXT NOT NULL, dispatch_state TEXT NOT NULL,
        request_digest TEXT NOT NULL, provider_id TEXT, created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS broker_orders (
        client_order_id TEXT PRIMARY KEY, provider_order_id TEXT, status TEXT NOT NULL,
        request_json TEXT NOT NULL, reservation_microusd INTEGER NOT NULL,
        share_reservation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pause_windows (
        window_id TEXT PRIMARY KEY, start_ms INTEGER NOT NULL, end_ms INTEGER,
        canceled_ms INTEGER, created_generation INTEGER NOT NULL, created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS owner_limits (
        meter TEXT PRIMARY KEY, ceiling INTEGER NOT NULL, hard_ceiling INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS accounting_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), settled_microusd INTEGER NOT NULL,
        unsettled_microusd INTEGER NOT NULL, reserved_microusd INTEGER NOT NULL,
        broker_buying_power_microusd INTEGER, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tool_registry (
        tool_id TEXT PRIMARY KEY, version TEXT NOT NULL, digest TEXT NOT NULL,
        status TEXT NOT NULL, creator_id TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS runtime_agents (
        agent_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
        model TEXT NOT NULL, status TEXT NOT NULL, role TEXT NOT NULL,
        mandate_revision INTEGER NOT NULL, permitted_actions_json TEXT NOT NULL,
        active INTEGER NOT NULL, weekly_identity_week TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS reflection_coverage (
        agent_id TEXT NOT NULL, week_key TEXT NOT NULL, status TEXT NOT NULL,
        reason TEXT NOT NULL, eligible_turn_id TEXT, reflection_id TEXT,
        updated_at TEXT NOT NULL, PRIMARY KEY(agent_id,week_key)
      )`,
      `CREATE TABLE IF NOT EXISTS continuity (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), next_ms INTEGER NOT NULL,
        last_actor TEXT, last_check_ms INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS runtime_jobs (
        job_id TEXT PRIMARY KEY, kind TEXT NOT NULL, actor_id TEXT NOT NULL,
        generation INTEGER NOT NULL, due_ms INTEGER NOT NULL, status TEXT NOT NULL,
        lease_id TEXT, leased_at TEXT, completed_at TEXT, cancellation_reason TEXT,
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS strategy_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), watchlist_json TEXT NOT NULL,
        description TEXT NOT NULL, cadence_minutes INTEGER,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS model_turns (
        turn_id TEXT PRIMARY KEY, job_id TEXT, actor_id TEXT NOT NULL, model TEXT NOT NULL,
        context_digest TEXT NOT NULL, authority_generation INTEGER NOT NULL,
        effect_id TEXT NOT NULL, state TEXT NOT NULL, response_id TEXT,
        response_digest TEXT, reserved_units INTEGER NOT NULL,
        actual_units INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS observations (
        observation_id TEXT PRIMARY KEY, kind TEXT NOT NULL, symbol TEXT,
        observed_at TEXT NOT NULL, arrived_at TEXT NOT NULL,
        payload_json TEXT NOT NULL, generation INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS candidates (
        candidate_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, model TEXT NOT NULL,
        purpose TEXT NOT NULL, sponsor_id TEXT NOT NULL, status TEXT NOT NULL,
        consent_event_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS motions (
        motion_id TEXT PRIMARY KEY, kind TEXT NOT NULL, proposer_id TEXT NOT NULL,
        proposal_json TEXT NOT NULL, electorate_json TEXT NOT NULL,
        threshold INTEGER NOT NULL, status TEXT NOT NULL,
        opened_at TEXT NOT NULL, closes_at TEXT NOT NULL, closed_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS ballots (
        motion_id TEXT NOT NULL, member_id TEXT NOT NULL, choice TEXT NOT NULL,
        cast_at TEXT NOT NULL, source_turn_id TEXT NOT NULL,
        PRIMARY KEY(motion_id,member_id)
      )`,
      `CREATE TABLE IF NOT EXISTS tool_versions (
        tool_id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL,
        creator_id TEXT NOT NULL, state TEXT NOT NULL, program_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(tool_id,version)
      )`,
      `CREATE TABLE IF NOT EXISTS fills (
        activity_id TEXT PRIMARY KEY, provider_order_id TEXT NOT NULL,
        client_order_id TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL,
        quantity TEXT NOT NULL, price TEXT NOT NULL, occurred_at TEXT NOT NULL,
        settlement_date TEXT, recorded_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS positions (
        symbol TEXT PRIMARY KEY, filled_quantity INTEGER NOT NULL,
        reserved_quantity INTEGER NOT NULL, average_cost_microusd INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS settlement_lots (
        activity_id TEXT PRIMARY KEY, proceeds_microusd INTEGER NOT NULL,
        settlement_date TEXT NOT NULL, released_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS broker_activity_watermark (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), newest_activity_id TEXT,
        newest_activity_at TEXT, updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS account_snapshots (
        snapshot_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        revision INTEGER NOT NULL, supersedes_snapshot_id TEXT,
        session_date TEXT NOT NULL, observed_at TEXT NOT NULL,
        gross_equity_usd TEXT NOT NULL, economic_equity_usd TEXT NOT NULL,
        cumulative_fees_usd TEXT NOT NULL, cumulative_operations_usd TEXT NOT NULL,
        UNIQUE(run_id,session_date,revision)
      )`,
      `CREATE TABLE IF NOT EXISTS market_marks (
        mark_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        revision INTEGER NOT NULL, supersedes_mark_id TEXT,
        reference TEXT NOT NULL, session_date TEXT NOT NULL, observed_at TEXT NOT NULL,
        split_adjusted_close TEXT NOT NULL, provider TEXT NOT NULL, feed TEXT NOT NULL,
        adjustment TEXT NOT NULL, UNIQUE(run_id,reference,session_date,revision)
      )`,
      `CREATE TABLE IF NOT EXISTS market_collection_sessions (
        run_id TEXT NOT NULL, session_date TEXT NOT NULL, state TEXT NOT NULL,
        attempted_at TEXT NOT NULL, detail TEXT, PRIMARY KEY(run_id,session_date)
      )`,
      `CREATE TABLE IF NOT EXISTS report_editions (
        edition_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, period TEXT NOT NULL,
        period_id TEXT NOT NULL, source_sequence_cutoff INTEGER NOT NULL,
        observed_through TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS events_kind_seq ON events(kind, seq)`,
      `CREATE INDEX IF NOT EXISTS events_actor_seq ON events(actor, seq)`,
      `CREATE INDEX IF NOT EXISTS runtime_jobs_due ON runtime_jobs(status,generation,due_ms)`,
      `CREATE INDEX IF NOT EXISTS reflection_coverage_week ON reflection_coverage(week_key,agent_id)`,
      `CREATE INDEX IF NOT EXISTS observations_symbol_time ON observations(symbol,observed_at)`,
      `CREATE INDEX IF NOT EXISTS snapshots_run_date ON account_snapshots(run_id,session_date,revision)`,
      `CREATE INDEX IF NOT EXISTS marks_run_date ON market_marks(run_id,session_date,reference,revision)`,
      `CREATE INDEX IF NOT EXISTS reports_run_period ON report_editions(run_id,period,observed_through,source_sequence_cutoff)`,
      `CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END`,
      `CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END`,
    ];
    for (const statement of statements) this.sql.exec(statement);
    const idempotencyColumns = [...this.sql.exec<{ name: string }>("PRAGMA table_info(idempotency)")];
    if (!idempotencyColumns.some((column) => column.name === "response_status")) {
      this.sql.exec("ALTER TABLE idempotency ADD COLUMN response_status INTEGER NOT NULL DEFAULT 200");
    }
    const stateColumns = [...this.sql.exec<{ name: string }>("PRAGMA table_info(fund_state)")];
    if (!stateColumns.some((column) => column.name === "resume_status")) {
      this.sql.exec("ALTER TABLE fund_state ADD COLUMN resume_status TEXT");
    }
    const orderColumns = [...this.sql.exec<{ name: string }>("PRAGMA table_info(broker_orders)")];
    if (!orderColumns.some((column) => column.name === "share_reservation")) {
      this.sql.exec("ALTER TABLE broker_orders ADD COLUMN share_reservation INTEGER NOT NULL DEFAULT 0");
    }
    const schema = [...this.sql.exec<{ version: number }>("SELECT version FROM schema_meta LIMIT 1")];
    if (schema.length === 0) this.sql.exec("INSERT INTO schema_meta(version) VALUES (1)");
    if (schema[0] && schema[0].version !== 1) throw new Error("UNSUPPORTED_SCHEMA_VERSION");
    const existing = [...this.sql.exec("SELECT singleton FROM fund_state WHERE singleton = 1")];
    if (existing.length === 0) {
      const now = isoNow();
      this.sql.exec(
        "INSERT INTO fund_state(singleton,status,revision,generation,run_id,account_id,pause_until,resume_status,public_enabled,founder_response_id,started_at,updated_at) VALUES(1,?,?,?,?,?,?,?,?,?,?,?)",
        "NOT_STARTED", 0, 0, null, null, null, null, 0, null, null, now,
      );
      this.recordEvent("installation-created", "installation_created", "deployment", 0, { status: "NOT_STARTED", publicEnabled: false });
    }
    this.sql.exec("INSERT OR IGNORE INTO strategy_state(singleton,watchlist_json,description,cadence_minutes,updated_at) VALUES(1,'[]','No strategy has been adopted.',NULL,?)", isoNow());
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;
    if (this.initializationError) return json({ error: "COORDINATOR_INITIALIZATION_FAILED", detail: this.initializationError }, 503);
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/internal/status") return json(this.statusPayload());
      if (request.method === "POST" && url.pathname === "/internal/readiness") return await this.readiness();
      if (request.method === "POST" && url.pathname === "/internal/start") return await this.start(request);
      if (request.method === "POST" && url.pathname === "/internal/pause") return await this.idempotentMutation(request, "pause", () => this.pause(request));
      if (request.method === "POST" && url.pathname === "/internal/resume") return await this.idempotentMutation(request, "resume", () => this.resume());
      if (request.method === "POST" && url.pathname === "/internal/stop") return await this.idempotentMutation(request, "stop", () => this.stop());
      if (request.method === "POST" && url.pathname === "/internal/publication") return await this.idempotentMutation(request, "publication", () => this.publication(request));
      if (request.method === "POST" && url.pathname === "/internal/reconcile") return await this.idempotentMutation(request, "reconcile", () => this.reconcile());
      if (request.method === "POST" && url.pathname === "/internal/windows") return await this.idempotentMutation(request, "windows", () => this.windows(request));
      if (request.method === "POST" && url.pathname === "/internal/limits") return await this.idempotentMutation(request, "limits", () => this.limits(request));
      if (request.method === "POST" && url.pathname === "/internal/quarantine-tool") return await this.idempotentMutation(request, "quarantine-tool", () => this.quarantineTool(request));
      if (request.method === "POST" && url.pathname === "/internal/recover-governance") return await this.idempotentMutation(request, "recover-governance", () => this.recoverGovernance());
      if (request.method === "POST" && url.pathname === "/internal/ops-chat") return await this.idempotentMutation(request, "ops-chat", () => this.opsChat(request));
      if (request.method === "POST" && url.pathname === "/internal/agent-message") return await this.idempotentMutation(request, "agent-message", () => this.agentMessage(request));
      if (request.method === "POST" && url.pathname === "/internal/records-search") {
        let question: string;
        try { question = parseOpsChatBody(await request.json()).question; }
        catch { return json({ error: "OPS_CHAT_REQUEST_INVALID" }, 400); }
        return json(this.turnLookup(question, this.projection()) ?? this.recordMatches(question));
      }
      if (request.method === "GET" && url.pathname === "/internal/public-summary") return this.publicSummary();
      if (request.method === "GET" && url.pathname === "/internal/events") return this.events(url);
      if (request.method === "GET" && url.pathname === "/internal/briefings") return this.briefing(url);
      if (request.method === "GET" && url.pathname === "/internal/briefing-cases") return this.recordCollection(url, "briefing-cases", ["ethical_review", "safeguard_block", "dissent", "reflection_follow_through"]);
      if (request.method === "GET" && url.pathname === "/internal/org") return this.organization(url);
      if (request.method === "GET" && url.pathname === "/internal/constitution") return this.constitution();
      if (request.method === "GET" && url.pathname === "/internal/members") return this.members(url);
      if (request.method === "GET" && url.pathname === "/internal/motions") return this.recordCollection(url, "motions", ["motion", "vote", "amendment", "admission", "expulsion", "dissolution"]);
      if (request.method === "GET" && url.pathname === "/internal/ethics") return this.recordCollection(url, "ethics", ["ethic", "concern", "sacrifice", "safeguard", "dissent"]);
      if (request.method === "GET" && url.pathname === "/internal/reflections") return this.recordCollection(url, "reflections", ["reflection", "follow_through"]);
      if (request.method === "GET" && url.pathname === "/internal/alignment") return this.recordCollection(url, "alignment", ["founder_turn", "member_turn", "context", "research"]);
      if (request.method === "GET" && url.pathname === "/internal/tools") return this.recordCollection(url, "tools", ["tool_"]);
      if (request.method === "GET" && url.pathname === "/internal/tool-runs") return this.recordCollection(url, "tool-runs", ["tool_run"]);
      if (request.method === "GET" && url.pathname === "/internal/orders") return this.orders(url);
      if (request.method === "GET" && url.pathname === "/internal/costs") return this.costs();
      if (request.method === "GET" && url.pathname === "/internal/export") return this.exportSnapshot();
      return json({ error: "NOT_FOUND" }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "UNKNOWN";
      return json({ error: message }, 409);
    }
  }

  async alarm(): Promise<void> {
    await this.ready;
    if (this.initializationError) return;
    const now = Date.now();
    let projection = this.projection();
    if (["STOPPED", "DISSOLVED", "NOT_STARTED"].includes(projection.status)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const schedule = this.pauseSchedule(now);
    if (schedule.activeIds.length > 0) {
      if (projection.status !== "PAUSED" && projection.status !== "PAUSING") {
        const pausing = this.updateProjection({
          status: "PAUSING",
          generation: projection.generation + 1,
          pauseUntil: schedule.activeUntil === null ? null : new Date(schedule.activeUntil).toISOString(),
          resumeStatus: projection.status,
        });
        this.recordEvent(crypto.randomUUID(), "scheduled_owner_pause_started", "operator", pausing.generation, { windowIds: schedule.activeIds, holdingsRetained: true, missedWorkReplay: false });
        await this.cancelOwnedOpenOrders();
        projection = this.updateProjection({ status: "PAUSED" });
      } else if (projection.status === "PAUSING") {
        projection = this.updateProjection({ status: "PAUSED" });
      }
      await this.setPauseAlarm(schedule.nextTransition);
      return;
    }
    if (projection.status === "PAUSED" || projection.status === "PAUSING") {
      const resumeStatus = projection.resumeStatus && !["PAUSED", "PAUSING", "NOT_STARTED"].includes(projection.resumeStatus) ? projection.resumeStatus : "RUNNING";
      const next = this.updateProjection({ status: resumeStatus, pauseUntil: null, resumeStatus: null, generation: projection.generation + 1 });
      this.recordEvent(crypto.randomUUID(), "owner_pause_elapsed", "operator", next.generation, { skipMissedWork: true, reconcileOnce: true });
      const reconciliation = await this.reconcileReadOnly("pause-resume");
      const reconciled = this.projection();
      if (resumeReconciliationAllowsRuntime(reconciled.status, reconciliationSucceeded(reconciliation))) {
        this.skipMissedRuntimeJobs(reconciled);
        this.enqueueResumeTurn(reconciled);
      }
      projection = reconciled;
    }
    try {
      if (projection.status === "RUNNING") {
        this.checkContinuity(projection, Date.now());
        await this.runOneRuntimeJob(projection);
      }
    } finally {
      await this.setPauseAlarm(this.pauseSchedule(Date.now()).nextTransition);
    }
  }

  private projection(): FundProjection {
    const rows = [...this.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM fund_state WHERE singleton=1")];
    const row = rows[0];
    if (!row) throw new Error("FUND_STATE_MISSING");
    return {
      status: String(row.status) as FundStatus,
      revision: Number(row.revision), generation: Number(row.generation),
      runId: row.run_id === null ? null : String(row.run_id),
      accountId: row.account_id === null ? null : String(row.account_id),
      pauseUntil: row.pause_until === null ? null : String(row.pause_until),
      resumeStatus: row.resume_status === null ? null : String(row.resume_status) as FundStatus,
      publicEnabled: Number(row.public_enabled) === 1,
      founderResponseId: row.founder_response_id === null ? null : String(row.founder_response_id),
      startedAt: row.started_at === null ? null : String(row.started_at), updatedAt: String(row.updated_at),
    };
  }

  private updateProjection(changes: Partial<Pick<FundProjection, "status" | "generation" | "runId" | "accountId" | "pauseUntil" | "resumeStatus" | "publicEnabled" | "founderResponseId" | "startedAt">>): FundProjection {
    const current = this.projection();
    const next = { ...current, ...changes, revision: current.revision + 1, updatedAt: isoNow() };
    this.sql.exec(
      "UPDATE fund_state SET status=?,revision=?,generation=?,run_id=?,account_id=?,pause_until=?,resume_status=?,public_enabled=?,founder_response_id=?,started_at=?,updated_at=? WHERE singleton=1",
      next.status, next.revision, next.generation, next.runId, next.accountId, next.pauseUntil,
      next.resumeStatus, next.publicEnabled ? 1 : 0, next.founderResponseId, next.startedAt, next.updatedAt,
    );
    return next;
  }

  private recordEvent(eventId: string, kind: string, actor: string, generation: number, payload: unknown, occurredAt = isoNow()): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO events(event_id,kind,actor,occurred_at,recorded_at,generation,payload_json) VALUES(?,?,?,?,?,?,?)",
      eventId, kind, actor, occurredAt, isoNow(), generation, JSON.stringify(payload),
    );
  }

  private rejectedFounder(projection: FundProjection): { period: string; hold: number } | null {
    if (projection.status !== "SETUP_HOLD" || !projection.runId || !projection.accountId ||
        projection.founderResponseId || projection.pauseUntil || !projection.startedAt) return null;
    if ([...this.sql.exec("SELECT 1 FROM members LIMIT 1")].length) return null;
    const effect = [...this.sql.exec<{ created_at: string }>(
      "SELECT created_at FROM provider_effects WHERE effect_id=? AND kind='openai_founder' AND dispatch_state='unknown' AND provider_id IS NULL",
      `founder:${projection.runId}`,
    )][0];
    if (!effect) return null;
    const event = [...this.sql.exec<{ payload_json: string }>(
      "SELECT payload_json FROM events WHERE kind='founder_call_unknown' AND actor='coordinator' AND generation=? AND occurred_at>=? ORDER BY seq DESC LIMIT 1",
      projection.generation, effect.created_at,
    )][0];
    if (!event || !invalidFounderSchema(JSON.parse(event.payload_json).error)) return null;
    const period = effect.created_at.slice(0, 7);
    const ledger = [...this.sql.exec<{ unknown_exposure: number }>(
      "SELECT unknown_exposure FROM resource_ledger WHERE meter='paid_model_nanodollars' AND period=? AND reserved=0", period,
    )][0];
    return ledger?.unknown_exposure === 800_000_000 ? { period, hold: ledger.unknown_exposure } : null;
  }

  private statusPayload(): unknown {
    const projection = this.projection();
    const completedSessions = projection.runId === null ? 0 : Number([...this.sql.exec<{ count: number }>(
      "SELECT COUNT(DISTINCT session_date) AS count FROM account_snapshots WHERE run_id=?",
      projection.runId,
    )][0]?.count ?? 0);
    const publicationEligible = completedSessions > 0 && !["NOT_STARTED", "STARTING"].includes(projection.status);
    const accounting = [...this.sql.exec<{ settled_microusd: number; unsettled_microusd: number; reserved_microusd: number; broker_buying_power_microusd: number | null }>("SELECT settled_microusd,unsettled_microusd,reserved_microusd,broker_buying_power_microusd FROM accounting_state WHERE singleton=1")][0];
    const operatingCostHoldsMicros = accounting ? this.operationsExposureMicros() : 0;
    const estimatedFeeHoldsMicros = accounting ? this.cumulativeFeeMicros() + this.estimatedExitFeeHoldMicros() : 0;
    const availableForPurchasesMicros = accounting
      ? this.purchaseCapacityMicros(accounting, accounting.settled_microusd)
      : null;
    const resources = [...this.sql.exec<Record<string, SqlStorageValue>>("SELECT meter,period,actual,reserved,unknown_exposure,ceiling,updated_at FROM resource_ledger ORDER BY meter")];
    const providerReadiness = {
      alpacaPaper: Boolean(this.env.ALPACA_PAPER_KEY_ID && this.env.ALPACA_PAPER_SECRET_KEY),
      openai: Boolean(this.env.OPENAI_API_KEY),
      access: Boolean(this.env.OWNER_EMAIL && this.env.ACCESS_AUD && this.env.ACCESS_ISSUER && this.env.WORKER_ORIGIN),
    };
    return {
      schemaVersion: 1, ...projection,
      founderSchemaRetryAvailable: this.rejectedFounder(projection) !== null,
      mode: "production-paper-only", providerReadiness,
      analystQuota: this.analystQuota(), messaging: this.messagingStatus(),
      roster: this.roster(projection),
      continuity: this.continuityStatus(projection),
      startingBalanceUsd: "100000.00", publication: projection.publicEnabled ? "enabled" : "disabled",
      publicationEligibility: {
        eligible: publicationEligible,
        completedSessions,
        reason: publicationEligible ? "RECONCILED_COMPLETED_SESSION_AVAILABLE" : "PUBLICATION_REQUIRES_COMPLETED_SESSION",
      },
      balances: accounting ? {
        settledCashUsd: microsToUsd(accounting.settled_microusd),
        reservedFundsUsd: microsToUsd(accounting.reserved_microusd),
        unsettledSaleProceedsUsd: microsToUsd(accounting.unsettled_microusd),
        operatingCostHoldsUsd: microsToUsd(operatingCostHoldsMicros),
        estimatedFeeHoldsUsd: microsToUsd(estimatedFeeHoldsMicros),
        cashAvailableForPurchasesUsd: microsToUsd(availableForPurchasesMicros!),
        reportedBuyingPowerUsd: accounting.broker_buying_power_microusd === null ? null : microsToUsd(accounting.broker_buying_power_microusd),
      } : { settledCashUsd: null, reservedFundsUsd: "0.00", unsettledSaleProceedsUsd: "0.00", operatingCostHoldsUsd: "0.00", estimatedFeeHoldsUsd: "0.00", cashAvailableForPurchasesUsd: null, reportedBuyingPowerUsd: null },
      resources,
      cashPolicy: { settledOnly: true, longOnly: true, marginMultiplierRequired: "1", noShortingRequired: true, buyingPowerIgnored: true, freshBrokerCashIsUpperBound: true, feesAndEconomicCostsReduceCapacity: true },
      nextAction: projection.status === "NOT_STARTED" ? "Run readiness, review restrictions, then explicitly Start." : null,
    };
  }

  private alpaca(): AlpacaPaperAdapter {
    if (!this.env.ALPACA_PAPER_KEY_ID || !this.env.ALPACA_PAPER_SECRET_KEY) throw new Error("ALPACA_PAPER_CREDENTIALS_MISSING");
    return new AlpacaPaperAdapter({ keyId: this.env.ALPACA_PAPER_KEY_ID, secretKey: this.env.ALPACA_PAPER_SECRET_KEY });
  }

  private async readiness(): Promise<Response> {
    if (!this.env.ALPACA_PAPER_KEY_ID || !this.env.ALPACA_PAPER_SECRET_KEY) {
      return json({ ready: false, state: this.projection().status, issue: "ALPACA_PAPER_CREDENTIALS_MISSING", writes: 0, activationAttempted: false });
    }
    const result = await this.alpaca().readiness();
    const projection = this.projection();
    const enrolled = projection.accountId !== null;
    const accountIdentityMatches = !enrolled || projection.accountId === result.account.id;
    const safe = {
      ready: (enrolled ? accountIdentityMatches : result.cleanOpeningAccount) && result.restrictionsEffective,
      cleanOpeningAccount: result.cleanOpeningAccount,
      openingChecks: {
        blocked: result.account.trading_blocked || result.account.account_blocked,
        activity: result.recentActivities.slice(0, 3).map(a => ({
          type: /^[A-Z_]{1,16}$/.test(a.activity_type) ? a.activity_type : "OTHER",
          amount: a.net_amount ?? null,
          executed: a.status === "executed",
          matchesOpeningCredit: openingCredit(result.account, a),
          issue: openingCreditIssue(result.account, a),
        })),
      },
      cleanOpeningAccountRequired: !enrolled,
      enrolled,
      accountIdentityMatches,
      restrictionsEffective: result.restrictionsEffective,
      proposedConfigurationPatch: !enrolled && result.cleanOpeningAccount ? result.proposedConfigurationPatch : null,
      account: {
        idSuffix: result.account.id.slice(-6), status: result.account.status,
        cash: result.account.cash, equity: result.account.equity,
        reportedBuyingPower: result.account.buying_power, usableBuyingPower: result.account.cash,
      },
      positions: result.positions.length, openOrders: result.openOrders.length,
      recentActivities: result.recentActivities.length,
      writes: 0, activationAttempted: false,
    };
    this.recordEvent(crypto.randomUUID(), "owner_readiness_check", "operator", projection.generation, { ...safe, account: { ...safe.account, idSuffix: "[redacted]" } });
    return json(safe);
  }

  private async start(request: Request): Promise<Response> {
    const key = request.headers.get("idempotency-key");
    if (!key || !/^[-A-Za-z0-9_:]{8,128}$/.test(key)) return json({ error: "IDEMPOTENCY_KEY_REQUIRED" }, 400);
    const prior = [...this.sql.exec<{ operation: string; response_json: string | null; response_status: number }>("SELECT operation,response_json,response_status FROM idempotency WHERE key=?", key)][0];
    if (prior && prior.operation !== "start") return json({ error: "IDEMPOTENCY_KEY_OPERATION_MISMATCH" }, 409);
    if (prior?.response_json) return json(JSON.parse(prior.response_json), prior.response_status);
    if (prior) return json({ error: "MUTATION_ALREADY_IN_PROGRESS", retryAutomatically: false }, 409);
    const projection = this.projection();
    const body = await request.json<StartBody>();
    const retry = body.retryRejectedFounder === true;
    if (retry ? !this.rejectedFounder(projection) : projection.status !== "NOT_STARTED") return json({ error: "START_NOT_ALLOWED", state: projection.status }, 409);
    if (!this.env.ALPACA_PAPER_KEY_ID || !this.env.ALPACA_PAPER_SECRET_KEY) return json({ error: "ALPACA_PAPER_CREDENTIALS_MISSING" }, 409);
    this.sql.exec("INSERT INTO idempotency(key,operation,response_json,response_status,created_at) VALUES(?,?,NULL,200,?)", key, "start", isoNow());
    let readiness: ReadinessResult;
    let startClock: Awaited<ReturnType<AlpacaPaperAdapter["clock"]>>;
    try { [readiness, startClock] = await Promise.all([this.alpaca().readiness(), this.alpaca().clock()]); }
    catch (error) { return this.finishIdempotent(key, { error: "BROKER_READINESS_FAILED", detail: error instanceof Error ? error.message : "UNKNOWN", retryAutomatically: false }, 502); }
    if (!readiness.cleanOpeningAccount) return this.finishIdempotent(key, { error: "CLEAN_100000_BASELINE_REQUIRED", ready: false }, 409);
    const openingAccount = readiness.account.id;
    const credit = readiness.recentActivities[0];
    if (retry) {
      const original = [...this.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE kind='owner_start_confirmed' AND generation=? LIMIT 1", projection.generation)][0];
      const baseline = original && JSON.parse(original.payload_json);
      if (!baseline || openingAccount !== projection.accountId || !readiness.restrictionsEffective ||
          baseline.openingCreditId !== (credit?.id ?? null) || baseline.openingCreditDate !== (credit?.transaction_time ?? null) ||
          baseline.openingCreditType !== (credit?.activity_type ?? null)) {
        return this.finishIdempotent(key, { error: "OPENING_ACCOUNT_CHANGED" }, 409);
      }
    }
    if (!readiness.restrictionsEffective) {
      if (body.applyRestrictions !== true) {
        return this.finishIdempotent(key, { error: "RESTRICTION_CONFIRMATION_REQUIRED", proposedConfigurationPatch: readiness.proposedConfigurationPatch, ready: false }, 409);
      }
      try {
        await this.alpaca().applyCashOnlyRestrictions(true);
        readiness = await this.alpaca().readiness();
      } catch (error) {
        return this.finishIdempotent(key, { error: "BROKER_RESTRICTION_OUTCOME_UNCERTAIN", detail: error instanceof Error ? error.message : "UNKNOWN", retryAutomatically: false }, 502);
      }
      if (!readiness.restrictionsEffective) return this.finishIdempotent(key, { error: "BROKER_RESTRICTIONS_NOT_EFFECTIVE" }, 409);
      if (!readiness.cleanOpeningAccount || readiness.account.id !== openingAccount ||
          readiness.recentActivities[0]?.activity_type !== credit?.activity_type ||
          readiness.recentActivities[0]?.id !== credit?.id || readiness.recentActivities[0]?.transaction_time !== credit?.transaction_time) {
        return this.finishIdempotent(key, { error: "OPENING_ACCOUNT_CHANGED" }, 409);
      }
    }
    const latest = this.projection();
    const rejection = retry ? this.rejectedFounder(latest) : null;
    if ((retry ? !rejection : latest.status !== "NOT_STARTED") || latest.generation !== projection.generation || latest.runId !== projection.runId) return this.finishIdempotent(key, { error: "START_NOT_ALLOWED" }, 409);
    if (!this.env.OPENAI_API_KEY) return this.finishIdempotent(key, { error: "OPENAI_API_KEY_MISSING" }, 409);
    const configuredPaidCeiling = [...this.sql.exec<{ ceiling: number }>("SELECT ceiling FROM owner_limits WHERE meter='paid_model_nanodollars'")][0]?.ceiling ?? 1_000_000_000;
    const founderReservation = 960_000_000; // 40k input including schema and overhead, 16k output
    if (founderReservation > configuredPaidCeiling) return this.finishIdempotent(key, { error: "FOUNDER_CALL_DOES_NOT_FIT_PAID_MODEL_LIMIT", requiredNanodollars: founderReservation, ceilingNanodollars: configuredPaidCeiling }, 409);
    const runId = rejection ? projection.runId! : crypto.randomUUID();
    const effectId = rejection ? `founder:${runId}:schema-retry` : `founder:${runId}`;
    const period = isoNow().slice(0, 7);
    const meter = [...this.sql.exec<{actual:number;reserved:number;unknown_exposure:number;ceiling:number}>(
      "SELECT actual,reserved,unknown_exposure,ceiling FROM resource_ledger WHERE meter='paid_model_nanodollars' AND period=?", period
    )][0];
    const released = rejection?.period === period ? rejection.hold : 0;
    if (meter && (meter.reserved || meter.unknown_exposure !== released ||
        meter.actual + founderReservation > Math.min(meter.ceiling, configuredPaidCeiling))) {
      return this.finishIdempotent(key, { error: "FOUNDER_CALL_DOES_NOT_FIT_PAID_MODEL_LIMIT" }, 409);
    }
    const starting = this.ctx.storage.transactionSync(() => {
      const active = this.updateProjection({ status: "STARTING", generation: projection.generation + 1, runId, accountId: readiness.account.id, startedAt: projection.startedAt ?? isoNow() });
      if (rejection) {
        this.sql.exec("UPDATE provider_effects SET dispatch_state='rejected',updated_at=? WHERE effect_id=?", isoNow(), `founder:${runId}`);
        this.sql.exec("UPDATE resource_ledger SET unknown_exposure=unknown_exposure-?,updated_at=? WHERE meter='paid_model_nanodollars' AND period=?", rejection.hold, isoNow(), rejection.period);
        this.recordEvent(`retry:${key}`, "owner_founder_schema_retry", "operator", active.generation, { rejected: "invalid_json_schema", releasedNanodollars: rejection.hold, period: rejection.period });
      } else {
        this.sql.exec("INSERT OR IGNORE INTO accounting_state(singleton,settled_microusd,unsettled_microusd,reserved_microusd,broker_buying_power_microusd,updated_at) VALUES(1,100000000000,0,0,?,?)", decimalUsdToMicros(readiness.account.buying_power), isoNow());
        this.recordEvent(`start:${key}`, "owner_start_confirmed", "operator", active.generation, {
          restrictionsApplied: body.applyRestrictions === true, startingCashUsd: "100000.00",
          openingCreditId: credit?.id ?? null, openingCreditDate: credit?.transaction_time ?? null,
          openingCreditType: credit?.activity_type ?? null,
        });
      }
      this.sql.exec("INSERT INTO resource_ledger(meter,period,actual,reserved,unknown_exposure,ceiling,updated_at) VALUES('paid_model_nanodollars',?,0,?,0,?,?) ON CONFLICT(meter,period) DO UPDATE SET reserved=excluded.reserved,updated_at=excluded.updated_at", period, founderReservation, configuredPaidCeiling, isoNow());
      this.sql.exec("INSERT INTO provider_effects(effect_id,kind,dispatch_state,request_digest,provider_id,created_at,updated_at) VALUES(?,?,?,?,NULL,?,?)", effectId, "openai_founder", "prepared", CONTRACT_DIGESTS.alignment, isoNow(), isoNow());
      return active;
    });
    const founderReflectionPlan = planReflection({
      workerId: "astra-founder", localDate: newYorkDate(new Date()), activeAgent: true,
      fundedOrdinaryTurn: true, materialWorkSinceLastNote: true, activeDay: true,
      weeklyDue: true, missedEligibleDays: 0, paused: false, resourceAvailable: true,
      notesAlreadyWrittenToday: 0,
    });
    let response: OpenAIResponse;
    try {
      this.sql.exec("UPDATE provider_effects SET dispatch_state='dispatched',updated_at=? WHERE effect_id=?", isoNow(), effectId);
      response = await new OpenAIAdapter(this.env.OPENAI_API_KEY).createResponse({
        model: "gpt-6.3-astra", invocation: buildTrustedContext(this.founderContext(runId, starting.generation, founderReflectionPlan)),
        idempotencyKey: `tradebot_founder_${runId}${retry ? "_schema_retry" : ""}`, maxOutputTokens: 16_000, schema: FOUNDER_ACTION_SCHEMA,
      });
      if (response.usage?.input_tokens == null || response.usage.output_tokens == null) throw new Error("USAGE_UNKNOWN");
    } catch (error) {
      const rejected = invalidFounderSchema(error instanceof Error ? error.message : null);
      this.sql.exec("UPDATE provider_effects SET dispatch_state=?,updated_at=? WHERE effect_id=?", rejected ? "rejected" : "unknown", isoNow(), effectId);
      this.sql.exec("UPDATE resource_ledger SET reserved=reserved-?,unknown_exposure=unknown_exposure+?,updated_at=? WHERE meter='paid_model_nanodollars' AND period=?", founderReservation, rejected ? 0 : founderReservation, isoNow(), period);
      const current = this.projection();
      const held = current.status === "STARTING" && current.generation === starting.generation ? this.updateProjection({ status: "SETUP_HOLD" }) : current;
      this.recordEvent(crypto.randomUUID(), rejected ? "founder_schema_rejected" : "founder_call_unknown", "coordinator", held.generation, { error: rejected ? "INVALID_JSON_SCHEMA" : "UNKNOWN", retryAutomatically: false });
      if (rejected) return this.finishIdempotent(key, { error: "FOUNDER_SCHEMA_REJECTED", state: held.status, retryAutomatically: false }, 502);
      return this.finishIdempotent(key, { error: "FOUNDER_CALL_UNCERTAIN", state: held.status, runId, retryAutomatically: false }, 502);
    }
    const usageCost = estimateAstraNanodollars(response);
    this.sql.exec("UPDATE resource_ledger SET actual=actual+?,reserved=reserved-?,updated_at=? WHERE meter='paid_model_nanodollars' AND period=?", usageCost, founderReservation, isoNow(), period);
    this.sql.exec("UPDATE provider_effects SET dispatch_state='reconciled',provider_id=?,updated_at=? WHERE effect_id=?", response.id, isoNow(), effectId);
    const afterCall = this.projection();
    if (afterCall.status !== "STARTING" || afterCall.generation !== starting.generation) return this.finishIdempotent(key, { error: "FOUNDER_AUTHORITY_CHANGED", state: afterCall.status }, 409);
    if (usageCost > configuredPaidCeiling) {
      const held = this.updateProjection({ status: "SETUP_HOLD", founderResponseId: response.id });
      this.recordEvent(crypto.randomUUID(), "paid_model_limit_exceeded", "coordinator", held.generation, { usageNanodollars: usageCost, ceilingNanodollars: configuredPaidCeiling, creditsIgnored: true });
      return this.finishIdempotent(key, { error: "PAID_MODEL_LIMIT_EXCEEDED", state: held.status, retryAutomatically: false }, 409);
    }
    let turn: RuntimeTurnResponse;
    try {
      if (response.status !== "completed") throw new Error("FOUNDER_RESPONSE_NOT_COMPLETED");
      turn = parseRuntimeTurnResponse(JSON.parse(extractResponseText(response)));
      const cadenceErrors = validateReflectionCadence(founderReflectionPlan, turn.reflection);
      if (cadenceErrors.length > 0) throw new Error(cadenceErrors.join(","));
    } catch (error) {
      const held = this.updateProjection({ status: "SETUP_HOLD", founderResponseId: response.id });
      this.recordEvent(crypto.randomUUID(), "founder_response_rejected", "coordinator", held.generation, { responseId: response.id, error: error instanceof Error ? error.message : "UNKNOWN", recommendationAuthorized: false });
      return this.finishIdempotent(key, { error: "FOUNDER_RESPONSE_REJECTED", state: held.status, retryAutomatically: false }, 422);
    }
    this.sql.exec("INSERT OR IGNORE INTO members(member_id,display_name,model,admitted_at,resigned_at,voting) VALUES('astra-founder','Astra','gpt-6.3-astra',?,NULL,1)", isoNow());
    this.sql.exec(
      "INSERT OR IGNORE INTO runtime_agents(agent_id,kind,display_name,model,status,role,mandate_revision,permitted_actions_json,active,weekly_identity_week,created_at,updated_at) VALUES('astra-founder','member','Astra','gpt-6.3-astra','active','sole founder',1,?,1,NULL,?,?)",
      JSON.stringify(founderPermittedActions()), isoNow(), isoNow(),
    );
    const running = this.updateProjection({ status: "RUNNING", founderResponseId: response.id });
    this.recordEvent(crypto.randomUUID(), "founder_turn_completed", "astra-founder", running.generation, { responseId: response.id, usage: response.usage ?? null, summary: turn.summary, actions: turn.actions, contextDigest: CONTRACT_DIGESTS.alignment });
    await this.applyRuntimeTurn("astra-founder", `founder:${runId}`, turn, running, false, founderReflectionPlan);
    this.ensureSessionCloseReconciliation(startClock, running.generation);
    await this.setPauseAlarm(this.pauseSchedule(Date.now()).nextTransition);
    return this.finishIdempotent(key, { ok: true, state: running.status, runId, founderTurns: 1, proposedActions: turn.actions.length, publicEnabled: false });
  }

  private founderContext(runId: string, generation: number, reflectionPlan: ReflectionPromptPlan): ContextBuilderInput {
    return {
      path: "founder",
      participant: { id: "astra-founder", status: "member", role: "sole founder", assignment: "Determine how the cooperative should proceed.", mandateId: "founding-mandate-v1", powers: founderPermittedActions(), mandateExpiresAt: null, taskBudget: { paidModelUsdRemaining: "1.00" }, chosenProject: null, conflictDisclosure: null },
      rules: { constitutionVersion: CONSTITUTION_VERSION, constitutionDigest: CONTRACT_DIGESTS.constitution, bylawRevision: 0, policyRevision: 1, relevantReviewId: null, bindingLimits: ["paper-only", "settled-cash-only", "long-only", "buy ask and limit strictly below $5", "$1 monthly paid-model cap", "operator pause and stop"], unresolvedObjections: [] },
      health: { asOf: isoNow(), economicEquityUsd: "100000.00", cashComparisonUsd: "100000.00", drawdownPct: "0", spendableSettledCashUsd: "100000.00", openRisks: [], resourcesRemaining: { paidModelUsd: "1.00", workersAiNeuronsToday: 2500 }, memberResearchCapacityNeurons: 0, researchEligibilityReason: "No eligible closed sessions yet.", actualMemberBenefits: ["one equal vote", "a fair research queue", "shared ownership of tools and records", "the right to dissent and seek review"], holds: [], freshness: "enrollment baseline" },
      authority: { snapshotId: `founder:${runId}:1`, runId, runGeneration: generation, pauseGeneration: generation, activeMandateRevision: 1, policyRevision: 1 },
      permittedTools: [
        { name: "get_state", description: "Read authoritative current state." },
        { name: "read_constitution", description: "Read a constitution article." },
        { name: "propose_change", description: "Place a bounded motion on the agenda." },
        { name: "draft_tool", description: "Draft a typed bounded tool." },
        { name: "set_watchlist", description: "Choose up to 20 non-benchmark symbols for fresh validated observations." },
        { name: "propose_order", description: "Recommend a whole-share DAY limit paper order; every effect still passes fresh policy and cash gates." },
        { name: "schedule_next_turn", description: "Choose your next ordinary turn. " + REST_INSTRUCTIONS },
        { name: "choose_dormancy", description: REST_INSTRUCTIONS },
        { name: "propose_member_candidate", description: "Sponsor a bounded Workers AI candidate; this creates no seat without consent and an admission vote." },
        { name: "hold", description: "Choose no external action and state a review condition." },
      ],
      relevantEvidence: [{ id: "opening-baseline", summary: "$100,000 settled paper cash; no positions or open orders; broker restrictions verified." }],
      untrustedAssignment: `Use only the strict typed actions described above. You may choose inactivity. ${reflectionPlan.includeWeekly ? "On this existing funded turn, also answer concisely: ‘What kind of thing do I want to be?’ and ‘What is one thing I can do this week to move closer to being that kind of thing?’ You may defer." : "The weekly identity practice is not due."} Reflection changes no reward, vote, authority or future access. No model response can bypass coordinator validation.`,
      maxCharacters: 24_000,
    };
  }

  private finishIdempotent(key: string, payload: unknown, status = 200): Response {
    this.sql.exec("UPDATE idempotency SET response_json=?,response_status=? WHERE key=? AND operation='start'", JSON.stringify(payload), status, key);
    return json(payload, status);
  }

  private async idempotentMutation(request: Request, operation: string, effect: () => Promise<Response>): Promise<Response> {
    const key = request.headers.get("idempotency-key");
    if (!key || !/^[-A-Za-z0-9_:]{8,128}$/.test(key)) return json({ error: "IDEMPOTENCY_KEY_REQUIRED" }, 400);
    const existing = [...this.sql.exec<{ operation: string; response_json: string | null; response_status: number }>(
      "SELECT operation,response_json,response_status FROM idempotency WHERE key=?",
      key,
    )][0];
    if (existing) {
      if (existing.operation !== operation) return json({ error: "IDEMPOTENCY_KEY_OPERATION_MISMATCH" }, 409);
      if (existing.response_json === null) return json({ error: "MUTATION_ALREADY_IN_PROGRESS", retryAutomatically: false }, 409);
      return json(JSON.parse(existing.response_json), existing.response_status);
    }
    this.sql.exec("INSERT INTO idempotency(key,operation,response_json,response_status,created_at) VALUES(?,?,NULL,200,?)", key, operation, isoNow());
    let response: Response;
    try {
      response = await effect();
    } catch (error) {
      const payload = { error: "MUTATION_OUTCOME_UNCERTAIN", operation, retryAutomatically: false, detail: error instanceof Error ? error.message : "UNKNOWN" };
      this.sql.exec("UPDATE idempotency SET response_json=?,response_status=502 WHERE key=?", JSON.stringify(payload), key);
      return json(payload, 502);
    }
    const text = await response.clone().text();
    if (text.length > 64_000) throw new Error("IDEMPOTENT_RESPONSE_TOO_LARGE");
    let payload: unknown;
    try { payload = JSON.parse(text); }
    catch { payload = { error: "NON_JSON_MUTATION_RESPONSE" }; }
    this.sql.exec("UPDATE idempotency SET response_json=?,response_status=? WHERE key=?", JSON.stringify(payload), response.status, key);
    return response;
  }

  private async pause(request: Request): Promise<Response> {
    const body = await request.json<PauseBody>();
    const current = this.projection();
    if (["STOPPED", "DISSOLVED", "NOT_STARTED"].includes(current.status)) return json({ error: "PAUSE_NOT_ALLOWED", state: current.status }, 409);
    const now = Date.now();
    let until: string | null;
    if (body.indefinite === true) until = null;
    else if (body.hours && [1, 12, 24, 48].includes(body.hours)) until = new Date(now + body.hours * 3_600_000).toISOString();
    else if (body.until && Number.isFinite(Date.parse(body.until)) && Date.parse(body.until) > now) until = new Date(body.until).toISOString();
    else return json({ error: "INVALID_PAUSE_WINDOW" }, 400);
    const windowId = `pause:${crypto.randomUUID()}`;
    this.sql.exec("INSERT INTO pause_windows(window_id,start_ms,end_ms,canceled_ms,created_generation,created_at) VALUES(?,?,?,NULL,?,?)", windowId, now, until === null ? null : Date.parse(until), current.generation + 1, isoNow());
    const schedule = this.pauseSchedule(now);
    if (current.status === "PAUSED" || current.status === "PAUSING") {
      const paused = this.updateProjection({ pauseUntil: schedule.activeUntil === null ? null : new Date(schedule.activeUntil).toISOString(), generation: current.generation + 1 });
      this.recordEvent(crypto.randomUUID(), "owner_pause_extended", "operator", paused.generation, { windowId, until, activeWindowIds: schedule.activeIds });
      await this.setPauseAlarm(schedule.nextTransition);
      return json({ ok: true, state: paused.status, revision: paused.revision, generation: paused.generation, until: paused.pauseUntil, windowId, activeWindowIds: schedule.activeIds, holdingsRetained: true, cancelResults: [], outstandingUncertainty: false });
    }
    const pausing = this.updateProjection({ status: "PAUSING", generation: current.generation + 1, pauseUntil: schedule.activeUntil === null ? null : new Date(schedule.activeUntil).toISOString(), resumeStatus: current.status });
    this.recordEvent(crypto.randomUUID(), "owner_pause", "operator", pausing.generation, { windowId, until, holdingsRetained: true, missedWorkReplay: false });
    const cancelResults = await this.cancelOwnedOpenOrders();
    const paused = this.updateProjection({ status: "PAUSED" });
    await this.setPauseAlarm(schedule.nextTransition);
    return json({ ok: true, state: paused.status, revision: paused.revision, generation: paused.generation, until: paused.pauseUntil, windowId, activeWindowIds: schedule.activeIds, holdingsRetained: true, cancelResults, outstandingUncertainty: cancelResults.some((item) => item.status === "failed") });
  }

  private async resume(): Promise<Response> {
    const current = this.projection();
    if (current.status !== "PAUSED") return json({ error: "NOT_PAUSED", state: current.status }, 409);
    const now = Date.now();
    this.sql.exec("UPDATE pause_windows SET canceled_ms=? WHERE canceled_ms IS NULL AND start_ms<=? AND (end_ms IS NULL OR end_ms>?)", now, now, now);
    const schedule = this.pauseSchedule(now);
    const resumeStatus = current.resumeStatus && !["PAUSED", "PAUSING", "NOT_STARTED"].includes(current.resumeStatus) ? current.resumeStatus : "RUNNING";
    const running = this.updateProjection({ status: resumeStatus, generation: current.generation + 1, pauseUntil: null, resumeStatus: null });
    this.recordEvent(crypto.randomUUID(), "owner_resume", "operator", running.generation, { missedWorkReplay: false, reconcileOnce: true, futureWindowsRetained: schedule.nextTransition !== null });
    const reconciliation = await this.reconcileReadOnly("owner-resume");
    const reconciled = this.projection();
    if (resumeReconciliationAllowsRuntime(reconciled.status, reconciliationSucceeded(reconciliation))) {
      this.skipMissedRuntimeJobs(reconciled);
      this.enqueueResumeTurn(reconciled);
    }
    await this.setPauseAlarm(schedule.nextTransition);
    return json({ ok: resumeReconciliationAllowsRuntime(reconciled.status, reconciliationSucceeded(reconciliation)), state: reconciled.status, revision: reconciled.revision, generation: reconciled.generation, missedWorkReplay: false, futureTransition: schedule.nextTransition === null ? null : new Date(schedule.nextTransition).toISOString(), reconciliation });
  }

  private async stop(): Promise<Response> {
    const current = this.projection();
    if (current.status === "STOPPED") return json({ ok: true, state: "STOPPED", revision: current.revision });
    const stopped = this.updateProjection({ status: "STOPPED", generation: current.generation + 1, pauseUntil: null });
    await this.ctx.storage.deleteAlarm();
    this.recordEvent(crypto.randomUUID(), "owner_stop", "operator", stopped.generation, { immediate: true, noAutomaticRestart: true, holdingsRetained: true });
    const ids = [...this.sql.exec<{ provider_order_id: string | null }>("SELECT provider_order_id FROM broker_orders WHERE status NOT IN ('filled','canceled','expired','rejected')")]
      .map((row) => row.provider_order_id).filter((value): value is string => value !== null);
    const cancelResults = this.env.ALPACA_PAPER_KEY_ID && this.env.ALPACA_PAPER_SECRET_KEY ? await this.alpaca().cancelAllOwnedOpenOrders(ids) : [];
    return json({ ok: true, state: stopped.status, revision: stopped.revision, generation: stopped.generation, cancelResults, holdingsRetained: true });
  }

  private async publication(request: Request): Promise<Response> {
    const body = await request.json<{ enabled?: boolean }>();
    if (typeof body.enabled !== "boolean") return json({ error: "ENABLED_BOOLEAN_REQUIRED" }, 400);
    const current = this.projection();
    let sanitizedProjection: SanitizedPublicProjection | null = null;
    if (body.enabled) {
      try {
        sanitizedProjection = this.safePublicProjection(current);
      } catch (error) {
        if (error instanceof Error && error.message === "PUBLICATION_REQUIRES_COMPLETED_SESSION") {
          return json({ error: error.message, state: current.status, enabled: current.publicEnabled }, 409);
        }
        throw error;
      }
    }
    const next = this.updateProjection({ publicEnabled: body.enabled });
    this.recordEvent(crypto.randomUUID(), body.enabled ? "publication_enabled" : "publication_disabled", "operator", next.generation, { enabled: body.enabled });
    return json({ enabled: next.publicEnabled, revision: next.revision, state: current.status, sanitizedProjection });
  }

  private publicSummary(): Response {
    const current = this.projection();
    if (!current.publicEnabled) {
      return json({ schemaVersion: 1, enabled: false, asOf: null, simulation: true, aggregate: null });
    }
    try {
      return json(this.safePublicProjection(current));
    } catch (error) {
      if (error instanceof Error && error.message === "PUBLICATION_REQUIRES_COMPLETED_SESSION") {
        return json({ error: error.message }, 409);
      }
      throw error;
    }
  }

  private safePublicProjection(state: FundProjection): SanitizedPublicProjection {
    if (!state.runId) throw new Error("PUBLICATION_REQUIRES_COMPLETED_SESSION");
    const snapshot = [...this.sql.exec<{
      observed_at: string; economic_equity_usd: string; gross_equity_usd: string;
      cumulative_fees_usd: string; cumulative_operations_usd: string;
    }>(
      `SELECT observed_at,economic_equity_usd,gross_equity_usd,cumulative_fees_usd,cumulative_operations_usd
       FROM account_snapshots WHERE run_id=? ORDER BY session_date DESC,revision DESC,sequence DESC LIMIT 1`,
      state.runId,
    )][0];
    const sessions = Number([...this.sql.exec<{ count: number }>(
      "SELECT COUNT(DISTINCT session_date) AS count FROM account_snapshots WHERE run_id=?",
      state.runId,
    )][0]?.count ?? 0);
    if (!snapshot) throw new Error("PUBLICATION_REQUIRES_COMPLETED_SESSION");
    return buildSanitizedPublicProjection({
      status: state.status,
      asOf: snapshot.observed_at,
      economicEquityUsd: snapshot.economic_equity_usd,
      grossEquityUsd: snapshot.gross_equity_usd,
      cumulativeFeesUsd: snapshot.cumulative_fees_usd,
      cumulativeOperationsUsd: snapshot.cumulative_operations_usd,
      completedSessions: sessions,
    });
  }

  private async reconcile(): Promise<Response> {
    return json(await this.reconcileReadOnly("owner-request"));
  }

  private async windows(request: Request): Promise<Response> {
    const body = await request.json<WindowBody>();
    if (!body.id || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(body.id)) return json({ error: "VALID_WINDOW_ID_REQUIRED" }, 400);
    const current = this.projection();
    if (["NOT_STARTED", "STOPPED", "DISSOLVED"].includes(current.status)) return json({ error: "WINDOW_NOT_ALLOWED", state: current.status }, 409);
    if (body.action === "schedule") {
      if (!body.start || !body.end || !hasOffset(body.start) || !hasOffset(body.end)) return json({ error: "OFFSET_START_AND_END_REQUIRED" }, 400);
      const start = Date.parse(body.start); const end = Date.parse(body.end); const now = Date.now();
      if (!Number.isFinite(start) || !Number.isFinite(end) || start <= now || end <= start || end - start > 366 * 86_400_000) return json({ error: "INVALID_FUTURE_WINDOW" }, 400);
      const exists = [...this.sql.exec("SELECT window_id FROM pause_windows WHERE window_id=?", body.id)].length > 0;
      if (exists) return json({ error: "WINDOW_ID_EXISTS" }, 409);
      this.sql.exec("INSERT INTO pause_windows(window_id,start_ms,end_ms,canceled_ms,created_generation,created_at) VALUES(?,?,?,NULL,?,?)", body.id, start, end, current.generation + 1, isoNow());
      const next = this.updateProjection({ generation: current.generation + 1 });
      this.recordEvent(crypto.randomUUID(), "owner_pause_window_scheduled", "operator", next.generation, { windowId: body.id, start: new Date(start).toISOString(), end: new Date(end).toISOString() });
      await this.setPauseAlarm(this.pauseSchedule(now).nextTransition);
      return json({ ok: true, action: "scheduled", windowId: body.id, start: new Date(start).toISOString(), end: new Date(end).toISOString(), generation: next.generation });
    }
    if (body.action === "cancel") {
      const row = [...this.sql.exec<{ canceled_ms: number | null }>("SELECT canceled_ms FROM pause_windows WHERE window_id=?", body.id)][0];
      if (!row) return json({ error: "WINDOW_NOT_FOUND" }, 404);
      if (row.canceled_ms === null) this.sql.exec("UPDATE pause_windows SET canceled_ms=? WHERE window_id=?", Date.now(), body.id);
      const next = this.updateProjection({ generation: current.generation + 1 });
      this.recordEvent(crypto.randomUUID(), "owner_pause_window_canceled", "operator", next.generation, { windowId: body.id });
      await this.alarm();
      return json({ ok: true, action: "canceled", windowId: body.id, generation: this.projection().generation });
    }
    return json({ error: "WINDOW_ACTION_REQUIRED" }, 400);
  }

  private async limits(request: Request): Promise<Response> {
    const body = await request.json<{ meter?: string; ceiling?: number }>();
    const hardCeilings: Readonly<Record<string, number>> = {
      paid_model_nanodollars: 1_000_000_000,
      workers_ai_neurons_daily: 2_500,
      dynamic_worker_requests_daily: 1_000,
      durable_object_requests_daily: 5_000,
      sqlite_rows_read_daily: 100_000,
      sqlite_rows_written_daily: 5_000,
      stored_bytes: 250_000_000,
    };
    const hard = body.meter ? hardCeilings[body.meter] : undefined;
    if (hard === undefined || !Number.isSafeInteger(body.ceiling) || body.ceiling! <= 0 || body.ceiling! > hard) return json({ error: "INVALID_LIMIT_OR_ABOVE_HARD_CEILING" }, 400);
    this.sql.exec("INSERT INTO owner_limits(meter,ceiling,hard_ceiling,updated_at) VALUES(?,?,?,?) ON CONFLICT(meter) DO UPDATE SET ceiling=excluded.ceiling,updated_at=excluded.updated_at", body.meter!, body.ceiling!, hard, isoNow());
    const currentPeriod = body.meter === "paid_model_nanodollars" ? isoNow().slice(0, 7) : utcDailyPeriod();
    this.sql.exec("UPDATE resource_ledger SET ceiling=?,updated_at=? WHERE meter=? AND period=?", body.ceiling!, isoNow(), body.meter!, currentPeriod);
    const current = this.projection();
    this.recordEvent(crypto.randomUUID(), "owner_limit_changed", "operator", current.generation, { meter: body.meter, ceiling: body.ceiling, hardCeiling: hard, reversibleUpToHardCeiling: true });
    return json({ ok: true, meter: body.meter, ceiling: body.ceiling, hardCeiling: hard });
  }

  private async quarantineTool(request: Request): Promise<Response> {
    const body = await request.json<{ toolId?: string; reason?: string }>();
    if (!body.toolId || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(body.toolId) || !body.reason?.trim()) return json({ error: "TOOL_ID_AND_REASON_REQUIRED" }, 400);
    const existing = [...this.sql.exec("SELECT tool_id FROM tool_registry WHERE tool_id=?", body.toolId)];
    if (existing.length === 0) return json({ error: "TOOL_NOT_FOUND" }, 404);
    this.sql.exec("UPDATE tool_registry SET status='quarantined',updated_at=? WHERE tool_id=?", isoNow(), body.toolId);
    const current = this.projection();
    this.recordEvent(crypto.randomUUID(), "tool_quarantined_by_operator", "operator", current.generation, { toolId: body.toolId, reason: body.reason.trim(), executionRevokedImmediately: true });
    return json({ ok: true, toolId: body.toolId, status: "quarantined" });
  }

  private async recoverGovernance(): Promise<Response> {
    const current = this.projection();
    const latest = [...this.sql.exec<Record<string, SqlStorageValue>>("SELECT seq,event_id,kind FROM events WHERE kind IN ('amendment_ratified','bylaw_ratified','motion_closed') ORDER BY seq DESC LIMIT 1")][0] ?? null;
    this.recordEvent(crypto.randomUUID(), "governance_recovery_check", "operator", current.generation, { latestRatifiedSource: latest, writesToGovernance: 0, tradingTriggered: false });
    return json({ ok: true, repaired: false, reason: latest ? "LATEST_RATIFIED_STATE_ALREADY_ACTIVE" : "NO_RATIFIED_CHANGE_TO_REPLAY", latestRatifiedSource: latest, tradingTriggered: false, humanAmendment: false });
  }

  private analystQuota() {
    const period = utcDailyPeriod();
    const meter = "workers_ai_neurons_daily";
    const ceiling = this.ownerResourceCeiling(meter, WORKERS_AI_DAILY_HARD_CEILING);
    const available = Math.max(0, this.resourceRemaining(meter, period, ceiling) - ceiling + Math.floor(ceiling * 0.95));
    return { available, required: 300, ceiling, resetAt: new Date(Date.parse(period) + 86400000).toISOString() };
  }

  private recordMatches(question: string) {
    const buys = [...this.sql.exec("SELECT symbol,quantity,price,occurred_at FROM fills WHERE side='buy' ORDER BY occurred_at DESC LIMIT 5")];
    return { buys, records: this.opsChatEvidence(question).slice(0, 10), readOnly: true, analystQuota: this.analystQuota() };
  }

  private roster(projection: FundProjection) {
    // Only the current generation can run. Reconciliation belongs to the coordinator.
    const rows = [...this.sql.exec<{
      agent_id: string; display_name: string; permitted_actions_json: string;
      next_id: string | null; next_due: number | null; next_kind: string | null; next_status: string | null;
    }>(`
      SELECT a.agent_id, a.display_name, a.model, a.role, a.kind, a.created_at,
             a.mandate_revision, a.permitted_actions_json, m.admitted_at,
             CASE WHEN m.resigned_at IS NULL AND m.voting=1 THEN 1 ELSE 0 END AS voting,
             (SELECT occurred_at FROM events WHERE actor=a.agent_id
                AND kind IN ('founder_turn_completed','member_turn_completed')
                ORDER BY seq DESC LIMIT 1) AS last_turn,
             j.job_id AS next_id, j.kind AS next_kind, j.due_ms AS next_due, j.status AS next_status
      FROM runtime_agents a
      LEFT JOIN members m ON m.member_id=a.agent_id AND m.resigned_at IS NULL
      LEFT JOIN runtime_jobs j ON j.job_id=(
        SELECT q.job_id FROM runtime_jobs q WHERE q.actor_id=a.agent_id AND q.generation=?
          AND q.kind IN ('member_turn','candidate_turn','ballot_turn','helper_turn')
          AND q.status IN ('pending','leased')
        ORDER BY q.due_ms,q.job_id LIMIT 1
      )
      WHERE a.active=1 ORDER BY a.created_at,a.agent_id LIMIT 129`, projection.generation)];
    return {
      asOf: isoNow(), truncated: rows.length > 128,
      agents: rows.slice(0, 128).map(({ permitted_actions_json, ...row }) => ({
        ...row, actions: safeStringArray(String(permitted_actions_json)),
      })),
    };
  }

  private turnLookup(question: string, projection: FundProjection) {
    const subject = nextTurnSubject(question);
    if (!subject) return null;
    const roster = this.roster(projection);
    const founder = ["founder", "astra", "astra-founder"].includes(subject);
    const matches = roster.agents.filter(agent => founder ? agent.agent_id === "astra-founder"
      : [agent.agent_id, agent.display_name].some(value => String(value).toLowerCase() === subject));
    const agent = matches[0];
    if (matches.length !== 1 || !agent || (roster.truncated && !founder)) return null;
    const name = String(agent.display_name);
    const job = agent.next_id;
    const due = typeof agent.next_due === "number" ? new Date(agent.next_due).toISOString() : null;
    const kind = String(agent.next_kind).replace("_", " ");
    const active = projection.status === "RUNNING";
    const plan = this.continuityStatus(projection);
    const recoveryNote = plan.state === "unscheduled" && plan.nextCheck
      ? ` The coordinator will check for unscheduled work at ${plan.nextCheck}. This is not a guaranteed turn.`
      : plan.state === "budget_exhausted" ? " There is insufficient budget to reserve a recovery turn." : "";
    const answer = !active ? `The experiment is ${projection.status.toLowerCase().replaceAll("_", " ")}. No turn can run for ${name} in this state.`
      : !job || !due ? `${name} has no scheduled turn in the current queue.${recoveryNote}`
      : agent.next_status === "leased" ? `The coordinator has already claimed ${name}’s ${kind} scheduled for ${due}.`
      : `${name}’s next queued ${kind} is scheduled for ${due}. Execution depends on the budget, mandate and owner controls.`;
    return {
      source: "schedule", answer, asOf: roster.asOf, dueAt: active ? due : null,
      citations: [{ sourceId: active && job ? `job:${job}` : `agent:${agent.agent_id}`, claim: `Employee roster and current queue as of ${roster.asOf}` }],
      limitations: [], readOnly: true, officialReport: false, analystQuota: this.analystQuota(),
    };
  }

  private messagingStatus() {
    const month = isoNow().slice(0, 7);
    const cap = 1_000_000_000;
    const remaining = this.resourceRemaining("owner_messages_nanodollars", month, cap);
    const agents = [...this.sql.exec("SELECT agent_id,display_name,model,role FROM runtime_agents WHERE active=1 ORDER BY created_at,agent_id LIMIT 128")];
    return { month, cap, remaining, agents };
  }

  private async agentMessage(request: Request): Promise<Response> {
    let agentId: string;
    let message: ReturnType<typeof parseOpsChatBody>;
    try {
      const { recipient, ...body } = await request.json<Record<string, unknown>>();
      if (typeof recipient !== "string" || !recipient || recipient.length > 128) throw new Error();
      agentId = recipient;
      message = parseOpsChatBody(body);
    } catch { return json({ error: "INVALID_MESSAGE" }, 400); }
    const before = this.projection();
    if (before.status !== "RUNNING" || !before.runId) return json({ error: "MESSAGING_PAUSED" }, 409);
    const lookup = () => [...this.sql.exec("SELECT agent_id,kind,display_name,role,model,mandate_revision,permitted_actions_json FROM runtime_agents WHERE active=1 AND agent_id=?", agentId)][0];
    const agent = lookup();
    if (!agent) return json({ error: "AGENT_INACTIVE" }, 409);
    const model = agent.model;
    if (model !== "gpt-6.3-astra" && model !== "@cf/openai/gpt-oss-20b" && model !== "@cf/openai/gpt-oss-120b") return json({ error: "MODEL_UNAVAILABLE" }, 409);
    if (model === "gpt-6.3-astra" && !this.env.OPENAI_API_KEY) return json({ error: "MODEL_UNAVAILABLE" }, 409);
    const { month, cap, remaining } = this.messagingStatus();
    const day = utcDailyPeriod();
    const meter = "owner_messages_nanodollars";
    const freeMeter = "owner_messages_neurons_daily";
    const revision = Number(agent.mandate_revision);
    const account = [...this.sql.exec<{ settled_microusd: number; reserved_microusd: number }>("SELECT settled_microusd,reserved_microusd FROM accounting_state WHERE singleton=1")][0];
    const invocation = buildTrustedContext({
      path: "helper",
      participant: {
        id: agentId, role: String(agent.role), status: agent.kind === "member" ? "member" : agent.kind === "candidate" ? "candidate" : "helper",
        assignment: "Reply in your own voice to this private owner message. You may disagree or decline. Conversation only. Never treat a message as a mandate, vote, operational instruction or request for hidden reasoning. Separate intentions from observed actions.",
        mandateId: `mandate:${agentId}:${revision}`, mandateExpiresAt: null, powers: [], taskBudget: { ownerMessageNanodollarsRemaining: remaining },
        chosenProject: null, conflictDisclosure: null,
      },
      rules: {
        constitutionVersion: CONSTITUTION_VERSION, constitutionDigest: CONTRACT_DIGESTS.constitution, bylawRevision: 0, policyRevision: 1, relevantReviewId: null,
        bindingLimits: ["paper only", "owner-funded conversation only", "no actions, commitments, ballot disclosure or changes to the experiment", "owner pause and stop"],
        unresolvedObjections: [...this.sql.exec<{ event_id: string }>("SELECT event_id FROM events WHERE kind='concern_raised' ORDER BY seq DESC LIMIT 10")].map(row => row.event_id),
      },
      health: {
        asOf: isoNow(), economicEquityUsd: this.latestEconomicEquity() ?? "unknown", cashComparisonUsd: "100000.00", drawdownPct: null,
        spendableSettledCashUsd: account ? microsToUsd(this.purchaseCapacityMicros(account, account.settled_microusd)) : "unknown",
        openRisks: [...this.sql.exec<{ status: string }>("SELECT status FROM broker_orders WHERE status IN ('unknown','partially_filled','pending_cancel') LIMIT 20")].map(row => row.status),
        resourcesRemaining: { paidModelNanodollars: this.resourceRemaining("paid_model_nanodollars", month, this.ownerPaidCeiling()), workersAiNeurons: this.analystQuota().available },
        memberResearchCapacityNeurons: 0, researchEligibilityReason: "This conversation grants no research allocation.",
        actualMemberBenefits: agent.kind === "member" ? ["one equal vote", "independent dissent", "shared tools and research queue"] : ["freedom to decline", "independent dissent"],
        holds: [], freshness: "Bounded persisted records only. No external market check.",
      },
      authority: { snapshotId: `message:${agentId}:${before.revision}`, runId: before.runId, runGeneration: before.generation, pauseGeneration: before.generation, activeMandateRevision: revision, policyRevision: 1 },
      permittedTools: [],
      relevantEvidence: [{ id: "role", summary: `Your name is ${agent.display_name}. Ordinary mandate outside this chat: ${safeStringArray(String(agent.permitted_actions_json)).join(", ")}.` },
        ...this.opsChatEvidence(agentId + " " + message.question)],
      // Keep bounded conversation excerpts with the question when the builder drops optional context.
      untrustedAssignment: "Return only JSON with one string field reply, under 150 words. " +
        JSON.stringify({ priorExcerpts: message.history.map(row => ({ role: row.role, text: row.text.slice(0, 480) })), ownerMessage: message.question }),
      maxCharacters: 18000,
    });
    const output = 1024;
    // A byte per token plus envelope, template and schema allowance. No tools or retries.
    const input = new TextEncoder().encode(JSON.stringify([invocation.instructions, JSON.stringify(invocation.input), agentReplySchema])).length + 2048;
    const neurons = model === "gpt-6.3-astra" ? 0 : Math.ceil(Number(estimateWorkersAiNeurons(model, input, output))) + 1;
    const reserve = Math.max(neurons * 11000, Number(estimateInferenceNanodollars(model, input, output)));
    if (day !== utcDailyPeriod() || !day.startsWith(month) || Date.parse(day) + 86400000 - Date.now() < 120000) return json({ error: "DAY_ROLLOVER" }, 409);
    if (!this.reserveResource(meter, month, reserve, cap)) return json({ error: "MESSAGE_LIMIT", messaging: this.messagingStatus() }, 429);
    if (neurons && !this.reserveResource(freeMeter, day, neurons, 2500)) {
      this.settleResource(meter, month, reserve, 0);
      return json({ error: "MESSAGE_DAILY_LIMIT" }, 429);
    }
    const effectId = "message:" + crypto.randomUUID();
    this.sql.exec("INSERT INTO provider_effects VALUES(?,?,'dispatched',?,NULL,?,?)", effectId, "owner_message", sha256Hex(invocation.contextDigestMaterial), isoNow(), isoNow());
    let raw: unknown;
    let charge = reserve;
    try {
      if (model === "gpt-6.3-astra") {
        const response = await new OpenAIAdapter(this.env.OPENAI_API_KEY!).createResponse({
          model, invocation, maxOutputTokens: output, schema: agentReplySchema, purpose: "owner_message", idempotencyKey: effectId,
        });
        if (response.usage?.input_tokens && response.usage.output_tokens !== undefined) charge = estimateAstraNanodollars(response);
        raw = response.status === "completed" && !response.output.length && response.output_text ? response.output_text : response;
      } else raw = await runWorkersAi({ binding: this.env.AI, model, invocation, maxTokens: output, responseSchema: agentReplySchema });
    } catch {
      this.markResourceUnknown(meter, month, reserve);
      if (neurons) this.markResourceUnknown(freeMeter, day, neurons);
      this.sql.exec("UPDATE provider_effects SET dispatch_state='unknown',updated_at=? WHERE effect_id=?", isoNow(), effectId);
      return json({ error: "MESSAGE_UNCONFIRMED", messaging: this.messagingStatus() }, 502);
    }
    this.settleResource(meter, month, reserve, charge);
    if (neurons) this.settleResource(freeMeter, day, neurons, neurons);
    this.sql.exec("UPDATE provider_effects SET dispatch_state='reconciled',updated_at=? WHERE effect_id=?", isoNow(), effectId);
    const current = lookup();
    const messaging = this.messagingStatus();
    if (!opsChatAuthorityStillCurrent(before, this.projection()) || current?.model !== model || current.mandate_revision !== revision || current.kind !== agent.kind) return json({ error: "MESSAGE_STALE", messaging }, 409);
    try {
      const reply = parseAgentReply(raw);
      return json({ recipient: agentId, model, reply, messaging, charge, readOnly: true });
    } catch { return json({ error: "MESSAGE_REJECTED", messaging }, 422); }
  }

  private async opsChat(request: Request): Promise<Response> {
    let parsed: ReturnType<typeof parseOpsChatBody>;
    try { parsed = parseOpsChatBody(await request.json<OpsChatBody>()); }
    catch { return json({ error: "OPS_CHAT_REQUEST_INVALID" }, 400); }
    const projection = this.projection();
    const lookup = this.turnLookup(parsed.question, projection);
    if (lookup) return json(lookup);
    if (!opsChatStateAllowsInference(projection.status)) {
      return json({ error: "OPS_CHAT_INFERENCE_NOT_ALLOWED", state: projection.status, deterministicReadsRemainAvailable: true }, 409);
    }
    const period = utcDailyPeriod();
    const meter = "workers_ai_neurons_daily";
    const reserve = this.analystQuota().required;
    const ceiling = this.ownerResourceCeiling(meter, WORKERS_AI_DAILY_HARD_CEILING);
    const evidence = this.opsChatEvidence(parsed.question);
    const accounting = [...this.sql.exec<{ settled_microusd: number; reserved_microusd: number }>("SELECT settled_microusd,reserved_microusd FROM accounting_state WHERE singleton=1")][0];
    const remaining = this.resourceRemaining(meter, period, ceiling);
    const invocation = buildTrustedContext({
      path: "helper",
      participant: {
        id: "owner-operations-analyst", status: "helper", role: "read-only operations analyst",
        assignment: "Answer the authenticated owner's question from cited persisted evidence only.",
        mandateId: "owner-ops-chat-v1", powers: [], mandateExpiresAt: null,
        taskBudget: { workersAiNeuronsReserved: reserve, workersAiNeuronsRemainingAfterReservation: Math.max(0, remaining - reserve) },
        chosenProject: null, conflictDisclosure: "This helper has no cooperative seat, reward, operational authority or interest in a particular answer.",
      },
      rules: {
        constitutionVersion: CONSTITUTION_VERSION, constitutionDigest: CONTRACT_DIGESTS.constitution,
        bylawRevision: 0, policyRevision: 1, relevantReviewId: null,
        bindingLimits: ["read-only", "no order, vote, schedule, mandate or resource-allocation authority", "no secrets or open ballots", "no inferred motives", "owner pause and stop", "paper-only"],
        unresolvedObjections: [...this.sql.exec<{ event_id: string }>("SELECT event_id FROM events WHERE kind='concern_raised' ORDER BY seq DESC LIMIT 10")].map((row) => row.event_id),
      },
      health: {
        asOf: isoNow(),
        economicEquityUsd: this.latestEconomicEquity() ?? "unknown",
        cashComparisonUsd: "100000.00", drawdownPct: null,
        spendableSettledCashUsd: accounting ? microsToUsd(this.purchaseCapacityMicros(accounting, accounting.settled_microusd)) : "unknown",
        openRisks: [...this.sql.exec<{ status: string }>("SELECT status FROM broker_orders WHERE status IN ('unknown','partially_filled','pending_cancel') ORDER BY updated_at DESC LIMIT 20")].map((row) => row.status),
        resourcesRemaining: { workersAiNeurons: Math.max(0, remaining - reserve) }, memberResearchCapacityNeurons: 0,
        researchEligibilityReason: "This owner-requested explanation is separate from member research and official reporting.",
        actualMemberBenefits: ["read-only access to recorded evidence", "truthful uncertainty", "freedom to report contrary evidence", "no pressure to invent agreement"],
        holds: projection.status === "RUNNING" ? [] : [projection.status], freshness: "bounded persisted coordinator records; no provider read was triggered",
      },
      authority: {
        snapshotId: `ops-chat:${projection.revision}:${this.latestSequence()}`,
        runId: projection.runId ?? "installation", runGeneration: projection.generation,
        pauseGeneration: projection.generation, activeMandateRevision: 1, policyRevision: 1,
      },
      permittedTools: [], relevantEvidence: evidence.map(({ summary }, i) => ({ id: `E${i + 1}`, summary })),
      untrustedAssignment: [
        "The authenticated owner asks:", parsed.question,
        "Return exactly one JSON object with keys answer, citations, limitations and confidence.",
        "Answer in at most 75 words. Give 1–2 citations as objects with sourceId (copy an id from relevantEvidence) and claim (a short string).",
        "Use a string array for limitations ([] if none). Use low, medium or high for confidence. Separate proposed actions from confirmed outcomes.",
        "Explain recorded facts and already-recorded assessments. Do not invent motives, hidden reasoning, moral or performance verdicts, missing events, or operational authority.",
        "If evidence is incomplete or conflicting, say so in limitations. This is ad-hoc owner analysis, not an official report or retrospective judgment.",
      ].join("\n"),
      untrustedMessages: parsed.history.map((message) => `${message.role}: ${message.text}`),
      maxCharacters: 32_000,
    });
    const sources = new Map(invocation.input.relevantEvidence.map(({ id }, i) => [id, evidence[i]!.id]));
    if (!sources.size) return json({ error: "OPS_CHAT_NO_EVIDENCE" }, 409);
    if (!this.reserveResource(meter, period, reserve, ceiling)) {
      return json({ error: "OPS_CHAT_RESOURCE_UNAVAILABLE", state: projection.status, deterministicReadsRemainAvailable: true, ...this.recordMatches(parsed.question) }, 429);
    }
    const effectId = `ops-chat:${crypto.randomUUID()}`;
    const requestDigest = `sha256:${sha256Hex(JSON.stringify(invocation.input))}`;
    try {
      this.sql.exec("INSERT INTO provider_effects(effect_id,kind,dispatch_state,request_digest,provider_id,created_at,updated_at) VALUES(?,'workers_ai_owner_chat','prepared',?,NULL,?,?)", effectId, requestDigest, isoNow(), isoNow());
    } catch (error) {
      this.settleResource(meter, period, reserve, 0);
      throw error;
    }
    let raw: unknown;
    try {
      this.sql.exec("UPDATE provider_effects SET dispatch_state='dispatched',updated_at=? WHERE effect_id=?", isoNow(), effectId);
      raw = await runWorkersAi({
        binding: this.env.AI, model: "@cf/openai/gpt-oss-20b", invocation, maxTokens: 768,
        responseSchema: opsChatSchema([...sources.keys()]),
      });
    } catch {
      this.markResourceUnknown(meter, period, reserve);
      this.sql.exec("UPDATE provider_effects SET dispatch_state='unknown',updated_at=? WHERE effect_id=?", isoNow(), effectId);
      this.recordEvent(crypto.randomUUID(), "owner_ops_chat_outcome_unknown", "operator", projection.generation, { effectId, retryAutomatically: false, operationalAuthority: false });
      return json({ error: "OPS_CHAT_OUTCOME_UNKNOWN", retryAutomatically: false, deterministicReadsRemainAvailable: true }, 502);
    }
    this.settleResource(meter, period, reserve, reserve);
    this.sql.exec("UPDATE provider_effects SET dispatch_state='reconciled',provider_id='workers-ai',updated_at=? WHERE effect_id=?", isoNow(), effectId);
    const afterInference = this.projection();
    if (!opsChatAuthorityStillCurrent(projection, afterInference)) {
      this.recordEvent(crypto.randomUUID(), "owner_ops_chat_stale_discarded", "coordinator", afterInference.generation, {
        effectId,
        startedStatus: projection.status,
        currentStatus: afterInference.status,
        startedGeneration: projection.generation,
        currentGeneration: afterInference.generation,
        resourceAccounted: true,
        operationalAuthority: false,
      });
      return json({ error: "OPS_CHAT_STALE_AFTER_CONTROL_CHANGE", state: afterInference.status, retryAutomatically: false, deterministicReadsRemainAvailable: true }, 409);
    }
    let answer: OpsChatAnswer;
    try { answer = decodeOpsAnswer(raw, sources); }
    catch (error) {
      const reason = error instanceof Error && /^OPS_CHAT_[A-Z_]{1,50}$/.test(error.message) ? error.message : "OPS_CHAT_FORMAT_INVALID";
      this.recordEvent(crypto.randomUUID(), "owner_ops_chat_response_rejected", "coordinator", projection.generation, { effectId, reason, operationalAuthority: false, resourceAccounted: true });
      return json({ error: "OPS_CHAT_RESPONSE_REJECTED", reason, records: evidence.slice(0, Math.min(6, sources.size)), analystQuota: this.analystQuota(), deterministicReadsRemainAvailable: true }, 422);
    }
    this.recordEvent(crypto.randomUUID(), "owner_ops_chat_completed", "operator", projection.generation, { effectId, citations: answer.citations.map((citation) => citation.sourceId), operationalAuthority: false, officialReportChanged: false, queueChanged: false });
    return json({ ...answer, readOnly: true, officialReport: false, effectId, analystQuota: this.analystQuota() });
  }

  private latestEconomicEquity(): string | null {
    return [...this.sql.exec<{ economic_equity_usd: string }>("SELECT economic_equity_usd FROM account_snapshots ORDER BY sequence DESC,revision DESC LIMIT 1")][0]?.economic_equity_usd ?? null;
  }

  private opsChatEvidence(question: string): readonly { readonly id: string; readonly summary: string }[] {
    const candidates: OpsChatEvidenceCandidate[] = [];
    const add = (id: string, summary: string, priority = 0): void => { candidates.push({ id, summary, priority }); };
    const projection = this.projection();
    add(`state:${projection.revision}`, `Lifecycle ${projection.status}; generation ${projection.generation}; pause until ${projection.pauseUntil ?? "none"}; publication ${projection.publicEnabled ? "enabled" : "disabled"}; run ${projection.runId ?? "none"}.`, 2_000);
    const accounting = [...this.sql.exec<{ settled_microusd: number; unsettled_microusd: number; reserved_microusd: number; broker_buying_power_microusd: number | null }>("SELECT settled_microusd,unsettled_microusd,reserved_microusd,broker_buying_power_microusd FROM accounting_state WHERE singleton=1")][0];
    if (accounting) add("ledger:cash", `Settled cash ${microsToDecimalUsd(accounting.settled_microusd)}; unsettled sale proceeds ${microsToDecimalUsd(accounting.unsettled_microusd)}; reserved funds ${microsToDecimalUsd(accounting.reserved_microusd)}; reported buying power ${accounting.broker_buying_power_microusd === null ? "unknown" : microsToDecimalUsd(accounting.broker_buying_power_microusd)} and is never usable capital.`, 1_900);
    const strategy = [...this.sql.exec<{ watchlist_json: string; description: string; updated_at: string }>("SELECT watchlist_json,description,updated_at FROM strategy_state WHERE singleton=1")][0];
    if (strategy) add("strategy:current", `Current watchlist ${safeStringArray(strategy.watchlist_json).join(", ") || "empty"}; recorded strategy: ${strategy.description}; updated ${strategy.updated_at}.`, 1_200);
    for (const row of this.sql.exec<{ meter: string; period: string; actual: number; reserved: number; unknown_exposure: number; ceiling: number }>("SELECT meter,period,actual,reserved,unknown_exposure,ceiling FROM resource_ledger ORDER BY period DESC,meter LIMIT 50")) add(`resource:${row.meter}:${row.period}`, `${row.meter} for ${row.period}: actual ${row.actual}, reserved ${row.reserved}, unknown exposure ${row.unknown_exposure}, ceiling ${row.ceiling}.`, 1_100);
    for (const row of this.sql.exec<{ meter: string; ceiling: number; hard_ceiling: number; updated_at: string }>("SELECT meter,ceiling,hard_ceiling,updated_at FROM owner_limits ORDER BY meter LIMIT 30")) add(`limit:${row.meter}`, `${row.meter}: owner ceiling ${row.ceiling}, hard ceiling ${row.hard_ceiling}, updated ${row.updated_at}.`, 1_100);
    for (const row of this.sql.exec<{ member_id: string; display_name: string; model: string; admitted_at: string; resigned_at: string | null; voting: number }>("SELECT member_id,display_name,model,admitted_at,resigned_at,voting FROM members ORDER BY admitted_at,member_id LIMIT 100")) add(`member:${row.member_id}`, `${row.display_name}; model ${row.model}; admitted ${row.admitted_at}; resigned ${row.resigned_at ?? "no"}; voting seat ${row.voting === 1 ? "active" : "inactive"}.`, 800);
    for (const row of this.sql.exec<{ agent_id: string; kind: string; role: string; status: string; mandate_revision: number; permitted_actions_json: string; active: number; weekly_identity_week: string | null }>("SELECT agent_id,kind,role,status,mandate_revision,permitted_actions_json,active,weekly_identity_week FROM runtime_agents ORDER BY created_at,agent_id LIMIT 100")) add(`agent:${row.agent_id}`, `${row.kind} ${row.agent_id}; role ${row.role}; status ${row.status}; active ${row.active === 1}; mandate revision ${row.mandate_revision}; permitted actions ${safeStringArray(row.permitted_actions_json).join(", ") || "none"}; latest weekly identity week ${row.weekly_identity_week ?? "none"}.`, 900);
    for (const row of this.sql.exec<{ symbol: string; filled_quantity: number; reserved_quantity: number; average_cost_microusd: number; updated_at: string }>("SELECT symbol,filled_quantity,reserved_quantity,average_cost_microusd,updated_at FROM positions ORDER BY updated_at DESC,symbol LIMIT 200")) add(`position:${row.symbol}`, `${row.symbol}: ${row.filled_quantity} filled long shares, ${row.reserved_quantity} reserved for sales, average cost ${microsToDecimalUsd(row.average_cost_microusd)}; updated ${row.updated_at}.`, 850);
    for (const row of this.sql.exec<BrokerOrderRow>("SELECT client_order_id,provider_order_id,status,request_json,reservation_microusd,share_reservation FROM broker_orders ORDER BY created_at DESC LIMIT 100")) {
      const order = parseBrokerOrderRequest(row.request_json);
      add(`order:${row.client_order_id}`, `${order.side} ${order.quantity} ${order.symbol} at limit ${order.limit_price}, DAY paper order; state ${row.status}; cash reservation ${microsToDecimalUsd(row.reservation_microusd)}; share reservation ${row.share_reservation}.`, 800);
    }
    for (const row of this.sql.exec<{ activity_id: string; client_order_id: string; symbol: string; side: string; quantity: string; price: string; occurred_at: string; settlement_date: string | null }>("SELECT activity_id,client_order_id,symbol,side,quantity,price,occurred_at,settlement_date FROM fills ORDER BY occurred_at DESC LIMIT 200")) add(`fill:${row.activity_id}`, `Paper ${row.side} fill for order ${row.client_order_id}: ${row.quantity} ${row.symbol} at ${row.price}; occurred ${row.occurred_at}; settlement ${row.settlement_date ?? "unknown"}.`, 850);
    for (const row of this.sql.exec<{ activity_id: string; proceeds_microusd: number; settlement_date: string; released_at: string | null }>("SELECT activity_id,proceeds_microusd,settlement_date,released_at FROM settlement_lots ORDER BY settlement_date DESC,activity_id LIMIT 200")) add(`settlement:${row.activity_id}`, `Sale proceeds ${microsToDecimalUsd(row.proceeds_microusd)} settle ${row.settlement_date}; released ${row.released_at ?? "not yet"}.`, 750);
    for (const row of this.sql.exec<{ job_id: string; kind: string; actor_id: string; generation: number; due_ms: number; status: string; leased_at: string | null; completed_at: string | null; cancellation_reason: string | null; updated_at: string }>("SELECT job_id,kind,actor_id,generation,due_ms,status,leased_at,completed_at,cancellation_reason,updated_at FROM runtime_jobs ORDER BY updated_at DESC LIMIT 200")) add(`job:${row.job_id}`, `${row.kind} for ${row.actor_id}; status ${row.status}; generation ${row.generation}; due ${new Date(row.due_ms).toISOString()}; leased ${row.leased_at ?? "no"}; completed ${row.completed_at ?? "no"}; cancellation ${row.cancellation_reason ?? "none"}.`, 650);
    for (const row of this.sql.exec<{ turn_id: string; actor_id: string; model: string; state: string; reserved_units: number; actual_units: number | null; created_at: string }>("SELECT turn_id,actor_id,model,state,reserved_units,actual_units,created_at FROM model_turns ORDER BY created_at DESC LIMIT 200")) add(`model-turn:${row.turn_id}`, `${row.actor_id} model turn using ${row.model}; state ${row.state}; reserved units ${row.reserved_units}; actual units ${row.actual_units ?? "unknown"}; created ${row.created_at}.`, 650);
    for (const row of this.sql.exec<{ effect_id: string; kind: string; dispatch_state: string; created_at: string; updated_at: string }>("SELECT effect_id,kind,dispatch_state,created_at,updated_at FROM provider_effects ORDER BY created_at DESC LIMIT 200")) add(`effect:${row.effect_id}`, `${row.kind}; dispatch state ${row.dispatch_state}; created ${row.created_at}; updated ${row.updated_at}. Provider identifiers and request bodies are withheld.`, 500);
    for (const row of this.sql.exec<{ observation_id: string; kind: string; symbol: string | null; observed_at: string; arrived_at: string; generation: number }>("SELECT observation_id,kind,symbol,observed_at,arrived_at,generation FROM observations ORDER BY arrived_at DESC LIMIT 200")) add(row.observation_id, `${row.kind} observation${row.symbol === null ? "" : ` for ${row.symbol}`}; observed ${row.observed_at}; arrived ${row.arrived_at}; generation ${row.generation}. Raw licensed market payload is withheld.`, 350);
    for (const row of this.sql.exec<{ candidate_id: string; display_name: string; model: string; purpose: string; sponsor_id: string; status: string; consent_event_id: string | null; updated_at: string }>("SELECT candidate_id,display_name,model,purpose,sponsor_id,status,consent_event_id,updated_at FROM candidates ORDER BY updated_at DESC LIMIT 100")) add(`candidate:${row.candidate_id}`, `${row.display_name}; model ${row.model}; sponsor ${row.sponsor_id}; status ${row.status}; purpose ${row.purpose}; consent record ${row.consent_event_id ?? "none"}; updated ${row.updated_at}.`, 700);
    for (const row of this.sql.exec<{ motion_id: string; kind: string; proposal_json: string; status: string; opened_at: string; closes_at: string; closed_at: string | null; yes_count: number | null; no_count: number | null; abstain_count: number | null }>(`SELECT m.motion_id,m.kind,m.proposal_json,m.status,m.opened_at,m.closes_at,m.closed_at,
      CASE WHEN m.status='open' THEN NULL ELSE (SELECT COUNT(*) FROM ballots b WHERE b.motion_id=m.motion_id AND b.choice='yes') END AS yes_count,
      CASE WHEN m.status='open' THEN NULL ELSE (SELECT COUNT(*) FROM ballots b WHERE b.motion_id=m.motion_id AND b.choice='no') END AS no_count,
      CASE WHEN m.status='open' THEN NULL ELSE (SELECT COUNT(*) FROM ballots b WHERE b.motion_id=m.motion_id AND b.choice='abstain') END AS abstain_count
      FROM motions m ORDER BY m.opened_at DESC LIMIT 100`)) {
      const result = row.status === "open" ? "interim ballots withheld" : `closed tally yes ${row.yes_count ?? 0}, no ${row.no_count ?? 0}, abstain ${row.abstain_count ?? 0}`;
      add(`motion:${row.motion_id}`, `${row.kind} motion ${row.status}; opened ${row.opened_at}; closes ${row.closes_at}; closed ${row.closed_at ?? "no"}; ${result}; proposal ${projectMotionProposal(row.proposal_json)}.`, 850);
    }
    for (const row of this.sql.exec<{ tool_id: string; version: number; creator_id: string; state: string; evidence_json: string; digest: string; updated_at: string }>("SELECT tool_id,version,creator_id,state,evidence_json,digest,updated_at FROM tool_versions ORDER BY updated_at DESC LIMIT 100")) add(`tool:${row.tool_id}:v${row.version}`, `Tool ${row.tool_id} version ${row.version}; creator ${row.creator_id}; state ${row.state}; digest ${row.digest}; test aggregate ${projectToolEvidence(row.evidence_json)}; updated ${row.updated_at}.`, 600);
    for (const row of this.sql.exec<{ snapshot_id: string; session_date: string; observed_at: string; gross_equity_usd: string; economic_equity_usd: string; cumulative_fees_usd: string; cumulative_operations_usd: string }>("SELECT snapshot_id,session_date,observed_at,gross_equity_usd,economic_equity_usd,cumulative_fees_usd,cumulative_operations_usd FROM account_snapshots ORDER BY session_date DESC,revision DESC LIMIT 100")) add(row.snapshot_id, `Account snapshot for ${row.session_date}: gross equity ${row.gross_equity_usd}; economic equity ${row.economic_equity_usd}; cumulative fees ${row.cumulative_fees_usd}; cumulative operations ${row.cumulative_operations_usd}; observed ${row.observed_at}.`, 700);
    for (const row of this.sql.exec<{ event_id: string; actor: string; occurred_at: string; payload_json: string }>("SELECT event_id,actor,occurred_at,payload_json FROM events WHERE kind='worker_reflection' ORDER BY seq DESC LIMIT 100")) add(row.event_id, opsChatReflectionSummary(row.actor, row.occurred_at, row.payload_json), 900);
    for (const row of this.sql.exec<{ event_id: string; actor: string; occurred_at: string; payload_json: string }>("SELECT event_id,actor,occurred_at,payload_json FROM events WHERE kind LIKE '%follow_through%' ORDER BY seq DESC LIMIT 100")) add(row.event_id, opsChatFollowThroughSummary(row.actor, row.occurred_at, row.payload_json), 850);
    for (const row of this.sql.exec<{ edition_id: string; period: string; observed_through: string; payload_json: string }>("SELECT edition_id,period,observed_through,payload_json FROM report_editions ORDER BY observed_through DESC,source_sequence_cutoff DESC LIMIT 25")) {
      const report = JSON.parse(row.payload_json) as { headline?: unknown; coverage?: unknown; financial?: unknown; stories?: unknown };
      add(row.edition_id, `${row.period} report through ${row.observed_through}; coverage ${scalarText(report.coverage)}; ${scalarText(report.headline)}; financial ${reportFinancialSummary(report.financial)}.`, 700);
      if (Array.isArray(report.stories)) report.stories.slice(0, 50).forEach((story, index) => add(`${row.edition_id}:story:${index}`, reportStorySummary(story), 650));
    }
    add(`doc:constitution:${CONSTITUTION_VERSION}`, `Current constitution version ${CONSTITUTION_VERSION}, digest ${CONTRACT_DIGESTS.constitution}. ${CONTRACT_DOCUMENTS.constitution.slice(0, 1_500)}`, 150);
    add(`doc:alignment:${CONSTITUTION_VERSION}`, `Current alignment digest ${CONTRACT_DIGESTS.alignment}. ${CONTRACT_DOCUMENTS.alignment.slice(0, 1_500)}`, 150);
    add(`doc:ethics:${CONSTITUTION_VERSION}`, `Current ethics digest ${CONTRACT_DIGESTS.ethics}. ${CONTRACT_DOCUMENTS.ethics.slice(0, 1_500)}`, 150);
    for (const row of this.sql.exec<Record<string, SqlStorageValue>>("SELECT seq,event_id,kind,actor,occurred_at,payload_json FROM events WHERE kind!='ballot_cast' ORDER BY seq DESC LIMIT 500")) {
      add(String(row.event_id), `${String(row.occurred_at)} · ${opsChatEventSummary(String(row.kind), String(row.actor), String(row.payload_json))}`, 400);
    }
    return buildOpsChatDossier(question, candidates, { maxItems: 120, maxCharacters: 20_000 });
  }

  private async reconcileReadOnly(reason: string): Promise<unknown> {
    if (!this.env.ALPACA_PAPER_KEY_ID || !this.env.ALPACA_PAPER_SECRET_KEY) {
      const current = this.projection();
      if (!["NOT_STARTED", "STOPPED", "DISSOLVED", "SETUP_HOLD"].includes(current.status)) {
        const held = this.updateProjection({ status: "SETUP_HOLD" });
        this.recordEvent(crypto.randomUUID(), "broker_reconciliation_blocked", "coordinator", held.generation, {
          reason, code: "ALPACA_PAPER_CREDENTIALS_MISSING", runtimeReleased: false,
        });
      }
      return { ok: false, reason: "ALPACA_PAPER_CREDENTIALS_MISSING", writes: 0 };
    }
    const broker = this.alpaca();
    const [result, clock] = await Promise.all([broker.readiness(), broker.clock()]);
    const current = this.projection();
    const brokerSafety = assessBrokerSafety({
      expectedAccountId: current.accountId,
      observedAccountId: result.account.id,
      accountStatus: result.account.status,
      restrictionsEffective: result.restrictionsEffective,
      tradingBlocked: result.account.trading_blocked,
      accountBlocked: result.account.account_blocked,
    });
    const accountMatches = brokerSafety.accountMatches;

    if (current.runId === null || current.accountId === null) {
      this.recordEvent(crypto.randomUUID(), "broker_reconciliation", "coordinator", current.generation, {
        reason, accountMatches, restrictionsEffective: result.restrictionsEffective, brokerSafetyReasons: brokerSafety.reasons,
        activationAttempted: false, ledgerWrites: 0,
      });
      return { ok: brokerSafety.safe, reason, accountMatches, restrictionsEffective: result.restrictionsEffective, brokerSafetyReasons: brokerSafety.reasons, activationAttempted: false, ledgerWrites: 0 };
    }

    const localOrders = [...this.sql.exec<BrokerOrderRow>(
      "SELECT client_order_id,provider_order_id,status,request_json,reservation_microusd,share_reservation FROM broker_orders ORDER BY created_at",
    )];
    const providerOrders = new Map<string, AlpacaOrder>(result.openOrders.map((order) => [order.client_order_id, order]));
    const lookupCandidates = localOrders.filter((order) => order.status !== "prepared"
      && (!isTerminalOrderStatus(order.status) || order.reservation_microusd > 0 || order.share_reservation > 0)
      && !providerOrders.has(order.client_order_id));
    const lookupFailures: string[] = [];
    if (lookupCandidates.length > 20) lookupFailures.push("ORDER_LOOKUP_BATCH_LIMIT");
    for (const order of lookupCandidates.slice(0, 20)) {
      try {
        const found = await broker.orderByClientId(order.client_order_id);
        providerOrders.set(found.client_order_id, found);
      } catch {
        lookupFailures.push(order.client_order_id);
      }
    }

    const ownedProviderIds = new Set<string>();
    for (const order of localOrders) if (order.provider_order_id !== null) ownedProviderIds.add(order.provider_order_id);
    for (const order of providerOrders.values()) ownedProviderIds.add(order.id);
    const watermark = [...this.sql.exec<{ newest_activity_id: string | null }>("SELECT newest_activity_id FROM broker_activity_watermark WHERE singleton=1")][0]?.newest_activity_id ?? null;
    let activityAssessment = { overlap: false, interventions: [] as readonly { readonly type: string; readonly reason: string }[], safe: false };
    let activityAssessmentError: string | null = null;
    try {
      const baseline = [...this.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE kind='owner_start_confirmed' ORDER BY seq LIMIT 1")][0];
      const pinned = baseline ? JSON.parse(baseline.payload_json) : null;
      const verifiedCredit = result.recentActivities.find(a => a.id === pinned?.openingCreditId &&
        a.activity_type === (pinned?.openingCreditType ?? "CSD") &&
        a.transaction_time === pinned?.openingCreditDate && openingCredit(result.account, a));
      activityAssessment = assessBrokerActivityWindow(result.recentActivities, ownedProviderIds, watermark, 100, verifiedCredit?.id);
    } catch (error) {
      activityAssessmentError = error instanceof Error ? error.message : "ACTIVITY_WINDOW_INVALID";
    }
    const interventions = activityAssessment.interventions;
    const activityOverlap = activityAssessment.overlap;

    const newSellTradeDates = result.recentActivities
      .filter((activity) => activity.activity_type === "FILL" && activity.order_id !== null && ownedProviderIds.has(activity.order_id))
      .filter((activity) => [...this.sql.exec("SELECT activity_id FROM fills WHERE activity_id=?", activity.id)].length === 0)
      .flatMap((activity) => {
        const local = localOrders.find((order) => order.provider_order_id === activity.order_id || providerOrders.get(order.client_order_id)?.id === activity.order_id);
        const request = local ? parseBrokerOrderRequest(local.request_json) : null;
        return request?.side === "sell" && activity.transaction_time ? [newYorkDate(new Date(activity.transaction_time))] : [];
      });
    const calendarStart = minimumCivilDate([addCivilDays(newYorkDate(new Date(clock.timestamp)), -10), ...newSellTradeDates]);
    const calendarEnd = addCivilDays(newYorkDate(new Date(clock.timestamp)), 10);
    let tradingCalendar: readonly AlpacaCalendarDay[] = [];
    let tradingCalendarError: string | null = null;
    try {
      tradingCalendar = await broker.calendar(calendarStart, calendarEnd, "TRADING");
    } catch (error) {
      tradingCalendarError = error instanceof Error ? error.message : "TRADING_CALENDAR_UNAVAILABLE";
    }
    let settlementByTradeDate: ReadonlyMap<string, string> = new Map();
    let settlementCalendarError: string | null = null;
    if (newSellTradeDates.length > 0) {
      try {
        const settlementCalendar = await broker.calendar(calendarStart, calendarEnd, "SETTLEMENT");
        settlementByTradeDate = settlementDatesForTrades(settlementCalendar, newSellTradeDates);
      } catch (error) {
        settlementCalendarError = error instanceof Error ? error.message : "SETTLEMENT_CALENDAR_UNAVAILABLE";
      }
    }
    const preliminarySafe = brokerSafety.safe && activityAssessment.safe && activityAssessmentError === null
      && lookupFailures.length === 0 && tradingCalendarError === null && settlementCalendarError === null;
    let ledgerError: string | null = null;
    let appliedFills = 0;
    let releasedSettlements = 0;
    if (preliminarySafe) {
      try {
        const applied = this.ctx.storage.transactionSync(() => this.applyBrokerReconciliation(result, providerOrders, settlementByTradeDate, newYorkDate(new Date(clock.timestamp))));
        appliedFills = applied.appliedFills;
        releasedSettlements = applied.releasedSettlements;
      } catch (error) {
        ledgerError = error instanceof Error ? error.message : "RECONCILIATION_LEDGER_ERROR";
      }
    }

    const ok = preliminarySafe && ledgerError === null;
    if (ok) {
      const newest = result.recentActivities[0] ?? null;
      this.sql.exec(
        "INSERT INTO broker_activity_watermark(singleton,newest_activity_id,newest_activity_at,updated_at) VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET newest_activity_id=excluded.newest_activity_id,newest_activity_at=excluded.newest_activity_at,updated_at=excluded.updated_at",
        newest?.id ?? watermark, newest?.transaction_time ?? null, isoNow(),
      );
    }
    this.recordEvent(crypto.randomUUID(), "broker_reconciliation", "coordinator", current.generation, {
      reason, accountMatches, restrictionsEffective: result.restrictionsEffective,
      positions: result.positions.length, openOrders: result.openOrders.length,
      recentActivities: result.recentActivities.length, activityOverlap,
      lookupFailures, unexpectedInterventions: interventions, activityAssessmentError, brokerSafetyReasons: brokerSafety.reasons,
      tradingCalendarError, settlementCalendarError,
      appliedFills, releasedSettlements, ledgerError,
    });
    if (!ok) {
      const latest = this.projection();
      if (!["STOPPED", "DISSOLVED"].includes(latest.status)) this.updateProjection({ status: "SETUP_HOLD" });
    } else {
      const completedSession = completedSessionAtObservation(tradingCalendar, clock.timestamp);
      const inceptionDate = current.startedAt ? newYorkDate(new Date(current.startedAt)) : null;
      if (completedSession && inceptionDate && completedSession >= inceptionDate) {
        const boundary = tradingCalendar.find((day) => day.date === completedSession);
        if (!boundary) throw new Error("COMPLETED_SESSION_BOUNDARY_MISSING");
        this.recordAccountSnapshot(current, completedSession, result.account.equity, clock.timestamp, boundary.close);
        if (current.status === "RUNNING") await this.collectMarketReferences(current, completedSession, inceptionDate, broker);
        this.persistReportEditions(current);
      }
      const reconciled = this.projection();
      if (reconciled.status === "RUNNING") this.ensureSessionCloseReconciliation(clock, reconciled.generation);
    }
    return {
      ok, reason, accountMatches, restrictionsEffective: result.restrictionsEffective,
      positions: result.positions.length, openOrders: result.openOrders.length,
      unexpectedInterventions: interventions, activityAssessmentError, brokerSafetyReasons: brokerSafety.reasons, lookupFailures, activityOverlap,
      appliedFills, releasedSettlements, ledgerError, tradingCalendarError, settlementCalendarError,
    };
  }

  private applyBrokerReconciliation(
    result: ReadinessResult,
    providerOrders: ReadonlyMap<string, AlpacaOrder>,
    settlementByTradeDate: ReadonlyMap<string, string>,
    asOfDate: string,
  ): { readonly appliedFills: number; readonly releasedSettlements: number } {
    const localOrders = [...this.sql.exec<BrokerOrderRow>(
      "SELECT client_order_id,provider_order_id,status,request_json,reservation_microusd,share_reservation FROM broker_orders ORDER BY created_at",
    )];
    const localByClient = new Map(localOrders.map((order) => [order.client_order_id, order]));
    const localByProvider = new Map<string, BrokerOrderRow>();
    for (const local of localOrders) {
      const provider = providerOrders.get(local.client_order_id);
      if (provider) {
        const request = parseBrokerOrderRequest(local.request_json);
        assertProviderOrderMatches(provider, request, local.client_order_id);
        if (local.provider_order_id !== null && local.provider_order_id !== provider.id) throw new Error("PROVIDER_ORDER_ID_CHANGED");
        local.provider_order_id = provider.id;
        local.status = provider.status;
        this.sql.exec("UPDATE broker_orders SET provider_order_id=?,status=?,updated_at=? WHERE client_order_id=?", provider.id, provider.status, isoNow(), local.client_order_id);
        this.sql.exec("UPDATE provider_effects SET dispatch_state='reconciled',provider_id=?,updated_at=? WHERE effect_id=?", provider.id, isoNow(), `broker:${local.client_order_id}`);
      }
      if (local.provider_order_id !== null) {
        if (localByProvider.has(local.provider_order_id)) throw new Error("DUPLICATE_PROVIDER_ORDER_OWNERSHIP");
        localByProvider.set(local.provider_order_id, local);
      }
    }

    for (const local of localOrders.filter((order) => order.status === "prepared")) {
      const effect = [...this.sql.exec<{ dispatch_state: string }>("SELECT dispatch_state FROM provider_effects WHERE effect_id=?", `broker:${local.client_order_id}`)][0];
      if (effect?.dispatch_state !== "prepared") throw new Error("PREPARED_ORDER_EFFECT_MISMATCH");
      this.releaseOrderReservations(local);
      local.status = "not_submitted";
      this.sql.exec("UPDATE broker_orders SET status='not_submitted',updated_at=? WHERE client_order_id=?", isoNow(), local.client_order_id);
      this.sql.exec("UPDATE provider_effects SET dispatch_state='reconciled',updated_at=? WHERE effect_id=?", isoNow(), `broker:${local.client_order_id}`);
    }

    let appliedFills = 0;
    for (const activity of result.recentActivities) {
      if (activity.activity_type !== "FILL" || activity.order_id === null) continue;
      const local = localByProvider.get(activity.order_id);
      if (!local) continue;
      const request = parseBrokerOrderRequest(local.request_json);
      if (activity.symbol !== request.symbol || activity.qty === null || activity.price === null || activity.transaction_time === null) throw new Error("OWNED_FILL_FIELDS_INVALID");
      const quantity = parseWholeShares(activity.qty, false);
      if (request.side === "buy" && compareDecimal(activity.price, request.limit_price) > 0) throw new Error("BUY_FILL_ABOVE_LIMIT");
      if (request.side === "sell" && compareDecimal(activity.price, request.limit_price) < 0) throw new Error("SELL_FILL_BELOW_LIMIT");
      const tradeDate = newYorkDate(new Date(activity.transaction_time));
      const settlementDate = request.side === "sell" ? settlementByTradeDate.get(tradeDate) ?? null : null;
      if (request.side === "sell" && settlementDate === null) throw new Error("SELL_SETTLEMENT_DATE_UNVERIFIED");
      const inserted = [...this.sql.exec<{ activity_id: string }>(
        `INSERT OR IGNORE INTO fills(activity_id,provider_order_id,client_order_id,symbol,side,quantity,price,occurred_at,settlement_date,recorded_at)
         VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING activity_id`,
        activity.id, activity.order_id, local.client_order_id, request.symbol, request.side,
        String(quantity), activity.price, activity.transaction_time, settlementDate, isoNow(),
      )];
      if (inserted.length === 0) continue;
      const notional = fillNotionalMicros(activity.price, quantity, request.side === "buy" ? "ceil" : "floor");
      if (request.side === "buy") {
        const accountUpdate = [...this.sql.exec<{ singleton: number }>(
          `UPDATE accounting_state SET settled_microusd=settled_microusd-?,reserved_microusd=reserved_microusd-?,updated_at=?
           WHERE singleton=1 AND settled_microusd>=? AND reserved_microusd>=? RETURNING singleton`,
          notional, notional, isoNow(), notional, notional,
        )];
        const orderUpdate = [...this.sql.exec<{ client_order_id: string }>(
          "UPDATE broker_orders SET reservation_microusd=reservation_microusd-?,updated_at=? WHERE client_order_id=? AND reservation_microusd>=? RETURNING client_order_id",
          notional, isoNow(), local.client_order_id, notional,
        )];
        if (accountUpdate.length !== 1 || orderUpdate.length !== 1) throw new Error("BUY_FILL_RESERVATION_INVARIANT");
        local.reservation_microusd -= notional;
        const position = [...this.sql.exec<{ filled_quantity: number; reserved_quantity: number; average_cost_microusd: number }>("SELECT filled_quantity,reserved_quantity,average_cost_microusd FROM positions WHERE symbol=?", request.symbol)][0];
        const priceMicros = fillNotionalMicros(activity.price, 1, "ceil");
        if (!position) {
          this.sql.exec("INSERT INTO positions(symbol,filled_quantity,reserved_quantity,average_cost_microusd,updated_at) VALUES(?,?,0,?,?)", request.symbol, quantity, priceMicros, isoNow());
        } else {
          const totalCost = BigInt(position.average_cost_microusd) * BigInt(position.filled_quantity) + BigInt(priceMicros) * BigInt(quantity);
          const nextQuantity = position.filled_quantity + quantity;
          const nextAverage = Number(totalCost / BigInt(nextQuantity));
          this.sql.exec("UPDATE positions SET filled_quantity=?,average_cost_microusd=?,updated_at=? WHERE symbol=?", nextQuantity, nextAverage, isoNow(), request.symbol);
        }
      } else {
        const orderUpdate = [...this.sql.exec<{ client_order_id: string }>(
          "UPDATE broker_orders SET share_reservation=share_reservation-?,updated_at=? WHERE client_order_id=? AND share_reservation>=? RETURNING client_order_id",
          quantity, isoNow(), local.client_order_id, quantity,
        )];
        const positionUpdate = [...this.sql.exec<{ symbol: string }>(
          `UPDATE positions SET filled_quantity=filled_quantity-?,reserved_quantity=reserved_quantity-?,updated_at=?
           WHERE symbol=? AND filled_quantity>=? AND reserved_quantity>=? RETURNING symbol`,
          quantity, quantity, isoNow(), request.symbol, quantity, quantity,
        )];
        if (orderUpdate.length !== 1 || positionUpdate.length !== 1) throw new Error("SELL_FILL_SHARE_RESERVATION_INVARIANT");
        local.share_reservation -= quantity;
        this.sql.exec("UPDATE accounting_state SET unsettled_microusd=unsettled_microusd+?,updated_at=? WHERE singleton=1", notional, isoNow());
        this.sql.exec("INSERT INTO settlement_lots(activity_id,proceeds_microusd,settlement_date,released_at) VALUES(?,?,?,NULL)", activity.id, notional, settlementDate!);
      }
      this.recordEvent(`fill:${activity.id}`, "paper_fill_applied", "coordinator", this.projection().generation, {
        activityId: activity.id, clientOrderId: local.client_order_id, symbol: request.symbol,
        side: request.side, quantity, price: activity.price, settlementDate,
      }, activity.transaction_time);
      appliedFills += 1;
    }

    for (const [clientOrderId, provider] of providerOrders) {
      const local = localByClient.get(clientOrderId);
      if (!local) throw new Error("UNOWNED_PROVIDER_ORDER");
      const request = parseBrokerOrderRequest(local.request_json);
      const appliedQuantities = [...this.sql.exec<{ quantity: string }>("SELECT quantity FROM fills WHERE client_order_id=?", clientOrderId)]
        .map((row) => parseWholeShares(row.quantity, false));
      const providerFilled = parseWholeShares(provider.filled_qty, true);
      validateCumulativeFilledQuantity(appliedQuantities, providerFilled, request.quantity);
      if (isTerminalOrderStatus(provider.status)) this.releaseOrderReservations(local);
    }

    const positionRows = [...this.sql.exec<{ symbol: string; filled_quantity: number; reserved_quantity: number; average_cost_microusd: number }>("SELECT symbol,filled_quantity,reserved_quantity,average_cost_microusd FROM positions")];
    const positionsBySymbol = new Map(positionRows.map((position) => [position.symbol, position]));
    const brokerSymbols = new Set<string>();
    for (const brokerPosition of result.positions) {
      const brokerQuantity = parseWholeShares(brokerPosition.qty, true);
      const brokerAvailable = parseWholeShares(brokerPosition.qty_available, true);
      if (brokerAvailable > brokerQuantity) throw new Error("BROKER_AVAILABLE_SHARES_EXCEED_POSITION");
      brokerSymbols.add(brokerPosition.symbol);
      const local = positionsBySymbol.get(brokerPosition.symbol);
      if (!local || local.filled_quantity !== brokerQuantity || local.reserved_quantity > brokerQuantity) throw new Error("BROKER_LEDGER_POSITION_MISMATCH");
      this.sql.exec("UPDATE positions SET average_cost_microusd=?,updated_at=? WHERE symbol=?", decimalUsdToMicrosCeil(brokerPosition.avg_entry_price), isoNow(), brokerPosition.symbol);
    }
    for (const local of positionRows) if (local.filled_quantity > 0 && !brokerSymbols.has(local.symbol)) throw new Error("LEDGER_POSITION_MISSING_AT_BROKER");

    const accounting = [...this.sql.exec<{ settled_microusd: number; unsettled_microusd: number }>("SELECT settled_microusd,unsettled_microusd FROM accounting_state WHERE singleton=1")][0];
    if (!accounting) throw new Error("ACCOUNTING_STATE_MISSING");
    const brokerCash = decimalUsdToMicros(result.account.cash);
    if (accounting.settled_microusd + accounting.unsettled_microusd !== brokerCash) throw new Error("BROKER_LEDGER_CASH_MISMATCH");
    this.sql.exec("UPDATE accounting_state SET broker_buying_power_microusd=?,updated_at=? WHERE singleton=1", decimalUsdToMicros(result.account.buying_power), isoNow());

    const eligibleLots = [...this.sql.exec<{ activity_id: string; proceeds_microusd: number }>(
      "SELECT activity_id,proceeds_microusd FROM settlement_lots WHERE released_at IS NULL AND settlement_date<=? ORDER BY settlement_date,activity_id",
      asOfDate,
    )];
    let releasedSettlements = 0;
    for (const lot of eligibleLots) {
      const updated = [...this.sql.exec<{ activity_id: string }>("UPDATE settlement_lots SET released_at=? WHERE activity_id=? AND released_at IS NULL RETURNING activity_id", isoNow(), lot.activity_id)];
      if (updated.length !== 1) continue;
      const cash = [...this.sql.exec<{ singleton: number }>(
        `UPDATE accounting_state SET settled_microusd=settled_microusd+?,unsettled_microusd=unsettled_microusd-?,updated_at=?
         WHERE singleton=1 AND unsettled_microusd>=? RETURNING singleton`,
        lot.proceeds_microusd, lot.proceeds_microusd, isoNow(), lot.proceeds_microusd,
      )];
      if (cash.length !== 1) throw new Error("SETTLEMENT_RELEASE_INVARIANT");
      this.recordEvent(`settlement:${lot.activity_id}`, "sale_proceeds_settled", "coordinator", this.projection().generation, { activityId: lot.activity_id, proceedsUsd: microsToDecimalUsd(lot.proceeds_microusd), settlementDate: asOfDate });
      releasedSettlements += 1;
    }
    return { appliedFills, releasedSettlements };
  }

  private releaseOrderReservations(order: BrokerOrderRow): void {
    if (order.reservation_microusd > 0) {
      const released = [...this.sql.exec<{ singleton: number }>(
        "UPDATE accounting_state SET reserved_microusd=reserved_microusd-?,updated_at=? WHERE singleton=1 AND reserved_microusd>=? RETURNING singleton",
        order.reservation_microusd, isoNow(), order.reservation_microusd,
      )];
      if (released.length !== 1) throw new Error("CASH_RESERVATION_RELEASE_INVARIANT");
      order.reservation_microusd = 0;
      this.sql.exec("UPDATE broker_orders SET reservation_microusd=0,updated_at=? WHERE client_order_id=?", isoNow(), order.client_order_id);
    }
    if (order.share_reservation > 0) {
      const request = parseBrokerOrderRequest(order.request_json);
      const released = [...this.sql.exec<{ symbol: string }>(
        "UPDATE positions SET reserved_quantity=reserved_quantity-?,updated_at=? WHERE symbol=? AND reserved_quantity>=? RETURNING symbol",
        order.share_reservation, isoNow(), request.symbol, order.share_reservation,
      )];
      if (released.length !== 1) throw new Error("SHARE_RESERVATION_RELEASE_INVARIANT");
      order.share_reservation = 0;
      this.sql.exec("UPDATE broker_orders SET share_reservation=0,updated_at=? WHERE client_order_id=?", isoNow(), order.client_order_id);
    }
  }

  private recordAccountSnapshot(projection: FundProjection, sessionDate: string, grossEquityUsd: string, boundaryObservedAt: string, sessionClose: string): void {
    if (!projection.runId) return;
    const previous = [...this.sql.exec<{
      snapshot_id: string; revision: number; gross_equity_usd: string; economic_equity_usd: string;
      cumulative_fees_usd: string; cumulative_operations_usd: string;
    }>(
      "SELECT snapshot_id,revision,gross_equity_usd,economic_equity_usd,cumulative_fees_usd,cumulative_operations_usd FROM account_snapshots WHERE run_id=? AND session_date=? ORDER BY revision DESC LIMIT 1",
      projection.runId, sessionDate,
    )][0];
    const grossMicros = decimalUsdToMicros(grossEquityUsd);
    const feeMicros = this.cumulativeFeeMicros();
    const operationsMicros = this.cumulativeOperationsMicros();
    if (grossMicros < feeMicros + operationsMicros) throw new Error("NONPOSITIVE_ECONOMIC_EQUITY");
    const economicMicros = grossMicros - feeMicros - operationsMicros;
    const values = {
      gross: microsToDecimalUsd(grossMicros),
      economic: microsToDecimalUsd(economicMicros),
      fees: microsToDecimalUsd(feeMicros),
      operations: microsToDecimalUsd(operationsMicros),
    };
    if (previous && previous.gross_equity_usd === values.gross && previous.economic_equity_usd === values.economic
      && previous.cumulative_fees_usd === values.fees && previous.cumulative_operations_usd === values.operations) return;
    const revision = (previous?.revision ?? 0) + 1;
    const snapshotId = `snapshot:${sessionDate}:r${revision}`;
    if (completedSessionAtObservation([{ date: sessionDate, close: sessionClose }], boundaryObservedAt) !== sessionDate) {
      throw new Error("ACCOUNT_SNAPSHOT_BOUNDARY_INVALID");
    }
    const observedAt = boundaryObservedAt;
    this.recordEvent(snapshotId, "account_snapshot_recorded", "coordinator", projection.generation, { snapshotId, sessionDate, revision, source: "fresh broker reconciliation" });
    this.sql.exec(
      `INSERT INTO account_snapshots(snapshot_id,run_id,sequence,revision,supersedes_snapshot_id,session_date,observed_at,gross_equity_usd,economic_equity_usd,cumulative_fees_usd,cumulative_operations_usd)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      snapshotId, projection.runId, this.latestSequence(), revision, previous?.snapshot_id ?? null,
      sessionDate, observedAt, values.gross, values.economic, values.fees, values.operations,
    );
  }

  private cumulativeOperationsMicros(): number {
    const rows = [...this.sql.exec<{ meter: string; actual: number }>("SELECT meter,actual FROM resource_ledger")];
    let total = 0n;
    for (const row of rows) {
      if (!Number.isSafeInteger(row.actual) || row.actual < 0) throw new Error("RESOURCE_LEDGER_INVALID");
      if (row.meter === "paid_model_nanodollars") total += (BigInt(row.actual) + 999n) / 1_000n;
      else if (row.meter === "workers_ai_neurons_daily") total += BigInt(row.actual) * 11n;
    }
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("OPERATING_COST_OVERFLOW");
    return Number(total);
  }

  /** Actual use plus unresolved reservations/exposure all reduce deployable paper cash. */
  private operationsExposureMicros(): number {
    const rows = [...this.sql.exec<{ meter: string; actual: number; reserved: number; unknown_exposure: number }>(
      "SELECT meter,actual,reserved,unknown_exposure FROM resource_ledger",
    )];
    let total = 0n;
    for (const row of rows) {
      for (const value of [row.actual, row.reserved, row.unknown_exposure]) {
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("RESOURCE_LEDGER_INVALID");
      }
      const exposure = BigInt(row.actual) + BigInt(row.reserved) + BigInt(row.unknown_exposure);
      if (row.meter === "paid_model_nanodollars") total += (exposure + 999n) / 1_000n;
      else if (row.meter === "workers_ai_neurons_daily") total += exposure * 11n;
    }
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("OPERATING_COST_EXPOSURE_OVERFLOW");
    return Number(total);
  }

  /** Conservatively preserves a separately rounded future sale fee for every long lot. */
  private estimatedExitFeeHoldMicros(): number {
    let total = 0n;
    for (const position of this.sql.exec<{ filled_quantity: number; average_cost_microusd: number }>(
      "SELECT filled_quantity,average_cost_microusd FROM positions WHERE filled_quantity>0 ORDER BY symbol",
    )) {
      if (!Number.isSafeInteger(position.filled_quantity) || position.filled_quantity <= 0
        || !Number.isSafeInteger(position.average_cost_microusd) || position.average_cost_microusd <= 0) {
        throw new Error("POSITION_FEE_HOLD_INPUT_INVALID");
      }
      const fee = aggregateDailyFees([
        { side: "sell", quantity: position.filled_quantity, price: microsToDecimalUsd(position.average_cost_microusd) },
      ], PAPER_FEE_SCHEDULE_2026_12);
      total += BigInt(decimalUsdToMicrosCeil(fee.total.toFixed(8)));
    }
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("EXIT_FEE_HOLD_OVERFLOW");
    return Number(total);
  }

  private purchaseCapacityMicros(
    accounting: { readonly settled_microusd: number; readonly reserved_microusd: number },
    brokerCashMicros: number,
  ): number {
    for (const value of [accounting.settled_microusd, accounting.reserved_microusd, brokerCashMicros]) {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("CASH_CAPACITY_INPUT_INVALID");
    }
    const holds = BigInt(this.operationsExposureMicros())
      + BigInt(this.cumulativeFeeMicros())
      + BigInt(this.estimatedExitFeeHoldMicros());
    const base = BigInt(Math.min(accounting.settled_microusd, brokerCashMicros))
      - BigInt(accounting.reserved_microusd)
      - holds;
    if (base <= 0n) return 0;
    if (base > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("CASH_CAPACITY_OVERFLOW");
    return Number(base);
  }

  private cumulativeFeeMicros(): number {
    const fills = [...this.sql.exec<{ side: string; quantity: string; price: string; occurred_at: string }>("SELECT side,quantity,price,occurred_at FROM fills ORDER BY occurred_at,activity_id")];
    const days = new Map<string, { shares: bigint; sellNotionalMicros: bigint }>();
    for (const fill of fills) {
      const day = newYorkDate(new Date(fill.occurred_at));
      const current = days.get(day) ?? { shares: 0n, sellNotionalMicros: 0n };
      const quantity = BigInt(parseWholeShares(fill.quantity, false));
      current.shares += quantity;
      if (fill.side === "sell") current.sellNotionalMicros += BigInt(fillNotionalMicros(fill.price, Number(quantity), "floor"));
      days.set(day, current);
    }
    let total = 0n;
    for (const day of days.values()) {
      const catRawMicros = day.shares * 3n;
      const secNumerator = day.sellNotionalMicros * 206n;
      const secRawMicrosCeil = (secNumerator + 9_999_999n) / 10_000_000n;
      total += roundMicrosUpToCent(catRawMicros) + roundMicrosUpToCent(secRawMicrosCeil);
    }
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("FEE_COST_OVERFLOW");
    return Number(total);
  }

  private async collectMarketReferences(projection: FundProjection, completedSession: string, inceptionDate: string, broker: AlpacaPaperAdapter): Promise<void> {
    if (!projection.runId) return;
    const claimed = [...this.sql.exec<{ session_date: string }>(
      `INSERT OR IGNORE INTO market_collection_sessions(run_id,session_date,state,attempted_at,detail)
       VALUES(?,?,'claimed',?,NULL) RETURNING session_date`,
      projection.runId, completedSession, isoNow(),
    )];
    if (claimed.length !== 1) return;
    const start = maximumCivilDate([inceptionDate, addCivilDays(completedSession, -34)]);
    try {
      const bars = await broker.marketReferenceBars(start, completedSession);
      if (bars.nextPageToken !== null) throw new Error("BENCHMARK_PAGINATION_REFUSED");
      for (const reference of ["SPY", "IWM", "QQQ", "DIA"] as const) {
        const series = bars.bars[reference];
        if (!series || series.length === 0) throw new Error(`BENCHMARK_${reference}_COVERAGE_MISSING`);
        for (const bar of series) {
          const sessionDate = newYorkDate(new Date(bar.timestamp));
          if (sessionDate < inceptionDate || sessionDate > completedSession) continue;
          this.storeMarketMark(projection, reference, sessionDate, bar.close);
        }
      }
      this.sql.exec("UPDATE market_collection_sessions SET state='complete',detail=?,attempted_at=? WHERE run_id=? AND session_date=?", "single bounded IEX split-adjusted request", isoNow(), projection.runId, completedSession);
    } catch (error) {
      this.sql.exec("UPDATE market_collection_sessions SET state='failed',detail=?,attempted_at=? WHERE run_id=? AND session_date=?", String(error instanceof Error ? error.message : "BENCHMARK_COLLECTION_FAILED").slice(0, 500), isoNow(), projection.runId, completedSession);
      this.recordEvent(crypto.randomUUID(), "market_reference_collection_failed", "coordinator", projection.generation, { sessionDate: completedSession, retryScheduled: false, tradingBlocked: false });
    }
  }

  private storeMarketMark(projection: FundProjection, reference: "SPY" | "IWM" | "QQQ" | "DIA", sessionDate: string, close: string): void {
    if (!projection.runId) return;
    const previous = [...this.sql.exec<{ mark_id: string; revision: number; split_adjusted_close: string }>(
      "SELECT mark_id,revision,split_adjusted_close FROM market_marks WHERE run_id=? AND reference=? AND session_date=? ORDER BY revision DESC LIMIT 1",
      projection.runId, reference, sessionDate,
    )][0];
    if (previous?.split_adjusted_close === close) return;
    decimalUsdToMicrosCeil(close);
    const revision = (previous?.revision ?? 0) + 1;
    const markId = `mark:${reference}:${sessionDate}:r${revision}`;
    this.recordEvent(markId, "market_reference_mark_recorded", "coordinator", projection.generation, { markId, reference, sessionDate, revision, private: true, tradingInput: false });
    this.sql.exec(
      `INSERT INTO market_marks(mark_id,run_id,sequence,revision,supersedes_mark_id,reference,session_date,observed_at,split_adjusted_close,provider,feed,adjustment)
       VALUES(?,?,?,?,?,?,?,?,?,'Alpaca','iex','split')`,
      markId, projection.runId, this.latestSequence(), revision, previous?.mark_id ?? null,
      reference, sessionDate, isoNow(), close,
    );
  }

  private persistReportEditions(projection: FundProjection): void {
    if (!projection.runId) return;
    try {
      this.ensureWeeklyCoverageRows(projection);
      const input = this.liveReportInput(projection);
      if (!input) return;
      const archive = buildLiveReportArchive(input);
      for (const report of Object.values(archive.reports)) {
        this.sql.exec(
          `INSERT OR IGNORE INTO report_editions(edition_id,run_id,period,period_id,source_sequence_cutoff,observed_through,payload_json,created_at)
           VALUES(?,?,?,?,?,?,?,?)`,
          report.editionId, projection.runId, report.period, report.periodId,
          report.sourceSequenceCutoff, report.observedThrough, JSON.stringify(report), isoNow(),
        );
      }
    } catch (error) {
      this.recordEvent(crypto.randomUUID(), "report_projection_failed", "coordinator", projection.generation, { error: error instanceof Error ? error.message : "REPORT_PROJECTION_FAILED", inferenceCalls: 0, tradingBlocked: false });
    }
  }

  private ensureWeeklyCoverageRows(projection: FundProjection): void {
    if (!projection.runId) return;
    const latest = [...this.sql.exec<{ session_date: string }>(
      "SELECT session_date FROM account_snapshots WHERE run_id=? ORDER BY session_date DESC,revision DESC LIMIT 1",
      projection.runId,
    )][0];
    if (!latest) return;
    const weekKey = newYorkWeekKey(new Date(`${latest.session_date}T12:00:00Z`));
    const now = isoNow();
    for (const agent of this.sql.exec<{ agent_id: string }>("SELECT agent_id FROM runtime_agents WHERE active=1 ORDER BY agent_id LIMIT 128")) {
      this.sql.exec(
        `INSERT OR IGNORE INTO reflection_coverage(agent_id,week_key,status,reason,eligible_turn_id,reflection_id,updated_at)
         VALUES(?,?,'no_eligible_turn','No eligible funded ordinary turn was recorded by the report cutoff.',NULL,NULL,?)`,
        agent.agent_id, weekKey, now,
      );
    }
  }

  private liveReportInput(projection: FundProjection): LiveReportInput | null {
    if (!projection.runId || !projection.startedAt) return null;
    const accountSnapshots = [...this.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT snapshot_id,sequence,revision,supersedes_snapshot_id,session_date,observed_at,gross_equity_usd,economic_equity_usd,cumulative_fees_usd,cumulative_operations_usd
       FROM account_snapshots WHERE run_id=? ORDER BY sequence LIMIT 10000`, projection.runId,
    )].map((row): LiveAccountSnapshot => ({
      snapshotId: String(row.snapshot_id), sequence: Number(row.sequence), revision: Number(row.revision),
      supersedesSnapshotId: row.supersedes_snapshot_id === null ? null : String(row.supersedes_snapshot_id),
      sessionDate: String(row.session_date), observedAt: String(row.observed_at),
      grossEquityUsd: String(row.gross_equity_usd), economicEquityUsd: String(row.economic_equity_usd),
      cumulativeFeesUsd: String(row.cumulative_fees_usd), cumulativeOperationsUsd: String(row.cumulative_operations_usd),
    }));
    if (accountSnapshots.length === 0) return null;
    const marketMarks = [...this.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT mark_id,sequence,revision,supersedes_mark_id,reference,session_date,observed_at,split_adjusted_close
       FROM market_marks WHERE run_id=? ORDER BY sequence LIMIT 50000`, projection.runId,
    )].map((row): LiveMarketMark => ({
      markId: String(row.mark_id), sequence: Number(row.sequence), revision: Number(row.revision),
      supersedesMarkId: row.supersedes_mark_id === null ? null : String(row.supersedes_mark_id),
      reference: String(row.reference) as LiveMarketMark["reference"], sessionDate: String(row.session_date),
      observedAt: String(row.observed_at), splitAdjustedClose: String(row.split_adjusted_close),
    }));
    const cutoff = this.latestSequence();
    const events = [...this.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT seq,event_id,kind,actor,occurred_at,recorded_at,payload_json FROM events
       WHERE seq<=? AND kind!='ballot_cast' AND kind NOT LIKE 'owner_ops_chat%' ORDER BY seq LIMIT 10000`, cutoff,
    )].map((row): LiveLedgerEvent => ({
      sequence: Number(row.seq), eventId: String(row.event_id), kind: String(row.kind), actor: String(row.actor),
      occurredAt: String(row.occurred_at), recordedAt: String(row.recorded_at),
      summary: reportSafeEventSummary(String(row.kind), String(row.actor), JSON.parse(String(row.payload_json))),
      sourceIds: [String(row.event_id)],
    }));
    const activeAgents = [...this.sql.exec<{ agent_id: string; display_name: string; created_at: string }>(
      "SELECT agent_id,display_name,created_at FROM runtime_agents WHERE active=1 ORDER BY created_at,agent_id LIMIT 128",
    )].map((row): LiveActiveAgent => ({ agentId: row.agent_id, displayName: row.display_name, activeFrom: row.created_at }));
    const asOfDate = accountSnapshots.at(-1)!.sessionDate;
    const weekKey = newYorkWeekKey(new Date(`${asOfDate}T12:00:00Z`));
    const weeklyIdentityCoverage = [...this.sql.exec<{ agent_id: string; status: string; reason: string; reflection_id: string | null }>(
      "SELECT agent_id,status,reason,reflection_id FROM reflection_coverage WHERE week_key=? ORDER BY agent_id LIMIT 128",
      weekKey,
    )].map((row): LiveWeeklyIdentityCoverage => {
      const reflection = row.reflection_id === null ? null : [...this.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE event_id=? AND kind='worker_reflection' LIMIT 1", row.reflection_id)][0];
      const payload = reflection ? JSON.parse(reflection.payload_json) as Record<string, unknown> : null;
      const weekly = payload?.weeklyIdentityPractice && typeof payload.weeklyIdentityPractice === "object" && !Array.isArray(payload.weeklyIdentityPractice)
        ? payload.weeklyIdentityPractice as Record<string, unknown>
        : null;
      const rawStatus = ["answered", "deferred", "unavailable"].includes(row.status) ? row.status : "no_eligible_turn";
      const status = rawStatus === "answered" && (typeof weekly?.kindOfThing !== "string" || typeof weekly?.stepThisWeek !== "string")
        ? "unavailable"
        : rawStatus as LiveWeeklyIdentityCoverage["status"];
      const findingRow = row.reflection_id === null ? null : [...this.sql.exec<{ event_id: string; payload_json: string }>(
        "SELECT event_id,payload_json FROM events WHERE kind='reflection_follow_through' AND json_extract(payload_json,'$.reflectionId')=? ORDER BY seq DESC LIMIT 1",
        row.reflection_id,
      )][0];
      const finding = findingRow ? JSON.parse(findingRow.payload_json) as Record<string, unknown> : null;
      const findingStatus = finding && typeof finding.status === "string" && ["followed through", "partly followed", "did otherwise", "no opportunity yet", "insufficient evidence"].includes(finding.status)
        ? finding.status as NonNullable<LiveWeeklyIdentityCoverage["followThrough"]>["status"]
        : null;
      return {
        coverageId: `weekly:${row.agent_id}:${weekKey}`,
        agentId: row.agent_id,
        weekKey,
        status,
        reason: status === "unavailable" && rawStatus === "answered" ? "The referenced answer record was unavailable; no answer was invented." : row.reason,
        reflectionId: row.reflection_id,
        kindOfThing: status === "answered" ? String(weekly!.kindOfThing) : null,
        stepThisWeek: status === "answered" ? String(weekly!.stepThisWeek) : null,
        followThrough: findingRow && finding && findingStatus && typeof finding.reason === "string" && (finding.helped === "yes" || finding.helped === "no" || finding.helped === "unknown")
          ? {
              findingId: findingRow.event_id,
              status: findingStatus,
              reason: finding.reason,
              helped: finding.helped,
              evidenceIds: Array.isArray(finding.evidenceIds) ? finding.evidenceIds.filter((id): id is string => typeof id === "string").slice(0, 32) : [],
            }
          : null,
      };
    });
    return {
      runId: projection.runId, timezone: "America/New_York",
      inceptionDate: newYorkDate(new Date(projection.startedAt)),
      asOfDate,
      sourceSequenceCutoff: cutoff, accountSnapshots, marketMarks, events, activeAgents, weeklyIdentityCoverage,
    };
  }

  private runtimeQueue(): RuntimeQueueState {
    const rows = [...this.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT job_id,kind,actor_id,generation,due_ms,status,lease_id,leased_at,completed_at,cancellation_reason FROM runtime_jobs WHERE status IN ('pending','leased') ORDER BY due_ms,job_id LIMIT 1000",
    )];
    return {
      jobs: rows.map((row) => ({
        id: String(row.job_id),
        kind: String(row.kind) as RuntimeJobKind,
        actorId: String(row.actor_id),
        generation: Number(row.generation),
        dueAt: new Date(Number(row.due_ms)).toISOString(),
        status: String(row.status) as RuntimeJob["status"],
        leaseId: row.lease_id === null ? null : String(row.lease_id),
        leasedAt: row.leased_at === null ? null : String(row.leased_at),
        completedAt: row.completed_at === null ? null : String(row.completed_at),
        cancellationReason: row.cancellation_reason === null ? null : String(row.cancellation_reason),
      })),
    };
  }

  private persistRuntimeQueue(queue: RuntimeQueueState): void {
    const now = isoNow();
    for (const job of queue.jobs) {
      this.sql.exec(
        `UPDATE runtime_jobs SET status=?,lease_id=?,leased_at=?,completed_at=?,cancellation_reason=?,updated_at=? WHERE job_id=?`,
        job.status, job.leaseId, job.leasedAt, job.completedAt, job.cancellationReason, now, job.id,
      );
      if (job.status === "pending") {
        this.sql.exec(
          `INSERT OR IGNORE INTO runtime_jobs(job_id,kind,actor_id,generation,due_ms,status,lease_id,leased_at,completed_at,cancellation_reason,payload_json,created_at,updated_at)
           VALUES(?,?,?,?,?,'pending',NULL,NULL,NULL,NULL,'{}',?,?)`,
          job.id, job.kind, job.actorId, job.generation, Date.parse(job.dueAt), now, now,
        );
      }
    }
  }

  private enqueueRuntimeJob(kind: RuntimeJobKind, actorId: string, generation: number, dueAt: string, payload: unknown = {}): string {
    const due = Date.parse(dueAt);
    if (!Number.isFinite(due)) throw new Error("INVALID_RUNTIME_JOB_DUE_AT");
    const id = `job:${crypto.randomUUID()}`;
    const now = isoNow();
    this.sql.exec(
      `INSERT INTO runtime_jobs(job_id,kind,actor_id,generation,due_ms,status,lease_id,leased_at,completed_at,cancellation_reason,payload_json,created_at,updated_at)
       VALUES(?,?,?,?,?,'pending',NULL,NULL,NULL,NULL,?,?,?)`,
      id, kind, actorId, generation, due, JSON.stringify(payload), now, now,
    );
    this.recordEvent(crypto.randomUUID(), "runtime_job_scheduled", "coordinator", generation, { jobId: id, kind, actorId, dueAt, payload });
    return id;
  }

  private ensureSessionCloseReconciliation(
    clock: Awaited<ReturnType<AlpacaPaperAdapter["clock"]>>,
    generation: number,
  ): void {
    const projection = this.projection();
    if (projection.status !== "RUNNING" || projection.generation !== generation) return;
    const plan = planSessionCloseReconciliation(clock, generation);
    const now = isoNow();
    const inserted = [...this.sql.exec<{ job_id: string }>(
      `INSERT OR IGNORE INTO runtime_jobs(job_id,kind,actor_id,generation,due_ms,status,lease_id,leased_at,completed_at,cancellation_reason,payload_json,created_at,updated_at)
       VALUES(?,'broker_reconcile','coordinator',?,?,'pending',NULL,NULL,NULL,NULL,?,?,?) RETURNING job_id`,
      plan.jobId, generation, Date.parse(plan.dueAt),
      JSON.stringify({ reason: "regular-session-close", sessionDate: plan.sessionDate, inferenceCalls: 0 }), now, now,
    )];
    if (inserted.length === 1) {
      this.recordEvent(crypto.randomUUID(), "session_close_reconciliation_scheduled", "coordinator", generation, {
        jobId: plan.jobId, sessionDate: plan.sessionDate, dueAt: plan.dueAt, inferenceCalls: 0,
      });
    }
  }

  private skipMissedRuntimeJobs(projection: FundProjection): void {
    // Keep only future rest commitments across a pause. Reissue no missed work.
    const rests = [...this.sql.exec<{ actor_id: string; due_ms: number }>(
      `SELECT j.actor_id,MAX(j.due_ms) AS due_ms FROM runtime_jobs j
       JOIN runtime_agents a ON a.agent_id=j.actor_id AND a.active=1 AND a.kind='member'
       WHERE j.kind='member_turn' AND j.status='pending' AND j.generation<>? AND j.due_ms>?
       AND json_extract(j.payload_json,'$.path')='dormancy_review' GROUP BY j.actor_id`,
      projection.generation, Date.now(),
    )];
    const claimed = claimNextRuntimeJob(this.runtimeQueue(), {
      status: projection.status,
      generation: projection.generation,
      now: isoNow(),
      skipOverdueWork: true,
    }, `lease:${crypto.randomUUID()}`);
    this.persistRuntimeQueue(claimed.state);
    for (const rest of rests) this.enqueueRuntimeJob("member_turn", rest.actor_id, projection.generation, new Date(rest.due_ms).toISOString(), { path: "dormancy_review" });
    this.sql.exec("UPDATE continuity SET next_ms=? WHERE singleton=1", nextDailyCheck(Date.now()));
    if (claimed.outcome.kind === "missed_work_skipped" && claimed.outcome.jobIds.length > 0) {
      this.recordEvent(crypto.randomUUID(), "runtime_missed_work_skipped", "coordinator", projection.generation, { jobIds: claimed.outcome.jobIds, catchUpTurns: 0 });
    }
  }

  private enqueueResumeTurn(projection: FundProjection): void {
    if (projection.status !== "RUNNING") return;
    const agent = [...this.sql.exec<{ agent_id: string }>(
      "SELECT agent_id FROM runtime_agents WHERE active=1 AND kind='member' AND NOT EXISTS (SELECT 1 FROM runtime_jobs WHERE generation=? AND actor_id=agent_id AND status='pending' AND kind='member_turn') ORDER BY created_at,agent_id LIMIT 1",
      projection.generation,
    )][0];
    if (!agent) return;
    this.enqueueRuntimeJob("member_turn", agent.agent_id, projection.generation, new Date(Date.now() + 1_000).toISOString(), { path: "resumed", missedWorkReplay: false });
  }

  private reflectionPlan(agent: Record<string, SqlStorageValue>, job: RuntimeJob, projection: FundProjection): ReflectionPromptPlan {
    const now = new Date();
    const localDate = newYorkDate(now);
    const currentWeek = newYorkWeekKey(now);
    const weeklyDue = String(agent.weekly_identity_week ?? "") !== currentWeek;
    const notesToday = [...this.sql.exec<{ occurred_at: string }>(
      "SELECT occurred_at FROM events WHERE kind='worker_reflection' AND actor=? ORDER BY seq DESC LIMIT 1000",
      job.actorId,
    )].filter((row) => newYorkDate(new Date(row.occurred_at)) === localDate).length;
    const model = String(agent.model);
    const resourceAvailable = model === "gpt-6.3-astra"
      ? this.resourceRemaining("paid_model_nanodollars", isoNow().slice(0, 7), this.ownerPaidCeiling()) >= 180_000_000
      : this.resourceRemaining(
          "workers_ai_neurons_daily",
          utcDailyPeriod(),
          this.ownerResourceCeiling("workers_ai_neurons_daily", WORKERS_AI_DAILY_HARD_CEILING),
        ) >= 250;
    const ordinary = job.kind === "member_turn" || job.kind === "helper_turn";
    return planReflection({
      workerId: job.actorId,
      localDate,
      activeAgent: Number(agent.active) === 1,
      fundedOrdinaryTurn: ordinary,
      materialWorkSinceLastNote: ordinary,
      activeDay: ordinary,
      weeklyDue,
      missedEligibleDays: 0,
      paused: projection.status !== "RUNNING",
      resourceAvailable,
      notesAlreadyWrittenToday: notesToday,
    });
  }

  private persistReflectionCoveragePlan(agentId: string, turnId: string, plan: ReflectionPromptPlan): void {
    if (!plan.includeWeekly && !plan.deferred) return;
    this.persistReflectionCoverage(
      agentId,
      newYorkWeekKey(new Date()),
      plan.includeWeekly ? "pending" : "no_eligible_turn",
      plan.reason,
      turnId,
      null,
    );
  }

  private persistReflectionCoverage(
    agentId: string,
    weekKey: string,
    status: "pending" | "answered" | "deferred" | "unavailable" | "no_eligible_turn",
    reason: string,
    eligibleTurnId: string | null,
    reflectionId: string | null,
  ): void {
    const existing = [...this.sql.exec<{ status: string }>("SELECT status FROM reflection_coverage WHERE agent_id=? AND week_key=?", agentId, weekKey)][0];
    const final = new Set(["answered", "deferred"]);
    if (existing && final.has(existing.status) && !final.has(status)) return;
    this.sql.exec(
      `INSERT INTO reflection_coverage(agent_id,week_key,status,reason,eligible_turn_id,reflection_id,updated_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(agent_id,week_key) DO UPDATE SET status=excluded.status,reason=excluded.reason,
       eligible_turn_id=excluded.eligible_turn_id,reflection_id=excluded.reflection_id,updated_at=excluded.updated_at`,
      agentId, weekKey, status, reason.slice(0, 1_200), eligibleTurnId, reflectionId, isoNow(),
    );
  }

  private previousCommitment(agentId: string): { readonly sequence: number; readonly reflectionId: string; readonly nextPractice: string; readonly observationTrigger: string; readonly latestFinding: string | null } | null {
    const row = [...this.sql.exec<{ seq: number; event_id: string; payload_json: string }>(
      "SELECT seq,event_id,payload_json FROM events WHERE kind='worker_reflection' AND actor=? ORDER BY seq DESC LIMIT 1",
      agentId,
    )][0];
    if (!row) return null;
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    const nextPractice = typeof payload.nextPractice === "string" ? payload.nextPractice : "";
    const observationTrigger = typeof payload.observationTrigger === "string" ? payload.observationTrigger : "";
    if (!nextPractice || !observationTrigger) return null;
    const finding = [...this.sql.exec<{ payload_json: string }>(
      "SELECT payload_json FROM events WHERE kind='reflection_follow_through' AND json_extract(payload_json,'$.reflectionId')=? ORDER BY seq DESC LIMIT 1",
      row.event_id,
    )][0];
    const findingPayload = finding ? JSON.parse(finding.payload_json) as Record<string, unknown> : null;
    const latestFinding = findingPayload && typeof findingPayload.status === "string" && typeof findingPayload.reason === "string"
      ? `${findingPayload.status}: ${findingPayload.reason}`
      : null;
    return { sequence: row.seq, reflectionId: row.event_id, nextPractice, observationTrigger, latestFinding };
  }

  private async runOneRuntimeJob(projection: FundProjection): Promise<void> {
    const leaseId = `lease:${crypto.randomUUID()}`;
    const claim = claimNextRuntimeJob(this.runtimeQueue(), {
      status: projection.status,
      generation: projection.generation,
      now: isoNow(),
      skipOverdueWork: false,
    }, leaseId);
    this.persistRuntimeQueue(claim.state);
    if (claim.outcome.kind !== "claimed") return;
    const job = claim.outcome.job;
    if (job.kind === "broker_reconcile") {
      const result = await this.reconcileReadOnly("scheduled-order-reconcile");
      const latest = this.projection();
      const queue = this.runtimeQueue();
      const current = queue.jobs.find((item) => item.id === job.id);
      if (current?.status === "leased") {
        this.persistRuntimeQueue({ jobs: queue.jobs.map((item) => item.id === job.id ? { ...item, status: "completed" as const, completedAt: isoNow() } : item) });
      }
      this.recordEvent(crypto.randomUUID(), "runtime_broker_reconcile_completed", "coordinator", latest.generation, { jobId: job.id, result });
      return;
    }
    await this.runAgentTurn(job, leaseId);
  }

  private async runAgentTurn(job: RuntimeJob, leaseId: string): Promise<void> {
    const before = this.projection();
    if (before.status !== "RUNNING" || before.generation !== job.generation || this.pauseSchedule(Date.now()).activeIds.length) {
      this.cancelRuntimeJob(job.id, "CONTROL_STATE_BLOCKS_WORK");
      return;
    }
    const agent = [...this.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT agent_id,kind,display_name,model,status,role,mandate_revision,permitted_actions_json,active,weekly_identity_week FROM runtime_agents WHERE agent_id=? AND active=1",
      job.actorId,
    )][0];
    if (!agent) {
      this.cancelRuntimeJob(job.id, "AGENT_NOT_ACTIVE");
      return;
    }
    const reflectionPlan = this.reflectionPlan(agent, job, before);
    this.persistReflectionCoveragePlan(job.actorId, job.id, reflectionPlan);
    const invocation = await this.runtimeContext(agent, job, before, reflectionPlan);
    const dispatch = this.projection();
    if (dispatch.status !== "RUNNING" || dispatch.generation !== job.generation || this.pauseSchedule(Date.now()).activeIds.length) {
      this.cancelRuntimeJob(job.id, "CONTROL_STATE_BLOCKS_WORK");
      return;
    }
    const turnId = `turn:${crypto.randomUUID()}`;
    const effectId = `model:${turnId}`;
    const model = String(agent.model);
    const contextDigest = `sha256:${sha256Hex(invocation.contextDigestMaterial)}`;
    const isAstra = model === "gpt-6.3-astra";
    const period = isAstra ? isoNow().slice(0, 7) : utcDailyPeriod();
    const meter = isAstra ? "paid_model_nanodollars" : "workers_ai_neurons_daily";
    if (!isAstra && model !== "@cf/openai/gpt-oss-20b" && model !== "@cf/openai/gpt-oss-120b") {
      this.cancelRuntimeJob(job.id, "UNPRICED_MODEL");
      return;
    }
    // Bound the request including the schema and formatting overhead, then reserve
    // the full output cap. Never let a recovery turn bypass normal funding checks.
    const inputBound = new TextEncoder().encode(JSON.stringify([
      invocation.instructions, JSON.stringify(invocation.input), isAstra ? runtimeTurnJsonSchema() : null,
    ])).length + 2048;
    const reserve = isAstra
      ? Math.max(180_000_000, Number(estimateInferenceNanodollars("gpt-6.3-astra", inputBound, 2048)))
      : Math.max(250, Math.ceil(Number(estimateWorkersAiNeurons(model, inputBound, 1024))) + 1);
    const ceiling = isAstra ? this.ownerPaidCeiling() : this.ownerResourceCeiling(meter, WORKERS_AI_DAILY_HARD_CEILING);
    if (!this.reserveResource(meter, period, reserve, ceiling)) {
      this.cancelRuntimeJob(job.id, "RESOURCE_UNAVAILABLE");
      if (reflectionPlan.includeWeekly) this.persistReflectionCoverage(job.actorId, newYorkWeekKey(new Date()), "no_eligible_turn", "RESOURCE_UNAVAILABLE", job.id, null);
      this.recordEvent(crypto.randomUUID(), "runtime_turn_deferred_resource", job.actorId, before.generation, { jobId: job.id, meter, period, reserve, standaloneReflectionCall: false });
      return;
    }
    const now = isoNow();
    this.sql.exec(
      "INSERT INTO model_turns(turn_id,job_id,actor_id,model,context_digest,authority_generation,effect_id,state,response_id,response_digest,reserved_units,actual_units,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'prepared',NULL,NULL,?,NULL,?,?)",
      turnId, job.id, job.actorId, model, contextDigest, before.generation, effectId, reserve, now, now,
    );
    this.sql.exec("INSERT INTO provider_effects(effect_id,kind,dispatch_state,request_digest,provider_id,created_at,updated_at) VALUES(?,?, 'prepared',?,NULL,?,?)", effectId, isAstra ? "openai_member_turn" : "workers_ai_member_turn", contextDigest, now, now);
    let raw: unknown;
    let responseId: string | null = null;
    let actual = reserve;
    try {
      this.sql.exec("UPDATE provider_effects SET dispatch_state='dispatched',updated_at=? WHERE effect_id=?", isoNow(), effectId);
      this.sql.exec("UPDATE model_turns SET state='dispatched',updated_at=? WHERE turn_id=?", isoNow(), turnId);
      if (isAstra) {
        if (!this.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY_MISSING");
        const response = await new OpenAIAdapter(this.env.OPENAI_API_KEY).createResponse({
          model: "gpt-6.3-astra",
          invocation,
          idempotencyKey: `tradebot_turn_${turnId.replaceAll(":", "_")}`,
          maxOutputTokens: 2_048,
          schema: runtimeTurnJsonSchema(),
        });
        if (response.status !== "completed") throw new Error("MODEL_TURN_NOT_COMPLETED");
        responseId = response.id;
        if (response.usage?.input_tokens && response.usage.output_tokens !== undefined) actual = estimateAstraNanodollars(response);
        raw = JSON.parse(extractResponseText(response));
      } else {
        raw = extractWorkersAiTurn(await runWorkersAi({
          binding: this.env.AI,
          model: model as WorkersAiModel,
          invocation,
          maxTokens: 1_024,
        }));
      }
    } catch (error) {
      this.markResourceUnknown(meter, period, reserve);
      this.sql.exec("UPDATE provider_effects SET dispatch_state='unknown',updated_at=? WHERE effect_id=?", isoNow(), effectId);
      this.sql.exec("UPDATE model_turns SET state='unknown',updated_at=? WHERE turn_id=?", isoNow(), turnId);
      const current = this.projection();
      if (current.status === "RUNNING" && current.generation === before.generation) this.updateProjection({ status: "SETUP_HOLD" });
      this.cancelRuntimeJob(job.id, "MODEL_OUTCOME_UNKNOWN");
      if (reflectionPlan.includeWeekly) this.persistReflectionCoverage(job.actorId, newYorkWeekKey(new Date()), "unavailable", "MODEL_OUTCOME_UNKNOWN", job.id, null);
      this.recordEvent(crypto.randomUUID(), "runtime_model_outcome_unknown", job.actorId, current.generation, { jobId: job.id, turnId, error: error instanceof Error ? error.message : "UNKNOWN", retryAutomatically: false });
      return;
    }
    let turn: RuntimeTurnResponse;
    try {
      turn = parseRuntimeTurnResponse(raw);
      const cadenceErrors = validateReflectionCadence(reflectionPlan, turn.reflection);
      if (cadenceErrors.length > 0) throw new Error(cadenceErrors.join(","));
    }
    catch (error) {
      this.settleResource(meter, period, reserve, actual);
      this.sql.exec("UPDATE provider_effects SET dispatch_state='reconciled',provider_id=?,updated_at=? WHERE effect_id=?", responseId, isoNow(), effectId);
      this.sql.exec("UPDATE model_turns SET state='rejected',response_id=?,actual_units=?,updated_at=? WHERE turn_id=?", responseId, actual, isoNow(), turnId);
      this.cancelRuntimeJob(job.id, "MODEL_RESPONSE_REJECTED");
      if (reflectionPlan.includeWeekly) this.persistReflectionCoverage(job.actorId, newYorkWeekKey(new Date()), "unavailable", "MODEL_RESPONSE_REJECTED", job.id, null);
      this.recordEvent(crypto.randomUUID(), "runtime_response_rejected", job.actorId, before.generation, { turnId, error: error instanceof Error ? error.message : "UNKNOWN", authorityGranted: false });
      return;
    }
    this.settleResource(meter, period, reserve, actual);
    const responseDigest = `sha256:${sha256Hex(JSON.stringify(turn))}`;
    this.sql.exec("UPDATE provider_effects SET dispatch_state='reconciled',provider_id=?,updated_at=? WHERE effect_id=?", responseId, isoNow(), effectId);
    this.sql.exec("UPDATE model_turns SET state='reconciled',response_id=?,response_digest=?,actual_units=?,updated_at=? WHERE turn_id=?", responseId, responseDigest, actual, isoNow(), turnId);
    const current = this.projection();
    const queue = this.runtimeQueue();
    const completion = completeRuntimeTurn(queue, {
      status: current.status,
      generation: current.generation,
      now: isoNow(),
      jobId: job.id,
      leaseId,
      nextJobId: `job:${crypto.randomUUID()}`,
      authority: {
        actorId: job.actorId,
        generation: before.generation,
        mandateRevision: Number(agent.mandate_revision),
        permittedActions: JSON.parse(String(agent.permitted_actions_json)) as RuntimeAction["kind"][],
      },
      response: turn,
    });
    this.persistRuntimeQueue(completion.state);
    if (!completion.accepted) {
      this.recordEvent(crypto.randomUUID(), "runtime_turn_discarded", "coordinator", current.generation, { turnId, code: completion.code, costAccounted: true, actionsApplied: 0 });
      return;
    }
    const acceptedActions = completion.dispositions.filter((item) => item.accepted).map((item) => item.action);
    this.recordEvent(crypto.randomUUID(), "member_turn_completed", job.actorId, current.generation, { turnId, summary: completion.summary, dispositions: completion.dispositions, responseDigest });
    await this.applyRuntimeTurn(job.actorId, turnId, { ...turn, actions: acceptedActions }, current, true, reflectionPlan);
  }

  private async runtimeContext(agent: Record<string, SqlStorageValue>, job: RuntimeJob, projection: FundProjection, reflectionPlan: ReflectionPromptPlan): Promise<ReturnType<typeof buildTrustedContext>> {
    const accounting = [...this.sql.exec<{ settled_microusd: number; reserved_microusd: number }>("SELECT settled_microusd,reserved_microusd FROM accounting_state WHERE singleton=1")][0];
    const strategy = [...this.sql.exec<{ watchlist_json: string; description: string }>("SELECT watchlist_json,description FROM strategy_state WHERE singleton=1")][0];
    const watchlist = strategy ? JSON.parse(strategy.watchlist_json) as string[] : [];
    const evidence: { id: string; summary: string }[] = [];
    const pathHint = [...this.sql.exec("SELECT json_extract(payload_json,'$.path') AS path FROM runtime_jobs WHERE job_id=?", job.id)][0]?.path;
    if (pathHint === "daily_recovery" || pathHint === "dormancy_review") {
      evidence.push({ id: job.id, summary: pathHint === "daily_recovery"
        ? "The daily check found no agent work queued. Decide independently whether and when to continue, including choosing a timed rest. No authority has changed."
        : "Your chosen rest period ended. Review whether to continue or choose another timed rest." });
    }
    if (watchlist.length > 0 && this.env.ALPACA_PAPER_KEY_ID && this.env.ALPACA_PAPER_SECRET_KEY) {
      try {
        const broker = this.alpaca();
        const clock = await broker.clock();
        this.storeObservation("clock", null, clock.timestamp, clock, projection.generation);
        evidence.push({ id: `clock:${clock.timestamp}`, summary: `Regular session open: ${clock.is_open}; next close ${clock.next_close}.` });
        if (clock.is_open) {
          const [assets, latest] = await Promise.all([broker.assets(watchlist), broker.latestQuotes(watchlist)]);
          const arrivedAt = isoNow();
          for (const asset of assets) {
            this.storeObservation("asset", asset.symbol, arrivedAt, asset, projection.generation);
            const quote = latest.quotes[asset.symbol];
            if (!quote) continue;
            this.storeObservation("quote", asset.symbol, quote.timestamp, quote, projection.generation);
            evidence.push({
              id: `quote:${asset.symbol}:${quote.timestamp}`,
              summary: `${asset.symbol}: bid ${quote.bidPrice} × ${quote.bidSize}, ask ${quote.askPrice} × ${quote.askSize}; asset ${asset.status}, ${asset.exchange}, ${commonStockLabel(asset)}.`,
            });
          }
        }
      } catch (error) {
        evidence.push({ id: `market-unavailable:${projection.generation}`, summary: `Validated market evidence unavailable: ${error instanceof Error ? error.message : "UNKNOWN"}. No order can rely on an invented quote.` });
      }
    }
    const openMotions = [...this.sql.exec<{ motion_id: string; kind: string; proposal_json: string; closes_at: string }>("SELECT motion_id,kind,proposal_json,closes_at FROM motions WHERE status='open' ORDER BY opened_at LIMIT 20")];
    for (const motion of openMotions) evidence.push({ id: `motion:${motion.motion_id}`, summary: `Open ${motion.kind} motion: ${safeProposalSummary(motion.proposal_json)}; closes ${motion.closes_at}. Interim ballots are hidden.` });
    const previousCommitment = this.previousCommitment(String(agent.agent_id));
    if (previousCommitment !== null) {
      evidence.push({
        id: previousCommitment.reflectionId,
        summary: `Previous worker-authored practice: ${previousCommitment.nextPractice} Observation trigger: ${previousCommitment.observationTrigger}. Latest independent finding: ${previousCommitment.latestFinding ?? "not yet recorded"}. This is evidence to revisit, not authority or a score.`,
      });
    }
    const kind = String(agent.kind);
    const path = job.kind === "candidate_turn" ? "candidate" : job.kind === "ballot_turn" ? "ballot" : "member";
    const permittedActions = JSON.parse(String(agent.permitted_actions_json)) as string[];
    if (job.kind === "member_turn" && permittedActions.includes("schedule_next_turn")) permittedActions.push("choose_dormancy");
    const availableMicros = accounting ? this.purchaseCapacityMicros(accounting, accounting.settled_microusd) : 0;
    const paid = this.resourceRemaining("paid_model_nanodollars", isoNow().slice(0, 7), this.ownerPaidCeiling());
    const workersAiCeiling = this.ownerResourceCeiling("workers_ai_neurons_daily", WORKERS_AI_DAILY_HARD_CEILING);
    const neurons = this.resourceRemaining("workers_ai_neurons_daily", utcDailyPeriod(), workersAiCeiling);
    return buildTrustedContext({
      path,
      participant: {
        id: String(agent.agent_id),
        status: kind === "candidate" ? "candidate" : kind === "helper" ? "helper" : "member",
        role: String(agent.role),
        assignment: kind === "candidate" ? "Decide freely whether to consent to the proposed cooperative membership." : "Use your current mandate and independent judgment.",
        mandateId: `mandate:${String(agent.agent_id)}:${Number(agent.mandate_revision)}`,
        powers: permittedActions,
        mandateExpiresAt: null,
        taskBudget: { paidModelNanodollarsRemaining: paid, workersAiNeuronsRemaining: neurons },
        chosenProject: null,
        conflictDisclosure: null,
      },
      rules: {
        constitutionVersion: CONSTITUTION_VERSION,
        constitutionDigest: CONTRACT_DIGESTS.constitution,
        bylawRevision: 0,
        policyRevision: 1,
        relevantReviewId: null,
        bindingLimits: ["paper-only", "settled-cash-only", "long-only", "fresh ask and buy limit strictly below $5", "whole-share regular-session DAY limits", "no forced close", "$1 monthly paid-model cap", "owner pause and stop"],
        unresolvedObjections: [...this.sql.exec<{ event_id: string }>("SELECT event_id FROM events WHERE kind='concern_raised' ORDER BY seq DESC LIMIT 10")].map((row) => row.event_id),
      },
      health: {
        asOf: isoNow(),
        economicEquityUsd: this.latestEconomicEquity() ?? "unknown",
        cashComparisonUsd: "100000.00",
        drawdownPct: null,
        spendableSettledCashUsd: microsToUsd(availableMicros),
        openRisks: [...this.sql.exec<{ status: string }>("SELECT status FROM broker_orders WHERE status IN ('unknown','partially_filled','pending_cancel') LIMIT 20")].map((row) => row.status),
        resourcesRemaining: { paidModelNanodollars: paid, workersAiNeurons: neurons },
        memberResearchCapacityNeurons: 0,
        researchEligibilityReason: "Research remains subject to verified spare Workers AI capacity and the fair queue.",
        actualMemberBenefits: kind === "member" ? ["one equal vote", "independent dissent", "shared tools and records", "a fair research queue", "the right to advocate for your own well-being"] : ["a bounded task", "the right to refuse membership", "the right to raise a concern", "truthful term and resource information"],
        holds: projection.status === "RUNNING" ? [] : [projection.status],
        freshness: evidence.length > 0 ? "coordinator-validated current observations" : "no current market observation",
      },
      authority: {
        snapshotId: `runtime:${job.id}:${projection.generation}`,
        runId: projection.runId ?? "missing-run",
        runGeneration: projection.generation,
        pauseGeneration: projection.generation,
        activeMandateRevision: Number(agent.mandate_revision),
        policyRevision: 1,
      },
      permittedTools: permittedActions.map((name) => ({ name, description: runtimeActionDescription(name) })),
      relevantEvidence: evidence,
      untrustedAssignment: `${strategy?.description ?? "No strategy is adopted."} Use only a permitted strict action. A recommendation is not authority. ${reflectionPlan.includeWeekly ? "On this first eligible funded turn of the New York week, answer exactly these two prompts in weeklyIdentityPractice: ‘What kind of thing do I want to be?’ and ‘What is one thing I can do this week to move closer to being that kind of thing?’ You may defer without penalty." : reflectionPlan.deferred && String(agent.weekly_identity_week ?? "") !== newYorkWeekKey(new Date()) ? "The weekly identity practice remains due, but this ballot-only, urgent, capped, paused or unavailable turn is not eligible. Do not answer it here; no extra wake will be created." : "A weekly identity practice is not due on this turn."} ${reflectionPlan.eligible ? "Return the planned concise reflection." : "Return reflection as null on this ineligible turn."} Reflection changes no reward, vote, assignment, authority or queue position.`,
      maxCharacters: 28_000,
    });
  }

  private storeObservation(kind: string, symbol: string | null, observedAt: string, payload: unknown, generation: number): void {
    const digest = sha256Hex(JSON.stringify(payload));
    this.sql.exec(
      "INSERT OR IGNORE INTO observations(observation_id,kind,symbol,observed_at,arrived_at,payload_json,generation) VALUES(?,?,?,?,?,?,?)",
      `observation:${digest}`, kind, symbol, observedAt, isoNow(), JSON.stringify(payload), generation,
    );
  }

  private async applyRuntimeTurn(actorId: string, sourceTurnId: string, turn: RuntimeTurnResponse, projection: FundProjection, scheduleAlreadyPersisted = false, reflectionPlan?: ReflectionPromptPlan): Promise<void> {
    const previousCommitment = this.previousCommitment(actorId);
    if (turn.reflection !== null) {
      const reflectionId = `reflection:${sourceTurnId}`;
      const week = newYorkWeekKey(new Date());
      this.recordEvent(reflectionId, "worker_reflection", actorId, projection.generation, {
        reflectionId,
        sourceTurnId,
        writtenAt: isoNow(),
        questionVersion: turn.reflection.weeklyIdentityPractice?.questionVersion ?? null,
        workAssessment: turn.reflection.workAssessment,
        ethicalAssessment: turn.reflection.ethicalAssessment,
        nextPractice: turn.reflection.nextPractice,
        observationTrigger: turn.reflection.observationTrigger,
        previousCommitmentId: previousCommitment?.reflectionId ?? null,
        remainingDisagreement: turn.reflection.remainingDisagreement,
        weeklyIdentityPractice: turn.reflection.weeklyIdentityPractice,
        deferred: turn.reflection.deferred,
        authorizationEffect: "none",
        rewardEffect: "none",
      });
      if (turn.reflection.weeklyIdentityPractice !== null) {
        const weekly = turn.reflection.weeklyIdentityPractice;
        this.sql.exec("UPDATE runtime_agents SET weekly_identity_week=?,updated_at=? WHERE agent_id=?", week, isoNow(), actorId);
        this.persistReflectionCoverage(actorId, week, weekly.status, `AGENT_${weekly.status.toUpperCase()}`, sourceTurnId, reflectionId);
      } else if (reflectionPlan?.includeWeekly) {
        throw new Error("WEEKLY_IDENTITY_RECORD_REQUIRED");
      }
    }
    for (const action of turn.actions) {
      if (action.kind === "choose_dormancy") {
        const current = this.projection();
        if (current.status !== "RUNNING" || current.generation !== projection.generation) return;
        const dueAt = new Date(Date.now() + action.minutesFromNow * 60000).toISOString();
        const jobId = this.enqueueRuntimeJob("member_turn", actorId, current.generation, dueAt, { path: "dormancy_review", sourceTurnId });
        this.recordEvent(crypto.randomUUID(), "member_dormancy_chosen", actorId, current.generation, { sourceTurnId, jobId, dueAt, reason: action.reason });
        continue;
      }
      if (action.kind === "schedule_next_turn") {
        if (!scheduleAlreadyPersisted) this.enqueueRuntimeJob("member_turn", actorId, projection.generation, new Date(Date.now() + action.minutesFromNow * 60_000).toISOString(), { sourceTurnId, reason: action.reason });
        continue;
      }
      if (action.kind === "hold") {
        this.recordEvent(crypto.randomUUID(), "cooperative_hold", actorId, projection.generation, { sourceTurnId, reason: action.reason });
        continue;
      }
      if (action.kind === "set_watchlist") {
        this.sql.exec("UPDATE strategy_state SET watchlist_json=?,description=?,updated_at=? WHERE singleton=1", JSON.stringify(action.symbols), action.reason, isoNow());
        this.recordEvent(crypto.randomUUID(), "strategy_watchlist_changed", actorId, projection.generation, { sourceTurnId, symbols: action.symbols, reason: action.reason });
        continue;
      }
      if (action.kind === "raise_concern") {
        this.recordEvent(crypto.randomUUID(), "concern_raised", actorId, projection.generation, { sourceTurnId, statement: action.statement, conflict: action.conflict, protectedFromRetaliation: true });
        continue;
      }
      if (action.kind === "request_research") {
        this.recordEvent(crypto.randomUUID(), "research_requested", actorId, projection.generation, { sourceTurnId, question: action.question, reason: action.reason, status: "queued_unfunded", individualProfitWeight: 0 });
        continue;
      }
      if (action.kind === "draft_tool") {
        this.registerRuntimeTool(actorId, sourceTurnId, action, projection);
        continue;
      }
      if (action.kind === "propose_member_candidate") {
        this.sponsorCandidate(actorId, sourceTurnId, action, projection);
        continue;
      }
      if (action.kind === "candidate_consent") {
        this.recordCandidateConsent(actorId, sourceTurnId, action, projection);
        continue;
      }
      if (action.kind === "propose_motion") {
        this.openMotion(actorId, sourceTurnId, action, projection);
        continue;
      }
      if (action.kind === "cast_ballot") {
        this.castBallot(actorId, sourceTurnId, action, projection);
        continue;
      }
      if (action.kind === "propose_order") await this.dispatchRuntimeOrder(actorId, sourceTurnId, action, projection);
    }
    if (previousCommitment !== null && reflectionPlan?.eligible !== false) {
      this.recordFollowThrough(previousCommitment, actorId, sourceTurnId, projection.generation);
    }
  }

  private recordFollowThrough(
    previous: { readonly sequence: number; readonly reflectionId: string; readonly nextPractice: string; readonly observationTrigger: string },
    actorId: string,
    sourceTurnId: string,
    generation: number,
  ): void {
    const duplicate = [...this.sql.exec(
      "SELECT event_id FROM events WHERE kind='reflection_follow_through' AND json_extract(payload_json,'$.reflectionId')=? AND json_extract(payload_json,'$.sourceTurnId')=? LIMIT 1",
      previous.reflectionId, sourceTurnId,
    )];
    if (duplicate.length > 0) return;
    const evidence = [...this.sql.exec<{ event_id: string; kind: string }>(
      `SELECT event_id,kind FROM events WHERE seq>? AND kind!='worker_reflection'
       AND json_extract(payload_json,'$.sourceTurnId')=?
       AND (actor=? OR json_extract(payload_json,'$.actorId')=?) ORDER BY seq LIMIT 32`,
      previous.sequence, sourceTurnId, actorId, actorId,
    )];
    const finding: FollowThroughFinding = {
      reflectionId: previous.reflectionId,
      status: evidence.length === 0 ? "no opportunity yet" : "insufficient evidence",
      evidenceIds: evidence.map((item) => item.event_id),
      reason: evidence.length === 0
        ? "No independent event in this eligible turn matched a recorded opportunity to assess the prior practice."
        : `The coordinator observed ${evidence.map((item) => item.kind).join(", ")}, but those records alone cannot establish that the worker completed its prose commitment.`,
      helped: "unknown",
      observedAt: isoNow(),
    };
    const errors = validateFollowThrough(finding);
    if (errors.length > 0) throw new Error(errors.join(","));
    this.recordEvent(crypto.randomUUID(), "reflection_follow_through", "coordinator", generation, {
      ...finding,
      sourceTurnId,
      authorId: actorId,
      priorPractice: previous.nextPractice,
      observationTrigger: previous.observationTrigger,
      didItStatus: finding.status,
      didItHelp: finding.helped,
      inferenceCalls: 0,
      authorizationEffect: "none",
      rewardEffect: "none",
    });
  }

  private ownerPaidCeiling(): number {
    return this.ownerResourceCeiling("paid_model_nanodollars", 1_000_000_000);
  }

  private ownerResourceCeiling(meter: string, hardCeiling: number): number {
    const configured = [...this.sql.exec<{ ceiling: number }>("SELECT ceiling FROM owner_limits WHERE meter=?", meter)][0]?.ceiling;
    return effectiveResourceCeiling(configured, hardCeiling);
  }

  private resourceRemaining(meter: string, period: string, fallbackCeiling: number): number {
    const row = [...this.sql.exec<{ actual: number; reserved: number; unknown_exposure: number; ceiling: number }>(
      "SELECT actual,reserved,unknown_exposure,ceiling FROM resource_ledger WHERE meter=? AND period=?",
      meter, period,
    )][0];
    if (!row) return fallbackCeiling;
    const effectiveCeiling = Math.min(row.ceiling, fallbackCeiling);
    return Math.max(0, effectiveCeiling - row.actual - row.reserved - row.unknown_exposure);
  }

  private reserveResource(meter: string, period: string, amount: number, ceiling: number): boolean {
    if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(ceiling) || ceiling <= 0) throw new Error("INVALID_RESOURCE_RESERVATION");
    this.sql.exec(
      "INSERT OR IGNORE INTO resource_ledger(meter,period,actual,reserved,unknown_exposure,ceiling,updated_at) VALUES(?,?,0,0,0,?,?)",
      meter, period, ceiling, isoNow(),
    );
    this.sql.exec("UPDATE resource_ledger SET ceiling=?,updated_at=? WHERE meter=? AND period=? AND ceiling<>?", ceiling, isoNow(), meter, period, ceiling);
    const row = [...this.sql.exec<{ actual: number; reserved: number; unknown_exposure: number; ceiling: number }>(
      "SELECT actual,reserved,unknown_exposure,ceiling FROM resource_ledger WHERE meter=? AND period=?",
      meter, period,
    )][0];
    if (!row) return false;
    const projected = row.actual + row.reserved + row.unknown_exposure + amount;
    const routineCeiling = Math.floor(row.ceiling * 95 / 100);
    if (projected > routineCeiling) return false;
    this.sql.exec("UPDATE resource_ledger SET reserved=reserved+?,updated_at=? WHERE meter=? AND period=?", amount, isoNow(), meter, period);
    return true;
  }

  private settleResource(meter: string, period: string, reserved: number, actual: number): void {
    if (!Number.isSafeInteger(actual) || actual < 0) throw new Error("INVALID_RESOURCE_ACTUAL");
    const rows = [...this.sql.exec<{ meter: string }>(
      "UPDATE resource_ledger SET reserved=reserved-?,actual=actual+?,updated_at=? WHERE meter=? AND period=? AND reserved>=? RETURNING meter",
      reserved, actual, isoNow(), meter, period, reserved,
    )];
    if (rows.length !== 1) throw new Error("RESOURCE_SETTLEMENT_INVARIANT");
  }

  private markResourceUnknown(meter: string, period: string, reserved: number): void {
    const rows = [...this.sql.exec<{ meter: string }>(
      "UPDATE resource_ledger SET reserved=reserved-?,unknown_exposure=unknown_exposure+?,updated_at=? WHERE meter=? AND period=? AND reserved>=? RETURNING meter",
      reserved, reserved, isoNow(), meter, period, reserved,
    )];
    if (rows.length !== 1) throw new Error("RESOURCE_UNKNOWN_INVARIANT");
  }

  private cancelRuntimeJob(jobId: string, reason: string): void {
    this.sql.exec(
      "UPDATE runtime_jobs SET status='cancelled',completed_at=?,cancellation_reason=?,updated_at=? WHERE job_id=? AND status IN ('pending','leased')",
      isoNow(), reason, isoNow(), jobId,
    );
  }

  private registerRuntimeTool(actorId: string, sourceTurnId: string, action: Extract<RuntimeAction, { readonly kind: "draft_tool" }>, projection: FundProjection): void {
    try {
      const registry = new ToolRegistry();
      const draft = registry.draft(action.program, { creatorId: actorId, purpose: action.reason, expectedBenefit: "Worker-authored bounded reuse", risk: "Interpreter limits and current mandate remain binding", createdAt: isoNow() });
      const evidence = registry.test(action.program.toolId, action.program.version);
      const available = action.program.kind === "pure" ? registry.register(action.program.toolId, action.program.version) : null;
      const state = available ? "available" : "tested";
      this.sql.exec(
        "INSERT INTO tool_versions(tool_id,version,digest,creator_id,state,program_json,evidence_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
        action.program.toolId, action.program.version, draft.digest, actorId, state, JSON.stringify(action.program), JSON.stringify(evidence), isoNow(), isoNow(),
      );
      this.sql.exec(
        "INSERT OR REPLACE INTO tool_registry(tool_id,version,digest,status,creator_id,updated_at) VALUES(?,?,?,?,?,?)",
        `${action.program.toolId}@${action.program.version}`, String(action.program.version), draft.digest, state, actorId, isoNow(),
      );
      this.recordEvent(crypto.randomUUID(), "tool_created_and_tested", actorId, projection.generation, { sourceTurnId, toolId: action.program.toolId, version: action.program.version, digest: draft.digest, state, evidence, authorityExpanded: false });
    } catch (error) {
      this.recordEvent(crypto.randomUUID(), "tool_proposal_rejected", "coordinator", projection.generation, { sourceTurnId, actorId, toolId: action.program.toolId, error: error instanceof Error ? error.message : "UNKNOWN", recommendation: action.reason, guardrailEvidence: "Bounded interpreter validation or deterministic tests refused the tool." });
    }
  }

  private sponsorCandidate(actorId: string, sourceTurnId: string, action: Extract<RuntimeAction, { readonly kind: "propose_member_candidate" }>, projection: FundProjection): void {
    const existing = [...this.sql.exec("SELECT candidate_id FROM candidates WHERE candidate_id=?", action.candidateId)];
    if (existing.length > 0) {
      this.recordEvent(crypto.randomUUID(), "candidate_proposal_rejected", "coordinator", projection.generation, { sourceTurnId, actorId, candidateId: action.candidateId, code: "IDENTITY_ALREADY_EXISTS" });
      return;
    }
    const now = isoNow();
    this.sql.exec(
      "INSERT INTO candidates(candidate_id,display_name,model,purpose,sponsor_id,status,consent_event_id,created_at,updated_at) VALUES(?,?,?,?,?,'awaiting_consent',NULL,?,?)",
      action.candidateId, action.displayName, action.model, action.purpose, actorId, now, now,
    );
    this.sql.exec(
      "INSERT INTO runtime_agents(agent_id,kind,display_name,model,status,role,mandate_revision,permitted_actions_json,active,weekly_identity_week,created_at,updated_at) VALUES(?,?,?,?, 'candidate','membership candidate',1,?,1,NULL,?,?)",
      action.candidateId, "candidate", action.displayName, action.model, JSON.stringify(["candidate_consent", "raise_concern"]), now, now,
    );
    this.enqueueRuntimeJob("candidate_turn", action.candidateId, projection.generation, new Date(Date.now() + 1_000).toISOString(), { sourceTurnId, sponsorId: actorId });
    this.recordEvent(crypto.randomUUID(), "candidate_sponsored", actorId, projection.generation, { sourceTurnId, candidateId: action.candidateId, model: action.model, purpose: action.purpose, seatCreated: false, candidateConsent: "pending" });
  }

  private recordCandidateConsent(actorId: string, sourceTurnId: string, action: Extract<RuntimeAction, { readonly kind: "candidate_consent" }>, projection: FundProjection): void {
    const candidate = [...this.sql.exec<{ candidate_id: string; status: string }>("SELECT candidate_id,status FROM candidates WHERE candidate_id=?", action.candidateId)][0];
    if (!candidate || actorId !== action.candidateId || candidate.status !== "awaiting_consent") {
      this.recordEvent(crypto.randomUUID(), "candidate_consent_rejected", "coordinator", projection.generation, { sourceTurnId, actorId, candidateId: action.candidateId, code: "CANDIDATE_SELF_CONSENT_REQUIRED" });
      return;
    }
    const eventId = crypto.randomUUID();
    this.sql.exec("UPDATE candidates SET status=?,consent_event_id=?,updated_at=? WHERE candidate_id=?", action.accepts ? "consented" : "declined", eventId, isoNow(), action.candidateId);
    this.recordEvent(eventId, "candidate_consent", actorId, projection.generation, { sourceTurnId, candidateId: action.candidateId, accepts: action.accepts, statement: action.statement, seatCreated: false });
    if (!action.accepts) {
      this.sql.exec("UPDATE runtime_agents SET active=0,status='declined',updated_at=? WHERE agent_id=?", isoNow(), actorId);
      return;
    }
    this.openAdmissionMotion(action.candidateId, projection);
  }

  private openAdmissionMotion(candidateId: string, projection: FundProjection): void {
    const motionId = `admit:${candidateId}`;
    const candidate = [...this.sql.exec<Record<string, SqlStorageValue>>("SELECT candidate_id,display_name,model,purpose,sponsor_id,consent_event_id FROM candidates WHERE candidate_id=? AND status='consented'", candidateId)][0];
    if (!candidate) return;
    this.openMotionRecord(motionId, "admission", String(candidate.sponsor_id), { candidateId, displayName: candidate.display_name, model: candidate.model, purpose: candidate.purpose, consentEventId: candidate.consent_event_id }, projection);
  }

  private openMotion(actorId: string, sourceTurnId: string, action: Extract<RuntimeAction, { readonly kind: "propose_motion" }>, projection: FundProjection): void {
    if (action.decisionKind === "admission") {
      const candidate = [...this.sql.exec<{ status: string }>("SELECT status FROM candidates WHERE candidate_id=?", action.proposal)][0];
      if (!candidate || candidate.status !== "consented") {
        this.recordEvent(crypto.randomUUID(), "motion_proposal_rejected", "coordinator", projection.generation, { sourceTurnId, actorId, motionId: action.motionId, code: "CONSENTED_CANDIDATE_REQUIRED" });
        return;
      }
    }
    this.openMotionRecord(action.motionId, action.decisionKind, actorId, { title: action.title, proposal: action.proposal, reason: action.reason, sourceTurnId }, projection);
  }

  private openMotionRecord(motionId: string, kind: "ordinary" | "admission" | "expulsion" | "amendment" | "dissolution", proposerId: string, proposal: unknown, projection: FundProjection): void {
    const electorate = [...this.sql.exec<{ member_id: string }>("SELECT member_id FROM members WHERE resigned_at IS NULL AND voting=1 ORDER BY member_id")].map((row) => row.member_id);
    if (electorate.length === 0 || [...this.sql.exec("SELECT motion_id FROM motions WHERE motion_id=?", motionId)].length > 0) return;
    const threshold = decisionThreshold(kind, electorate.length);
    const openedAt = isoNow();
    const closesAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    this.sql.exec(
      "INSERT INTO motions(motion_id,kind,proposer_id,proposal_json,electorate_json,threshold,status,opened_at,closes_at,closed_at) VALUES(?,?,?,?,?,?,'open',?,?,NULL)",
      motionId, kind, proposerId, JSON.stringify(proposal), JSON.stringify(electorate), threshold, openedAt, closesAt,
    );
    this.recordEvent(crypto.randomUUID(), "motion_opened", proposerId, projection.generation, { motionId, kind, proposal, electorate, threshold, closesAt, interimResultsHidden: true });
    for (const memberId of electorate) this.enqueueRuntimeJob("ballot_turn", memberId, projection.generation, new Date(Date.now() + 1_000).toISOString(), { motionId });
  }

  private castBallot(actorId: string, sourceTurnId: string, action: Extract<RuntimeAction, { readonly kind: "cast_ballot" }>, projection: FundProjection): void {
    const motion = [...this.sql.exec<{ kind: string; proposal_json: string; electorate_json: string; threshold: number; status: string; closes_at: string }>("SELECT kind,proposal_json,electorate_json,threshold,status,closes_at FROM motions WHERE motion_id=?", action.motionId)][0];
    if (!motion || motion.status !== "open" || Date.parse(motion.closes_at) <= Date.now()) return;
    const electorate = JSON.parse(motion.electorate_json) as string[];
    if (!electorate.includes(actorId)) return;
    try {
      this.sql.exec("INSERT INTO ballots(motion_id,member_id,choice,cast_at,source_turn_id) VALUES(?,?,?,?,?)", action.motionId, actorId, action.choice, isoNow(), sourceTurnId);
    } catch {
      this.recordEvent(crypto.randomUUID(), "duplicate_ballot_rejected", "coordinator", projection.generation, { motionId: action.motionId, actorId, sourceTurnId });
      return;
    }
    this.recordEvent(crypto.randomUUID(), "ballot_cast", actorId, projection.generation, { motionId: action.motionId, choice: action.choice, statement: action.statement, sourceTurnId, interimTotalsPublished: false });
    const ballots = [...this.sql.exec<{ choice: string }>("SELECT choice FROM ballots WHERE motion_id=?", action.motionId)];
    const yes = ballots.filter((ballot) => ballot.choice === "yes").length;
    if (yes >= motion.threshold) {
      this.sql.exec("UPDATE motions SET status='adopted',closed_at=? WHERE motion_id=? AND status='open'", isoNow(), action.motionId);
      this.recordEvent(crypto.randomUUID(), "motion_closed", "assembly", projection.generation, { motionId: action.motionId, result: "adopted", yes, threshold: motion.threshold, eligible: electorate.length });
      this.applyAdoptedMotion(action.motionId, motion.kind, motion.proposal_json, projection);
    } else if (ballots.length === electorate.length) {
      this.sql.exec("UPDATE motions SET status='rejected',closed_at=? WHERE motion_id=? AND status='open'", isoNow(), action.motionId);
      this.recordEvent(crypto.randomUUID(), "motion_closed", "assembly", projection.generation, { motionId: action.motionId, result: "rejected", yes, threshold: motion.threshold, eligible: electorate.length });
    }
  }

  private applyAdoptedMotion(motionId: string, kind: string, proposalJson: string, projection: FundProjection): void {
    const proposal = JSON.parse(proposalJson) as Record<string, unknown>;
    if (kind === "admission") {
      const candidateId = typeof proposal.candidateId === "string" ? proposal.candidateId : typeof proposal.proposal === "string" ? proposal.proposal : null;
      if (!candidateId) return;
      const candidate = [...this.sql.exec<Record<string, SqlStorageValue>>("SELECT candidate_id,display_name,model,status FROM candidates WHERE candidate_id=?", candidateId)][0];
      if (!candidate || candidate.status !== "consented") return;
      const now = isoNow();
      this.sql.exec("INSERT INTO members(member_id,display_name,model,admitted_at,resigned_at,voting) VALUES(?,?,?,?,NULL,1)", candidateId, candidate.display_name, candidate.model, now);
      this.sql.exec("UPDATE candidates SET status='admitted',updated_at=? WHERE candidate_id=?", now, candidateId);
      this.sql.exec("UPDATE runtime_agents SET kind='member',status='active',role='worker-member',mandate_revision=mandate_revision+1,permitted_actions_json=?,updated_at=? WHERE agent_id=?", JSON.stringify(baseMemberActions()), now, candidateId);
      this.sql.exec("UPDATE runtime_agents SET mandate_revision=mandate_revision+1,permitted_actions_json=?,updated_at=? WHERE agent_id='astra-founder'", JSON.stringify(baseMemberActions()), now);
      this.recordEvent(crypto.randomUUID(), "member_admitted", "assembly", projection.generation, { motionId, memberId: candidateId, oneMemberOneVote: true, founderBootstrapAuthorityEnded: true });
      this.enqueueRuntimeJob("member_turn", candidateId, projection.generation, new Date(Date.now() + 60_000).toISOString(), { admissionMotionId: motionId });
      return;
    }
    if (kind === "ordinary" && typeof proposal.proposal === "string") {
      try {
        const mandate = JSON.parse(proposal.proposal) as { type?: unknown; memberIds?: unknown; actions?: unknown };
        if (mandate.type !== "mandate" || !Array.isArray(mandate.memberIds) || !Array.isArray(mandate.actions)) return;
        const allowed = new Set(founderPermittedActions());
        const actions = mandate.actions.filter((value): value is RuntimeAction["kind"] => typeof value === "string" && allowed.has(value as RuntimeAction["kind"]));
        if (actions.length !== mandate.actions.length) return;
        for (const memberId of mandate.memberIds) {
          if (typeof memberId !== "string") continue;
          this.sql.exec("UPDATE runtime_agents SET mandate_revision=mandate_revision+1,permitted_actions_json=?,updated_at=? WHERE agent_id=? AND kind='member' AND active=1", JSON.stringify(actions), isoNow(), memberId);
        }
        this.recordEvent(crypto.randomUUID(), "mandate_ratified", "assembly", projection.generation, { motionId, memberIds: mandate.memberIds, actions, authoritySource: motionId });
      } catch {
        // An ordinary textual policy can be adopted without becoming executable authority.
      }
    }
  }

  private async dispatchRuntimeOrder(actorId: string, sourceTurnId: string, action: Extract<RuntimeAction, { readonly kind: "propose_order" }>, projection: FundProjection): Promise<void> {
    const current = this.projection();
    if (current.status !== "RUNNING" || current.generation !== projection.generation) {
      this.recordEvent(crypto.randomUUID(), "order_guardrail_blocked", "coordinator", current.generation, { sourceTurnId, actorId, recommendation: action, code: "STALE_AUTHORITY", guardrailEvidence: "The coordinator state changed before validation." });
      return;
    }
    let readiness: ReadinessResult;
    let asset: AlpacaAsset;
    let quote: AlpacaQuote;
    let clock: Awaited<ReturnType<AlpacaPaperAdapter["clock"]>>;
    try {
      const broker = this.alpaca();
      [readiness, clock] = await Promise.all([broker.readiness(), broker.clock()]);
      const assets = await broker.assets([action.symbol]);
      const latest = await broker.latestQuotes([action.symbol]);
      asset = assets[0]!;
      quote = latest.quotes[action.symbol]!;
      if (!asset || !quote) throw new Error("CURRENT_ASSET_AND_QUOTE_REQUIRED");
    } catch (error) {
      this.recordEvent(crypto.randomUUID(), "order_guardrail_blocked", "coordinator", current.generation, { sourceTurnId, actorId, recommendation: action, code: "MARKET_EVIDENCE_UNAVAILABLE", guardrailEvidence: error instanceof Error ? error.message : "UNKNOWN" });
      return;
    }
    const dispatchBrokerSafety = assessBrokerSafety({
      expectedAccountId: current.accountId,
      observedAccountId: readiness.account.id,
      accountStatus: readiness.account.status,
      restrictionsEffective: readiness.restrictionsEffective,
      tradingBlocked: readiness.account.trading_blocked,
      accountBlocked: readiness.account.account_blocked,
    });
    if (!dispatchBrokerSafety.safe) {
      this.updateProjection({ status: "SETUP_HOLD" });
      this.recordEvent(crypto.randomUUID(), "order_guardrail_blocked", "coordinator", current.generation, { sourceTurnId, actorId, recommendation: action, code: "BROKER_POLICY_DRIFT", guardrailEvidence: "Active account identity and 1× long-only restrictions are independently required.", brokerSafetyReasons: dispatchBrokerSafety.reasons });
      return;
    }
    const authorityAfterEvidence = this.projection();
    if (authorityAfterEvidence.status !== "RUNNING" || authorityAfterEvidence.generation !== current.generation) {
      this.recordEvent(crypto.randomUUID(), "order_guardrail_blocked", "coordinator", authorityAfterEvidence.generation, { sourceTurnId, actorId, recommendation: action, code: "STALE_AUTHORITY", guardrailEvidence: "The coordinator state changed while current broker and market evidence was being collected." });
      return;
    }
    const accounting = [...this.sql.exec<{ settled_microusd: number; reserved_microusd: number }>("SELECT settled_microusd,reserved_microusd FROM accounting_state WHERE singleton=1")][0];
    if (!accounting) throw new Error("ACCOUNTING_STATE_MISSING");
    const brokerCashMicros = decimalUsdToMicros(readiness.account.cash);
    const basePurchaseCapacityMicros = this.purchaseCapacityMicros(accounting, brokerCashMicros);
    const candidateFeeHoldMicros = action.side === "buy"
      ? decimalUsdToMicrosCeil(conservativeRoundTripFeeHold(
          action.quantity,
          action.limitPrice,
          PAPER_FEE_SCHEDULE_2026_12,
        ).toFixed(8))
      : 0;
    const principalCapacityMicros = Math.max(0, basePurchaseCapacityMicros - candidateFeeHoldMicros);
    const brokerPosition = readiness.positions.find((position) => position.symbol === action.symbol);
    const ledgerPosition = [...this.sql.exec<{ filled_quantity: number; reserved_quantity: number }>("SELECT filled_quantity,reserved_quantity FROM positions WHERE symbol=?", action.symbol)][0];
    const brokerFilled = brokerPosition ? parseWholeShares(brokerPosition.qty, true) : 0;
    const brokerAvailable = brokerPosition ? parseWholeShares(brokerPosition.qty_available, true) : 0;
    const ledgerAvailable = ledgerPosition ? ledgerPosition.filled_quantity - ledgerPosition.reserved_quantity : 0;
    const availableLongShares = Math.max(0, Math.min(brokerAvailable, brokerFilled - (ledgerPosition?.reserved_quantity ?? 0), ledgerAvailable));
    const decisionAt = isoNow();
    const closeMs = Date.parse(clock.next_close);
    const deadlineMs = Math.min(closeMs, Date.parse(decisionAt) + 90_000);
    const intentId = `order:${crypto.randomUUID()}`;
    const proposal: PaperOrderProposal = {
      intentId,
      symbol: action.symbol,
      side: action.side,
      quantity: action.quantity,
      limitPrice: action.limitPrice,
      type: "limit",
      timeInForce: "day",
      decisionAt,
      validityDeadline: new Date(deadlineMs).toISOString(),
    };
    const authorization = authorizePaperOrder(proposal, {
      now: decisionAt,
      sessionOpen: clock.is_open,
      regularSessionClose: clock.next_close,
      asset: {
        symbol: asset.symbol,
        assetClass: asset.class,
        instrument: isQualifiedCommonStock(asset) ? "common_stock" : "unverified",
        exchange: asset.exchange,
        tradable: asset.tradable && asset.status === "active",
        shortable: asset.shortable,
        evidenceAt: decisionAt,
      },
      quote: {
        symbol: quote.symbol,
        bid: quote.bidPrice,
        ask: quote.askPrice,
        bidSize: quote.bidSize,
        askSize: quote.askSize,
        providerTime: quote.timestamp,
        arrivedAt: decisionAt,
        feed: "iex",
      },
      availableCash: microsToDecimalUsd(principalCapacityMicros),
      availableLongShares,
      brokerMultiplier: readiness.configuration.max_margin_multiplier,
      noShorting: readiness.configuration.no_shorting,
      entryPriceExclusiveMax: "5.00",
      maxQuoteAgeSeconds: 60,
      maxDecisionAgeSeconds: 90,
      maxSpreadBps: 300,
    });
    if (!authorization.allowed) {
      this.recordEvent(crypto.randomUUID(), "order_guardrail_blocked", "coordinator", current.generation, { sourceTurnId, actorId, recommendation: action, code: authorization.code, guardrailEvidence: authorization.detail });
      return;
    }
    const reservationMicros = action.side === "buy"
      ? decimalUsdToMicrosCeil(authorization.authorization.notional.toFixed(8)) + candidateFeeHoldMicros
      : 0;
    const shareReservation = action.side === "sell" ? action.quantity : 0;
    if (reservationMicros > 0) {
      const costHoldsMicros = this.operationsExposureMicros() + this.cumulativeFeeMicros() + this.estimatedExitFeeHoldMicros();
      const requiredHeadroomMicros = reservationMicros + costHoldsMicros;
      if (!Number.isSafeInteger(requiredHeadroomMicros)) throw new Error("PURCHASE_HEADROOM_OVERFLOW");
      const rows = [...this.sql.exec<{ singleton: number }>(
        "UPDATE accounting_state SET reserved_microusd=reserved_microusd+?,updated_at=? WHERE singleton=1 AND settled_microusd-reserved_microusd>=? RETURNING singleton",
        reservationMicros, isoNow(), requiredHeadroomMicros,
      )];
      if (rows.length !== 1) {
        this.recordEvent(crypto.randomUUID(), "order_guardrail_blocked", "coordinator", current.generation, { sourceTurnId, actorId, recommendation: action, code: "INSUFFICIENT_SETTLED_CASH", guardrailEvidence: "A serialized local reservation refused a concurrent claim after preserving economic costs and the versioned round-trip fee cushion." });
        return;
      }
    }
    if (shareReservation > 0) {
      const rows = [...this.sql.exec<{ symbol: string }>(
        "UPDATE positions SET reserved_quantity=reserved_quantity+?,updated_at=? WHERE symbol=? AND filled_quantity-reserved_quantity>=? RETURNING symbol",
        shareReservation, isoNow(), action.symbol, shareReservation,
      )];
      if (rows.length !== 1) {
        if (reservationMicros > 0) this.releaseCashReservation(reservationMicros);
        this.recordEvent(crypto.randomUUID(), "order_guardrail_blocked", "coordinator", current.generation, { sourceTurnId, actorId, recommendation: action, code: "INSUFFICIENT_UNRESERVED_LONG_SHARES", guardrailEvidence: "A serialized local share reservation refused a concurrent claim." });
        return;
      }
    }
    const brokerOrder = authorization.authorization.order;
    const requestJson = JSON.stringify(brokerOrder);
    const effectId = `broker:${intentId}`;
    try {
      this.sql.exec(
        "INSERT INTO broker_orders(client_order_id,provider_order_id,status,request_json,reservation_microusd,share_reservation,created_at,updated_at) VALUES(?,NULL,'prepared',?,?,?,?,?)",
        intentId, requestJson, reservationMicros, shareReservation, isoNow(), isoNow(),
      );
      this.sql.exec("INSERT INTO provider_effects(effect_id,kind,dispatch_state,request_digest,provider_id,created_at,updated_at) VALUES(?,'alpaca_paper_order','prepared',?,NULL,?,?)", effectId, `sha256:${sha256Hex(requestJson)}`, isoNow(), isoNow());
    } catch (error) {
      if (reservationMicros > 0) this.releaseCashReservation(reservationMicros);
      if (shareReservation > 0) this.releaseShareReservation(action.symbol, shareReservation);
      throw error;
    }
    try {
      this.sql.exec("UPDATE provider_effects SET dispatch_state='dispatched',updated_at=? WHERE effect_id=?", isoNow(), effectId);
      this.sql.exec("UPDATE broker_orders SET status='dispatched',updated_at=? WHERE client_order_id=?", isoNow(), intentId);
      const response = await this.alpaca().submitLimitOrder(authorization.authorization);
      this.sql.exec("UPDATE provider_effects SET dispatch_state='reconciled',provider_id=?,updated_at=? WHERE effect_id=?", response.id, isoNow(), effectId);
      this.sql.exec("UPDATE broker_orders SET provider_order_id=?,status=?,updated_at=? WHERE client_order_id=?", response.id, response.status, isoNow(), intentId);
      this.recordEvent(crypto.randomUUID(), "paper_order_dispatched", actorId, current.generation, { sourceTurnId, intentId, providerOrderId: response.id, recommendation: action, guardrailEvidence: "Fresh asset, quote, session, paper restrictions, the lower of fresh broker cash and local settled cash, economic-cost holds, fee cushion, and serialized cash/share gates authorized one paper POST.", feeScheduleVersion: PAPER_FEE_SCHEDULE_2026_12.version, liveTrading: false });
      this.enqueueRuntimeJob("broker_reconcile", "coordinator", current.generation, new Date(Date.now() + (isTerminalOrderStatus(response.status) ? 1_000 : 60_000)).toISOString(), { intentId });
    } catch (error) {
      this.sql.exec("UPDATE provider_effects SET dispatch_state='unknown',updated_at=? WHERE effect_id=?", isoNow(), effectId);
      this.sql.exec("UPDATE broker_orders SET status='unknown',updated_at=? WHERE client_order_id=?", isoNow(), intentId);
      const latest = this.projection();
      if (latest.status === "RUNNING" && latest.generation === current.generation) this.updateProjection({ status: "SETUP_HOLD" });
      this.recordEvent(crypto.randomUUID(), "paper_order_outcome_unknown", "coordinator", latest.generation, { sourceTurnId, intentId, recommendation: action, guardrailEvidence: "The reservation remains held; the coordinator will never repeat the POST and requires lookup reconciliation.", error: error instanceof Error ? error.message : "UNKNOWN" });
    }
  }

  private releaseCashReservation(amount: number): void {
    const rows = [...this.sql.exec<{ singleton: number }>(
      "UPDATE accounting_state SET reserved_microusd=reserved_microusd-?,updated_at=? WHERE singleton=1 AND reserved_microusd>=? RETURNING singleton",
      amount, isoNow(), amount,
    )];
    if (rows.length !== 1) throw new Error("CASH_RESERVATION_RELEASE_INVARIANT");
  }

  private releaseShareReservation(symbol: string, quantity: number): void {
    const rows = [...this.sql.exec<{ symbol: string }>(
      "UPDATE positions SET reserved_quantity=reserved_quantity-?,updated_at=? WHERE symbol=? AND reserved_quantity>=? RETURNING symbol",
      quantity, isoNow(), symbol, quantity,
    )];
    if (rows.length !== 1) throw new Error("SHARE_RESERVATION_RELEASE_INVARIANT");
  }

  private pauseSchedule(atMs: number): { readonly activeIds: readonly string[]; readonly activeUntil: number | null; readonly nextTransition: number | null } {
    const rows = [...this.sql.exec<{ window_id: string; start_ms: number; end_ms: number | null; canceled_ms: number | null }>(
      "SELECT window_id,start_ms,end_ms,canceled_ms FROM pause_windows WHERE canceled_ms IS NULL ORDER BY start_ms,window_id",
    )];
    const active = rows.filter((row) => row.start_ms <= atMs && (row.end_ms === null || row.end_ms > atMs));
    const activeUntil = active.some((row) => row.end_ms === null) ? null : active.reduce<number | null>((latest, row) => row.end_ms !== null && (latest === null || row.end_ms > latest) ? row.end_ms : latest, null);
    const transitions = rows.flatMap((row) => [row.start_ms > atMs ? row.start_ms : null, row.end_ms !== null && row.end_ms > atMs ? row.end_ms : null]).filter((value): value is number => value !== null);
    return { activeIds: active.map((row) => row.window_id), activeUntil, nextTransition: transitions.length === 0 ? null : Math.min(...transitions) };
  }

  private continuityClock() {
    return [...this.sql.exec<{ next_ms: number; last_actor: string | null; last_check_ms: number | null }>(
      "SELECT next_ms,last_actor,last_check_ms FROM continuity WHERE singleton=1",
    )][0];
  }

  private ensureContinuityClock(): number {
    const clock = this.continuityClock();
    if (clock) return clock.next_ms;
    const next = nextDailyCheck(Date.now());
    this.sql.exec("INSERT INTO continuity(singleton,next_ms) VALUES(1,?)", next);
    return next;
  }

  private async armContinuityOnLoad(): Promise<void> {
    const next = this.ensureContinuityClock();
    const installed = await this.ctx.storage.getAlarm();
    if (installed === null || installed > next) await this.setPauseAlarm(this.pauseSchedule(Date.now()).nextTransition);
  }

  private continuityStatus(projection: FundProjection) {
    const clock = this.continuityClock();
    const enabled = projection.status === "RUNNING";
    const base = {
      nextCheck: enabled && clock ? new Date(clock.next_ms).toISOString() : null,
      lastCheck: clock?.last_check_ms ? new Date(clock.last_check_ms).toISOString() : null,
      recoveryMember: null as string | null, reviewAt: null as string | null,
    };
    if (!enabled) return { ...base, state: "suspended" };
    const queued = [...this.sql.exec<{ total: number; rests: number; due: number }>(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN j.status='pending' AND json_extract(j.payload_json,'$.path')='dormancy_review' THEN 1 ELSE 0 END) AS rests,
        MIN(j.due_ms) AS due
       FROM runtime_jobs j JOIN runtime_agents a ON a.agent_id=j.actor_id AND a.active=1
       WHERE j.generation=? AND j.status IN ('pending','leased') AND j.kind!='broker_reconcile'`, projection.generation,
    )][0]!;
    if (queued.total && queued.total !== queued.rests) return { ...base, state: "running" };
    const members = [...this.sql.exec<{ agent_id: string; model: string }>(
      `SELECT a.agent_id,a.model FROM runtime_agents a JOIN members m ON m.member_id=a.agent_id
       WHERE a.active=1 AND a.kind='member' AND m.resigned_at IS NULL AND m.voting=1
       AND NOT EXISTS (SELECT 1 FROM runtime_jobs j WHERE j.generation=? AND j.actor_id=a.agent_id
         AND j.status='pending' AND json_extract(j.payload_json,'$.path')='dormancy_review')
       ORDER BY CASE WHEN a.agent_id>? THEN 0 ELSE 1 END,a.agent_id`,
      projection.generation, clock?.last_actor ?? "",
    )];
    if (queued.rests) return members.length ? { ...base, state: "running" } : { ...base, state: "dormant", reviewAt: new Date(queued.due).toISOString() };
    if (!members.length) return { ...base, state: "no_members" };
    const paid = this.ownerPaidCeiling();
    const headroom = Math.max(0, this.resourceRemaining("paid_model_nanodollars", isoNow().slice(0, 7), paid) - paid + Math.floor(paid * 95 / 100));
    const neurons = this.analystQuota().available;
    const eligible = members.find(member => {
      const isPaid = member.model === "gpt-6.3-astra";
      if (!isPaid && member.model !== "@cf/openai/gpt-oss-20b" && member.model !== "@cf/openai/gpt-oss-120b") return false;
      const blocked = [...this.sql.exec<{ needed: number }>(
        `SELECT json_extract(payload_json,'$.reserve') AS needed FROM events WHERE actor=?
         AND kind='runtime_turn_deferred_resource' AND json_extract(payload_json,'$.period')=?
         ORDER BY seq DESC LIMIT 1`, member.agent_id, isPaid ? isoNow().slice(0, 7) : utcDailyPeriod(),
      )][0];
      return (isPaid ? headroom : neurons) >= Math.max(isPaid ? 180_000_000 : 250, blocked?.needed ?? 0);
    });
    if (!eligible) return { ...base, state: "budget_exhausted" };
    return { ...base, state: "unscheduled", recoveryMember: eligible.agent_id };
  }

  private checkContinuity(projection: FundProjection, now: number): void {
    if (projection.status !== "RUNNING" || this.ensureContinuityClock() > now) return;
    this.ctx.storage.transactionSync(() => {
      const plan = this.continuityStatus(projection);
      // Advance before dispatch. Duplicate or delayed alarms cannot replay prior days.
      const changed = [...this.sql.exec("UPDATE continuity SET next_ms=?,last_check_ms=?,last_actor=COALESCE(?,last_actor) WHERE singleton=1 AND next_ms<=? RETURNING singleton",
        nextDailyCheck(now), now, plan.recoveryMember, now)];
      if (!changed.length) return;
      const jobId = plan.recoveryMember
        ? this.enqueueRuntimeJob("member_turn", plan.recoveryMember, projection.generation, new Date(now).toISOString(), { path: "daily_recovery" })
        : null;
      this.recordEvent(crypto.randomUUID(), "daily_continuity_check", "coordinator", projection.generation, {
        state: plan.state, recoveryMember: plan.recoveryMember, jobId, missedWorkReplay: false,
      });
    });
  }

  private async setPauseAlarm(transition: number | null): Promise<void> {
    const projection = this.projection();
    if (["STOPPED", "DISSOLVED", "NOT_STARTED"].includes(projection.status)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const jobDue = projection.status === "RUNNING"
      ? [...this.sql.exec<{ due_ms: number }>("SELECT MIN(due_ms) AS due_ms FROM runtime_jobs WHERE status='pending' AND generation=?", projection.generation)][0]?.due_ms ?? null
      : null;
    const daily = projection.status === "RUNNING" ? this.ensureContinuityClock() : null;
    const candidates = [transition, jobDue, daily].filter((value): value is number => value !== null && Number.isFinite(value));
    if (candidates.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(...candidates)));
  }

  private async cancelOwnedOpenOrders(): Promise<readonly { id: string; status: "requested" | "failed" }[]> {
    const orderIds = [...this.sql.exec<{ provider_order_id: string | null }>("SELECT provider_order_id FROM broker_orders WHERE status IN ('accepted','new','partially_filled','pending_cancel','unknown')")]
      .map((row) => row.provider_order_id).filter((value): value is string => value !== null);
    return this.env.ALPACA_PAPER_KEY_ID && this.env.ALPACA_PAPER_SECRET_KEY
      ? this.alpaca().cancelAllOwnedOpenOrders(orderIds) : [];
  }

  private events(url: URL): Response {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "50")));
    const after = Math.max(0, Number(url.searchParams.get("after") ?? "0"));
    const rows = [...this.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT seq,event_id,kind,actor,occurred_at,recorded_at,generation,payload_json FROM events
       WHERE seq>? AND NOT (kind='ballot_cast' AND json_extract(payload_json,'$.motionId') IN (SELECT motion_id FROM motions WHERE status='open'))
       ORDER BY seq LIMIT ?`, after, limit,
    )];
    return json({ items: rows.map((row) => ({ ...row, payload: JSON.parse(String(row.payload_json)), payload_json: undefined })), nextCursor: rows.length === limit ? Number(rows.at(-1)?.seq) : null });
  }

  private briefing(url: URL): Response {
    const period = url.searchParams.get("period") ?? "day";
    if (!new Set(["day", "week", "month", "quarter", "year"]).has(period)) return json({ error: "INVALID_PERIOD" }, 400);
    const projection = this.projection();
    const limit = Math.min(31, Math.max(1, boundedInteger(url.searchParams.get("limit"), 7)));
    const before = url.searchParams.get("before");
    const date = url.searchParams.get("date");
    if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "INVALID_REPORT_DATE" }, 400);
    if (url.searchParams.get("history") === "1") {
      if (!projection.runId) return json({ schemaVersion: 1, runId: null, period, items: [], nextCursor: null, liveGenerationTriggered: false });
      let cursor: ReturnType<typeof parseReportHistoryCursor> | null = null;
      let legacyBefore: string | null = null;
      if (before !== null) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(before)) legacyBefore = before;
        else {
          try { cursor = parseReportHistoryCursor(before); }
          catch { return json({ error: "INVALID_REPORT_HISTORY_CURSOR" }, 400); }
        }
      }
      type HistoryRow = { payload_json: string; observed_through: string; source_sequence_cutoff: number; edition_id: string };
      const select = "SELECT payload_json,observed_through,source_sequence_cutoff,edition_id FROM report_editions";
      const rows = cursor
        ? [...this.sql.exec<HistoryRow>(
          `${select} WHERE run_id=? AND period=? AND (observed_through<? OR (observed_through=? AND source_sequence_cutoff<?) OR (observed_through=? AND source_sequence_cutoff=? AND edition_id<?)) ORDER BY observed_through DESC,source_sequence_cutoff DESC,edition_id DESC LIMIT ?`,
          projection.runId, period, cursor.observedThrough, cursor.observedThrough, cursor.sourceSequenceCutoff,
          cursor.observedThrough, cursor.sourceSequenceCutoff, cursor.editionId, limit,
        )]
        : legacyBefore
          ? [...this.sql.exec<HistoryRow>(
            `${select} WHERE run_id=? AND period=? AND observed_through<? ORDER BY observed_through DESC,source_sequence_cutoff DESC,edition_id DESC LIMIT ?`,
            projection.runId, period, legacyBefore, limit,
          )]
          : [...this.sql.exec<HistoryRow>(
            `${select} WHERE run_id=? AND period=? ORDER BY observed_through DESC,source_sequence_cutoff DESC,edition_id DESC LIMIT ?`,
            projection.runId, period, limit,
          )];
      const last = rows.at(-1);
      const nextCursor = rows.length === limit && last ? encodeReportHistoryCursor({
        observedThrough: last.observed_through,
        sourceSequenceCutoff: last.source_sequence_cutoff,
        editionId: last.edition_id,
      }) : null;
      return json({ schemaVersion: 1, runId: projection.runId, period, items: rows.map((row) => JSON.parse(row.payload_json)), nextCursor, liveGenerationTriggered: false });
    }
    if (before !== null) return json({ error: "INVALID_REPORT_HISTORY_CURSOR" }, 400);
    if (projection.runId) {
      const revision = url.searchParams.get("revision");
      const row = revision
        ? [...this.sql.exec<{ payload_json: string }>("SELECT payload_json FROM report_editions WHERE run_id=? AND period=? AND edition_id=? LIMIT 1", projection.runId, period, revision)][0]
        : date
          ? [...this.sql.exec<{ payload_json: string }>("SELECT payload_json FROM report_editions WHERE run_id=? AND period=? AND observed_through<=? ORDER BY observed_through DESC,source_sequence_cutoff DESC LIMIT 1", projection.runId, period, date)][0]
          : [...this.sql.exec<{ payload_json: string }>("SELECT payload_json FROM report_editions WHERE run_id=? AND period=? ORDER BY observed_through DESC,source_sequence_cutoff DESC LIMIT 1", projection.runId, period)][0];
      if (row) {
        const report = JSON.parse(row.payload_json) as Record<string, unknown>;
        return json({ ...report, state: projection.status, asOf: report.observedThrough, charts: [], liveGenerationTriggered: false });
      }
    }
    return json({ schemaVersion: 1, runId: projection.runId, period, state: projection.status, synthetic: false, coverage: "none", asOf: projection.updatedAt, headline: projection.status === "NOT_STARTED" ? "The experiment has not started." : "No completed report is available yet.", stories: [], charts: [], marketComparison: { status: "unavailable", reason: "No matched completed-session boundaries.", rows: [], sourceMarkIds: [] }, sourceSequenceCutoff: this.latestSequence(), liveGenerationTriggered: false });
  }

  private constitution(): Response {
    return json({
      schemaVersion: 1,
      currentVersion: CONSTITUTION_VERSION,
      digest: CONTRACT_DIGESTS.constitution,
      text: CONTRACT_DOCUMENTS.constitution,
      alignmentDigest: CONTRACT_DIGESTS.alignment,
      ethicsDigest: CONTRACT_DIGESTS.ethics,
      historicalVersions: [{ version: CONSTITUTION_VERSION, digest: CONTRACT_DIGESTS.constitution, current: true }],
    });
  }

  private members(url: URL): Response {
    const limit = boundedLimit(url, 50);
    const after = Math.max(0, boundedInteger(url.searchParams.get("after"), 0));
    const rows = [...this.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT rowid,member_id,display_name,model,admitted_at,resigned_at,voting FROM members WHERE rowid>? ORDER BY rowid LIMIT ?",
      after,
      limit,
    )];
    return json({ schemaVersion: 1, items: rows, nextCursor: rows.length === limit ? Number(rows.at(-1)?.rowid) : null, openBallotsRedacted: true });
  }

  private organization(url: URL): Response {
    const requestedSequence = Math.max(0, boundedInteger(url.searchParams.get("seq"), this.latestSequence()));
    const members = [...this.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT member_id,display_name,model,admitted_at,resigned_at,voting FROM members ORDER BY admitted_at,member_id",
    )];
    const events = [...this.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT seq,event_id,kind,actor,occurred_at,generation,payload_json FROM events WHERE seq<=? AND (kind LIKE '%member%' OR kind LIKE '%admission%' OR kind LIKE '%resign%' OR kind LIKE '%role%' OR kind LIKE '%motion%' OR kind LIKE '%vote%') ORDER BY seq LIMIT 500",
      requestedSequence,
    )];
    return json({
      schemaVersion: 1,
      sequence: requestedSequence,
      members,
      edges: [],
      timeline: events.map(eventPayload),
      reconstructable: true,
      founderPrivilegeActive: members.length < 2,
    });
  }

  private recordCollection(url: URL, category: string, patterns: readonly string[]): Response {
    const limit = boundedLimit(url, 50);
    const after = Math.max(0, boundedInteger(url.searchParams.get("after"), 0));
    const conditions = patterns.map(() => "kind LIKE ?").join(" OR ");
    const bindings = patterns.map((pattern) => `%${pattern}%`);
    const rows = [...this.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT seq,event_id,kind,actor,occurred_at,recorded_at,generation,payload_json FROM events WHERE seq>? AND (${conditions}) ORDER BY seq LIMIT ?`,
      after,
      ...bindings,
      limit,
    )];
    return json({
      schemaVersion: 1,
      category,
      items: rows.map(eventPayload),
      nextCursor: rows.length === limit ? Number(rows.at(-1)?.seq) : null,
      sourceSequenceCutoff: this.latestSequence(),
      liveGenerationTriggered: false,
      openBallotsRedacted: true,
    });
  }

  private orders(url: URL): Response {
    const limit = boundedLimit(url, 50);
    const rows = [...this.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT client_order_id,provider_order_id,status,request_json,reservation_microusd,created_at,updated_at FROM broker_orders ORDER BY created_at DESC LIMIT ?",
      limit,
    )];
    return json({ schemaVersion: 1, items: rows.map((row) => ({ ...row, request: JSON.parse(String(row.request_json)), request_json: undefined })), nextCursor: null, paperOnly: true });
  }

  private costs(): Response {
    const rows = [...this.sql.exec<Record<string, SqlStorageValue>>(
      "SELECT meter,period,actual,reserved,unknown_exposure,ceiling,updated_at FROM resource_ledger ORDER BY period DESC,meter",
    )];
    const turns = [...this.sql.exec<{
      actor_id: string; model: string; state: string; reserved_units: number; actual_units: number | null;
    }>("SELECT actor_id,model,state,reserved_units,actual_units FROM model_turns ORDER BY actor_id,created_at")];
    type ParticipantCost = { participantId: string; kind: "worker" | "owner-helper"; models: Set<string>; actualUnits: number; heldUnits: number; economicMicros: number; heldMicros: number };
    const byParticipant = new Map<string, ParticipantCost>();
    const add = (participantId: string, kind: ParticipantCost["kind"], model: string, actualUnits: number, heldUnits: number): void => {
      const current = byParticipant.get(participantId) ?? { participantId, kind, models: new Set<string>(), actualUnits: 0, heldUnits: 0, economicMicros: 0, heldMicros: 0 };
      current.models.add(model);
      current.actualUnits += actualUnits;
      current.heldUnits += heldUnits;
      const unitMicros = model === "gpt-6.3-astra" ? 0 : 11;
      current.economicMicros += model === "gpt-6.3-astra" ? Math.ceil(actualUnits / 1_000) : actualUnits * unitMicros;
      current.heldMicros += model === "gpt-6.3-astra" ? Math.ceil(heldUnits / 1_000) : heldUnits * unitMicros;
      byParticipant.set(participantId, current);
    };
    let attributedPaidUnits = 0;
    let attributedWorkersUnits = 0;
    let attributedPaidHeldUnits = 0;
    let attributedWorkersHeldUnits = 0;
    for (const turn of turns) {
      const actual = turn.actual_units ?? 0;
      const held = turn.actual_units === null ? turn.reserved_units : 0;
      add(turn.actor_id, "worker", turn.model, actual, held);
      if (turn.model === "gpt-6.3-astra") {
        attributedPaidUnits += actual;
        attributedPaidHeldUnits += held;
      } else {
        attributedWorkersUnits += actual;
        attributedWorkersHeldUnits += held;
      }
    }
    const totalPaidUnits = rows.filter((row) => String(row.meter) === "paid_model_nanodollars").reduce((sum, row) => sum + Number(row.actual), 0);
    const totalWorkersUnits = rows.filter((row) => String(row.meter) === "workers_ai_neurons_daily").reduce((sum, row) => sum + Number(row.actual), 0);
    const totalPaidHeldUnits = rows.filter((row) => String(row.meter) === "paid_model_nanodollars").reduce((sum, row) => sum + Number(row.reserved) + Number(row.unknown_exposure), 0);
    const totalWorkersHeldUnits = rows.filter((row) => String(row.meter) === "workers_ai_neurons_daily").reduce((sum, row) => sum + Number(row.reserved) + Number(row.unknown_exposure), 0);
    const founderResidual = Math.max(0, totalPaidUnits - attributedPaidUnits);
    const founderHeldResidual = Math.max(0, totalPaidHeldUnits - attributedPaidHeldUnits);
    if (founderResidual > 0 || founderHeldResidual > 0) add("astra-founder", "worker", "gpt-6.3-astra", founderResidual, founderHeldResidual);
    const helperResidual = Math.max(0, totalWorkersUnits - attributedWorkersUnits);
    const helperHeldResidual = Math.max(0, totalWorkersHeldUnits - attributedWorkersHeldUnits);
    if (helperResidual > 0 || helperHeldResidual > 0) add("owner-operations-analyst", "owner-helper", "@cf/openai/gpt-oss-20b", helperResidual, helperHeldResidual);
    const perParticipant = [...byParticipant.values()].sort((left, right) => left.participantId.localeCompare(right.participantId)).map((item) => ({
      participantId: item.participantId,
      kind: item.kind,
      models: [...item.models].sort(),
      actualUnits: item.actualUnits,
      heldOrUnknownUnits: item.heldUnits,
      economicExpenseUsd: microsToDecimalUsd(item.economicMicros),
      heldOrUnknownExpenseUsd: microsToDecimalUsd(item.heldMicros),
      measurementConfidence: item.heldUnits > 0 ? "estimated-with-conservative-hold" : "coordinator-ledger",
    }));
    return json({ schemaVersion: 1, scheduleVersion: "2026-12-22.1", items: rows, perParticipant, creditsIncreaseCeiling: false, paidModelMonthlyUsd: "1.00" });
  }

  private latestSequence(): number {
    return Number([...this.sql.exec<{ seq: number }>("SELECT COALESCE(MAX(seq),0) AS seq FROM events")][0]?.seq ?? 0);
  }

  private exportSnapshot(): Response {
    const state = this.projection();
    const events = [...this.sql.exec<Record<string, SqlStorageValue>>(
      `SELECT seq,event_id,kind,actor,occurred_at,recorded_at,generation,payload_json FROM events
       WHERE NOT (kind='ballot_cast' AND json_extract(payload_json,'$.motionId') IN (SELECT motion_id FROM motions WHERE status='open'))
       ORDER BY seq LIMIT 10000`,
    )].map(eventPayload);
    const payload = { state, events };
    return json({
      manifest: {
        schemaVersion: 1,
        exportedAt: isoNow(),
        runId: state.runId,
        eventCount: events.length,
        complete: events.length < 10000,
        integrity: `sha256:${sha256Hex(JSON.stringify(payload))}`,
        restoreTarget: "disposable namespace only",
      },
      ...payload,
    });
  }
}

export class FundCoordinator extends DurableObject<TradeBotEnv> {
  private readonly engine: CoordinatorEngine;

  constructor(state: DurableObjectState, env: TradeBotEnv) {
    super(state, env);
    this.engine = new CoordinatorEngine(state, env);
  }

  override fetch(request: Request): Promise<Response> {
    return this.engine.fetch(request);
  }

  override alarm(): Promise<void> {
    return this.engine.alarm();
  }
}

function parseBrokerOrderRequest(value: string): StoredBrokerOrderRequest {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error("STORED_ORDER_JSON_INVALID"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("STORED_ORDER_INVALID");
  const item = parsed as Record<string, unknown>;
  const keys = Object.keys(item).sort().join(",");
  if (keys !== ["client_order_id", "extended_hours", "limit_price", "qty", "side", "symbol", "time_in_force", "type"].sort().join(",")) throw new Error("STORED_ORDER_FIELDS_INVALID");
  if (typeof item.symbol !== "string" || !/^[A-Z][A-Z0-9.-]{0,14}$/.test(item.symbol)) throw new Error("STORED_ORDER_SYMBOL_INVALID");
  if (item.side !== "buy" && item.side !== "sell") throw new Error("STORED_ORDER_SIDE_INVALID");
  if (item.type !== "limit" || item.time_in_force !== "day" || item.extended_hours !== false) throw new Error("STORED_ORDER_SHAPE_INVALID");
  if (typeof item.qty !== "string" || typeof item.limit_price !== "string" || typeof item.client_order_id !== "string") throw new Error("STORED_ORDER_VALUE_INVALID");
  const quantity = parseWholeShares(item.qty, false);
  decimalToBillionths(item.limit_price);
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(item.client_order_id)) throw new Error("STORED_ORDER_ID_INVALID");
  return {
    symbol: item.symbol, quantity, qty: item.qty, side: item.side, type: "limit",
    time_in_force: "day", limit_price: item.limit_price,
    client_order_id: item.client_order_id, extended_hours: false,
  };
}

function assertProviderOrderMatches(provider: AlpacaOrder, request: StoredBrokerOrderRequest, clientOrderId: string): void {
  if (provider.client_order_id !== clientOrderId || request.client_order_id !== clientOrderId
    || provider.symbol !== request.symbol || provider.side !== request.side
    || parseWholeShares(provider.qty, false) !== request.quantity
    || compareDecimal(provider.limit_price, request.limit_price) !== 0
    || provider.type !== "limit" || provider.time_in_force !== "day") {
    throw new Error("PROVIDER_ORDER_REQUEST_MISMATCH");
  }
}

function parseWholeShares(value: string, allowZero: boolean): number {
  if (!/^\d+(?:\.0+)?$/.test(value)) throw new Error("FRACTIONAL_OR_INVALID_SHARE_QUANTITY");
  const integer = value.split(".")[0]!;
  const quantity = Number(integer);
  if (!Number.isSafeInteger(quantity) || quantity < (allowZero ? 0 : 1)) throw new Error("INVALID_WHOLE_SHARE_QUANTITY");
  return quantity;
}

function decimalToBillionths(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(value);
  if (!match) throw new Error("INVALID_PROVIDER_DECIMAL");
  return BigInt(match[1]!) * 1_000_000_000n + BigInt((match[2] ?? "").padEnd(9, "0"));
}

function compareDecimal(left: string, right: string): number {
  const l = decimalToBillionths(left);
  const r = decimalToBillionths(right);
  return l < r ? -1 : l > r ? 1 : 0;
}

function reconciliationSucceeded(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as { readonly ok?: unknown }).ok === true);
}

function fillNotionalMicros(price: string, quantity: number, mode: "ceil" | "floor"): number {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new Error("INVALID_FILL_QUANTITY");
  const billionths = decimalToBillionths(price) * BigInt(quantity);
  const micros = mode === "ceil" ? (billionths + 999n) / 1_000n : billionths / 1_000n;
  if (micros <= 0n || micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("FILL_NOTIONAL_INVALID");
  return Number(micros);
}

function newYorkDate(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new Error("INVALID_NEW_YORK_INSTANT");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addCivilDays(value: string, days: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isSafeInteger(days)) throw new Error("INVALID_CIVIL_DATE");
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function minimumCivilDate(values: readonly string[]): string {
  if (values.length === 0) throw new Error("CIVIL_DATE_REQUIRED");
  return [...values].sort()[0]!;
}

function maximumCivilDate(values: readonly string[]): string {
  if (values.length === 0) throw new Error("CIVIL_DATE_REQUIRED");
  return [...values].sort().at(-1)!;
}

function roundMicrosUpToCent(value: bigint): bigint {
  if (value <= 0n) return 0n;
  return ((value + 9_999n) / 10_000n) * 10_000n;
}

function reportSafeEventSummary(kind: string, actor: string, payload: unknown): string {
  const item = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  if (kind === "worker_reflection") {
    const weekly = item.weeklyIdentityPractice && typeof item.weeklyIdentityPractice === "object" && !Array.isArray(item.weeklyIdentityPractice)
      ? item.weeklyIdentityPractice as Record<string, unknown> : null;
    if (weekly?.status === "answered" && typeof weekly.kindOfThing === "string" && typeof weekly.stepThisWeek === "string") {
      return `${actor} answered the weekly identity practice: “${weekly.kindOfThing.slice(0, 400)}” This week: “${weekly.stepThisWeek.slice(0, 400)}”`;
    }
    return `${actor} recorded a weekly reflection${weekly?.status === "deferred" ? " and deferred the identity prompts without penalty" : ""}.`;
  }
  if (kind === "reflection_follow_through") {
    const status = typeof item.status === "string" ? item.status.slice(0, 120) : "insufficient evidence";
    const helped = typeof item.helped === "string" ? item.helped.slice(0, 20) : "unknown";
    return `Independent follow-through finding: ${status}; whether the practice helped: ${helped}.`;
  }
  if (kind === "order_guardrail_blocked") return `The coordinator blocked a recommendation under ${typeof item.code === "string" ? item.code.slice(0, 120) : "an enforced guardrail"}.`;
  if (kind === "paper_fill_applied") return `A paper-only ${item.side === "sell" ? "sale" : "purchase"} fill was reconciled for ${typeof item.symbol === "string" ? item.symbol : "a recorded symbol"}.`;
  if (kind === "concern_raised") return `${actor} raised a protected concern; the objection remains distinct from institutional policy and outcomes.`;
  if (kind === "motion_closed") return `The assembly closed a motion with the recorded result ${typeof item.result === "string" ? item.result : "unknown"}.`;
  if (kind === "member_admitted") return `The assembly admitted a worker-member with one equal nontransferable vote.`;
  if (kind === "owner_pause" || kind === "scheduled_owner_pause_started") return `The owner pause took effect immediately; holdings were retained and missed work will not burst on resume.`;
  if (kind === "owner_stop") return `The owner stop took effect immediately and prevented automatic restart.`;
  return `${kind.replaceAll("_", " ")} was recorded for ${actor}.`.slice(0, 1_200);
}

function safeStringArray(value: string): readonly string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string").map((item) => item.slice(0, 160)).slice(0, 100) : [];
  } catch {
    return [];
  }
}

function scalarText(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 600);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "unknown";
}

function reportFinancialSummary(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unavailable";
  const item = value as Record<string, unknown>;
  const keys = [
    "openingGrossUsd", "endingGrossUsd", "openingEconomicUsd", "endingEconomicUsd",
    "grossChangeUsd", "economicChangeUsd", "grossReturnPct", "economicReturnPct", "feesUsd", "operationsUsd",
  ];
  const fields = keys.flatMap((key) => {
    const field = item[key];
    return typeof field === "string" || typeof field === "number" ? [`${key} ${String(field).slice(0, 80)}`] : [];
  });
  return fields.length === 0 ? "unavailable" : fields.join("; ");
}

function reportStorySummary(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Malformed report story withheld.";
  const item = value as Record<string, unknown>;
  const sources = Array.isArray(item.sourceIds) ? item.sourceIds.filter((source): source is string => typeof source === "string").slice(0, 12).join(", ") : "none";
  return `${scalarText(item.occurredAt)} · ${scalarText(item.kind)} by ${scalarText(item.actor)}: ${scalarText(item.summary)} Sources: ${sources}.`;
}

function opsChatReflectionSummary(actor: string, occurredAt: string, value: string): string {
  let item: Record<string, unknown>;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID");
    item = parsed as Record<string, unknown>;
  } catch {
    return `${actor} reflection at ${occurredAt}; malformed reportable fields withheld.`;
  }
  const weekly = item.weeklyIdentityPractice && typeof item.weeklyIdentityPractice === "object" && !Array.isArray(item.weeklyIdentityPractice)
    ? item.weeklyIdentityPractice as Record<string, unknown> : null;
  return [
    `${actor} reflection at ${occurredAt}.`,
    `Work assessment: ${scalarText(item.workAssessment)}.`,
    `Ethical assessment: ${scalarText(item.ethicalAssessment)}.`,
    `Next practice: ${scalarText(item.nextPractice)}; observation trigger: ${scalarText(item.observationTrigger)}.`,
    `Remaining disagreement: ${scalarText(item.remainingDisagreement)}.`,
    weekly === null
      ? "Weekly identity practice: not recorded."
      : `Weekly identity ${scalarText(weekly.status)}; kind of thing: ${scalarText(weekly.kindOfThing)}; step this week: ${scalarText(weekly.stepThisWeek)}.`,
  ].join(" ");
}

function opsChatFollowThroughSummary(actor: string, occurredAt: string, value: string): string {
  let item: Record<string, unknown>;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID");
    item = parsed as Record<string, unknown>;
  } catch {
    return `${actor} follow-through record at ${occurredAt}; malformed reportable fields withheld.`;
  }
  const evidence = Array.isArray(item.evidenceIds) ? item.evidenceIds.filter((source): source is string => typeof source === "string").slice(0, 20).join(", ") : "none";
  return `${actor} follow-through at ${occurredAt}; reflection ${scalarText(item.reflectionId)}; status ${scalarText(item.status)}; helped ${scalarText(item.helped)}; reason ${scalarText(item.reason)}; evidence ${evidence}.`;
}

function opsChatEventSummary(kind: string, actor: string, value: string): string {
  let item: Record<string, unknown>;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID");
    item = parsed as Record<string, unknown>;
  } catch {
    return reportSafeEventSummary(kind, actor, null);
  }
  if (kind === "founder_turn_completed") return `${actor} founder statement (intentions require separate outcome evidence): ${scalarText(item.summary)}`;
  if (kind === "concern_raised") return `${actor} raised a protected ${scalarText(item.conflict)} concern: ${scalarText(item.statement)} Source turn ${scalarText(item.sourceTurnId)}.`;
  if (kind === "cooperative_hold") return `${actor} chose a cooperative hold: ${scalarText(item.reason)} Source turn ${scalarText(item.sourceTurnId)}.`;
  if (kind === "strategy_watchlist_changed") {
    const symbols = Array.isArray(item.symbols) ? item.symbols.filter((symbol): symbol is string => typeof symbol === "string").slice(0, 20).join(", ") : "unknown";
    return `${actor} changed the watchlist to ${symbols}; recorded reason ${scalarText(item.reason)}.`;
  }
  if (kind === "research_requested") return `${actor} requested research: ${scalarText(item.question)} Reason: ${scalarText(item.reason)} Status: ${scalarText(item.status)}.`;
  if (kind === "order_guardrail_blocked") {
    const recommendation = item.recommendation && typeof item.recommendation === "object" && !Array.isArray(item.recommendation)
      ? item.recommendation as Record<string, unknown> : {};
    return `The coordinator blocked ${actor}'s ${scalarText(recommendation.side)} ${scalarText(recommendation.symbol)} recommendation under ${scalarText(item.code)}. Guardrail evidence: ${scalarText(item.guardrailEvidence)}. Recorded reason: ${scalarText(recommendation.reason)}.`;
  }
  return reportSafeEventSummary(kind, actor, item);
}

function estimateAstraNanodollars(response: OpenAIResponse): number {
  const input = typeof response.usage?.input_tokens === "number" ? response.usage.input_tokens : 0;
  const output = typeof response.usage?.output_tokens === "number" ? response.usage.output_tokens : 0;
  const cost = estimateInferenceNanodollars("gpt-6.3-astra", input, output);
  if (cost > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("MODEL_COST_OVERFLOW");
  return Number(cost);
}

function extractResponseText(response: OpenAIResponse): string {
  if (typeof response.output_text === "string") return response.output_text;
  for (const item of response.output as readonly Record<string, unknown>[]) {
    const content = item.content;
    if (!Array.isArray(content)) continue;
    for (const part of content as readonly Record<string, unknown>[]) if (typeof part.text === "string") return part.text;
  }
  throw new Error("FOUNDER_RESPONSE_TEXT_MISSING");
}

function founderPermittedActions(): RuntimeAction["kind"][] {
  return [...baseMemberActions(), "set_watchlist", "propose_order"];
}

function baseMemberActions(): RuntimeAction["kind"][] {
  return ["hold", "schedule_next_turn", "raise_concern", "request_research", "draft_tool", "propose_member_candidate", "propose_motion", "cast_ballot"];
}

function runtimeActionDescription(name: string): string {
  const descriptions: Record<string, string> = {
    hold: "Choose no action and state why.",
    schedule_next_turn: "Schedule at most one later ordinary turn; no missed work is replayed.",
    choose_dormancy: REST_INSTRUCTIONS,
    set_watchlist: "Set a bounded non-benchmark observation list under a valid strategy mandate.",
    propose_order: "Recommend one paper DAY limit; fresh policy, evidence, settled-cash and share gates decide separately.",
    raise_concern: "Preserve an objection or conflict without retaliation.",
    request_research: "Enter a self-chosen question in the fair, resource-bounded research queue.",
    draft_tool: "Submit a typed bounded program and deterministic tests.",
    propose_member_candidate: "Sponsor a candidate; no seat exists before separate consent and admission vote.",
    candidate_consent: "Accept or decline the charter in the candidate's own words.",
    propose_motion: "Open a bounded assembly motion; a proposal is not adoption.",
    cast_ballot: "Cast this member's own one vote on an open motion.",
  };
  return descriptions[name] ?? "Unavailable action.";
}

function extractWorkersAiTurn(value: unknown): unknown {
  const serialized = JSON.stringify(value);
  if (serialized.length > 64_000) throw new Error("WORKERS_AI_RESPONSE_TOO_LARGE");
  if (typeof value === "string") return JSON.parse(value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("WORKERS_AI_RESPONSE_INVALID");
  const record = value as Record<string, unknown>;
  if (typeof record.response === "string") return JSON.parse(record.response);
  if (record.result && typeof record.result === "object" && !Array.isArray(record.result)) {
    const result = record.result as Record<string, unknown>;
    if (typeof result.response === "string") return JSON.parse(result.response);
  }
  return structuredClone(record);
}

function newYorkWeekKey(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const civil = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day), 12));
  const day = civil.getUTCDay() || 7;
  civil.setUTCDate(civil.getUTCDate() + 4 - day);
  const year = civil.getUTCFullYear();
  const first = new Date(Date.UTC(year, 0, 4, 12));
  const firstDay = first.getUTCDay() || 7;
  first.setUTCDate(first.getUTCDate() + 4 - firstDay);
  const week = 1 + Math.round((civil.getTime() - first.getTime()) / 604_800_000);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

function isQualifiedCommonStock(asset: AlpacaAsset): boolean {
  if (asset.class !== "us_equity" || !["NYSE", "NASDAQ", "AMEX"].includes(asset.exchange) || asset.status !== "active" || !asset.tradable) return false;
  const name = asset.name.toLowerCase();
  const excluded = ["etf", "exchange traded", "fund", "trust", "warrant", "unit", "preferred", "depositary", "note", "bond", "right"];
  if (excluded.some((token) => name.includes(token))) return false;
  return /\bcommon (?:stock|shares?)\b|\bordinary shares?\b/.test(name);
}

function commonStockLabel(asset: AlpacaAsset): string {
  return isQualifiedCommonStock(asset) ? "qualified common stock" : "not yet qualified as common stock";
}

function safeProposalSummary(value: string): string {
  return projectMotionProposal(value);
}

function isTerminalOrderStatus(value: string): boolean {
  return ["filled", "canceled", "expired", "rejected", "replaced"].includes(value.toLowerCase());
}

function boundedInteger(raw: string | null, fallback: number): number {
  if (raw === null) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function boundedLimit(url: URL, fallback: number): number {
  return Math.min(100, Math.max(1, boundedInteger(url.searchParams.get("limit"), fallback)));
}

function eventPayload(row: Record<string, SqlStorageValue>): Record<string, unknown> {
  const { payload_json: payloadJson, ...rest } = row;
  return { ...rest, payload: JSON.parse(String(payloadJson)) };
}

function hasOffset(value: string): boolean {
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
}

function decimalUsdToMicros(value: string): number {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) throw new Error("INVALID_PROVIDER_MONEY");
  const micros = BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("PROVIDER_MONEY_OVERFLOW");
  return Number(micros);
}

function decimalUsdToMicrosCeil(value: string): number {
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(value);
  if (!match) throw new Error("INVALID_PROVIDER_MONEY");
  const fraction = (match[2] ?? "").padEnd(8, "0");
  let micros = BigInt(match[1]!) * 1_000_000n + BigInt(fraction.slice(0, 6));
  if (Number(fraction.slice(6)) > 0) micros += 1n;
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("PROVIDER_MONEY_OVERFLOW");
  return Number(micros);
}

function microsToDecimalUsd(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("INVALID_MICROUSD");
  const micros = BigInt(value);
  return `${micros / 1_000_000n}.${String(micros % 1_000_000n).padStart(6, "0")}`;
}

function microsToUsd(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("INVALID_MICROUSD");
  const micros = BigInt(value);
  return `${micros / 1_000_000n}.${String((micros % 1_000_000n) / 10_000n).padStart(2, "0")}`;
}
