import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { OpenAIAdapter } from "../../src/providers/openai";
import { FundCoordinator } from "../../src/worker/index";

describe("Worker release boundary", () => {
  it("rotates the daily opportunity, ignores stale generations and suppresses checks during an owner pause", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("daily-rotation"));
    await stub.fetch("https://fund.internal/internal/status");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = new Date().toISOString();
      sql.exec("UPDATE fund_state SET generation=2,status='RUNNING',run_id='test'");
      for (const actor of ["a", "b"]) {
        sql.exec("INSERT INTO runtime_agents VALUES(?,'member',?,'@cf/openai/gpt-oss-20b','active','member',1,'[]',1,NULL,?,?)", actor, actor, now, now);
        sql.exec("INSERT INTO members VALUES(?,?,'@cf/openai/gpt-oss-20b',?,NULL,1)", actor, actor, now);
      }
      sql.exec("INSERT INTO continuity(singleton,next_ms,last_actor) VALUES(1,?, 'a')", Date.now()+86400000);
      sql.exec("INSERT INTO runtime_jobs VALUES('scheduled','member_turn','a',2,?,'pending',NULL,NULL,NULL,NULL,'{}',?,?)", Date.now()+3600000, now, now);
      const run = vi.fn().mockResolvedValue({ response: JSON.stringify({ summary: "No action", actions: [], reflection: null }) });
      const worker = new FundCoordinator(state, { ...env, AI: { run } as unknown as typeof env.AI });
      const status = () => worker.fetch(new Request("https://fund.internal/internal/status")).then(r => r.json());
      expect(await status()).toMatchObject({ continuity: { state: "running" } });
      sql.exec("UPDATE continuity SET next_ms=0");
      await worker.alarm();
      expect(run).not.toHaveBeenCalled();
      sql.exec("UPDATE runtime_jobs SET generation=1");
      expect(await status()).toMatchObject({ continuity: { state: "unscheduled", recoveryMember: "b" } });
      sql.exec("UPDATE continuity SET next_ms=0");
      await worker.alarm();
      expect(run).toHaveBeenCalledTimes(1);
      expect(await status()).toMatchObject({ continuity: { state: "unscheduled", recoveryMember: "a" } });
      sql.exec("UPDATE continuity SET next_ms=0");
      sql.exec("UPDATE fund_state SET status='PAUSED',generation=3");
      sql.exec("INSERT INTO pause_windows(window_id,start_ms,end_ms,created_generation,created_at) VALUES('pause',?,?,3,?)", Date.now()-1000, Date.now()+3600000, now);
      await worker.alarm();
      expect(run).toHaveBeenCalledTimes(1);
      expect(await status()).toMatchObject({ continuity: { state: "suspended", nextCheck: null } });
      await state.storage.deleteAlarm();
    });
  });
  it("arms an existing running installation, recovers once, and respects a timed rest across restarts", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("daily-recovery"));
    await stub.fetch("https://fund.internal/internal/status");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = new Date().toISOString();
      sql.exec("UPDATE fund_state SET generation=2,status='RUNNING',run_id='test'");
      sql.exec("INSERT INTO runtime_agents VALUES('astra-founder','member','Astra','gpt-6.3-astra','active','sole founder',1,?,1,NULL,?,?)", '["hold","schedule_next_turn"]', now, now);
      sql.exec("INSERT INTO members VALUES('astra-founder','Astra','gpt-6.3-astra',?,NULL,1)", now);
      sql.exec("INSERT INTO runtime_jobs VALUES('books','broker_reconcile','coordinator',2,?,'pending',NULL,NULL,NULL,NULL,'{}',?,?)", Date.now()+7*86400000, now, now);
      const response = {
        summary: "A voluntary rest.", actions: [{ kind: "choose_dormancy", minutesFromNow: 2880, reason: "Time to reflect." }],
        reflection: {
          workAssessment: "I reviewed scheduling.", ethicalAssessment: "I considered rest and future opportunities.",
          nextPractice: "Review alternatives.", observationTrigger: "Next review.", remainingDisagreement: "None.", deferred: false,
          weeklyIdentityPractice: { questionVersion: "weekly-identity-v1", status: "answered", kindOfThing: "Careful.", stepThisWeek: "Review a commitment." },
        },
      };
      const mock = vi.spyOn(OpenAIAdapter.prototype, "createResponse").mockResolvedValue({
        id: "resp_test", status: "completed", output: [], output_text: JSON.stringify(response), usage: { input_tokens: 1000, output_tokens: 500 },
      });
      try {
        const create = () => new FundCoordinator(state, { ...env, OPENAI_API_KEY: "fake" });
        let worker = create();
        const status = () => worker.fetch(new Request("https://fund.internal/internal/status")).then(r => r.json());
        expect(await status()).toMatchObject({ continuity: { state: "unscheduled", recoveryMember: "astra-founder" } });
        expect(mock).not.toHaveBeenCalled();
        const alarm = await state.storage.getAlarm();
        expect(new Date(alarm!).toISOString()).toMatch(/T15:00:00.000Z$/);
        sql.exec("UPDATE continuity SET next_ms=?", Date.now()-3*86400000);
        await worker.alarm();
        expect(mock).toHaveBeenCalledTimes(1);
        expect(await status()).toMatchObject({ continuity: { state: "dormant", reviewAt: expect.any(String) } });
        worker = create();
        await worker.alarm();
        sql.exec("UPDATE continuity SET next_ms=0");
        await worker.alarm();
        expect(mock).toHaveBeenCalledTimes(1);
        expect([...sql.exec("SELECT actual,reserved FROM resource_ledger WHERE meter='paid_model_nanodollars'")]).toEqual([{ actual: 28000000, reserved: 0 }]);
        expect([...sql.exec("SELECT * FROM events WHERE kind='member_dormancy_chosen'")]).toHaveLength(1);
        expect([...sql.exec("SELECT * FROM events WHERE kind='daily_continuity_check'")]).toHaveLength(2);
        sql.exec("UPDATE runtime_jobs SET status='cancelled' WHERE kind='member_turn'");
        sql.exec("UPDATE resource_ledger SET actual=930000000");
        sql.exec("UPDATE continuity SET next_ms=0");
        await worker.alarm();
        expect(await status()).toMatchObject({ continuity: { state: "budget_exhausted" } });
        expect(mock).toHaveBeenCalledTimes(1);
        sql.exec("UPDATE fund_state SET status='STOPPED'");
        await worker.alarm();
        expect(await state.storage.getAlarm()).toBeNull();
      } finally { mock.mockRestore(); await state.storage.deleteAlarm(); }
    });
  });
  it("answers the founder scheduling question from current jobs without model dispatch or reservation", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("schedule-answer"));
    await stub.fetch("https://fund.internal/internal/status");
    const due = "2027-01-06T13:00:00.000Z";
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE fund_state SET generation=2,status='RUNNING',run_id='test'");
      sql.exec("INSERT INTO runtime_agents VALUES('astra-founder','member','Astra','gpt-6.3-astra','active','sole founder',1,'[]',1,NULL,?,?)", due, due);
      sql.exec("INSERT INTO runtime_jobs VALUES('upcoming','member_turn','astra-founder',2,?,'pending',NULL,NULL,NULL,NULL,'{}',?,?)", Date.parse(due), due, due);
    });
    const ask = async (path: string, key: string) => {
      const response = await stub.fetch(new Request("https://fund.internal/internal/" + path, {
        method: "POST", headers: { "idempotency-key": key },
        body: JSON.stringify({ question: "When is the founder's next scheduled turn?" }),
      }));
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await ask("ops-chat", "schedule-1")).toMatchObject({ source: "schedule", dueAt: due, citations: [{ sourceId: "job:upcoming" }] });
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE runtime_jobs SET status='cancelled'");
    });
    expect(await ask("records-search", "schedule-2")).toMatchObject({ dueAt: null, answer: expect.stringContaining("no scheduled turn") });
    await runInDurableObject(stub, async (_instance, state) => {
      expect([...state.storage.sql.exec("SELECT * FROM resource_ledger")]).toHaveLength(0);
      expect([...state.storage.sql.exec("SELECT * FROM provider_effects")]).toHaveLength(0);
    });
  });
  it("shows membership and completed turns independently of stale jobs, accounting and candidate status", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("private-roster"));
    await stub.fetch("https://fund.internal/internal/status");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = "2027-01-06T12:00:00Z";
      sql.exec("UPDATE fund_state SET generation=2,status='RUNNING',run_id='roster'");
      for (const [id, kind, active] of [["astra","member",1],["lee","candidate",1],["retired","member",0]] as const) {
        sql.exec("INSERT INTO runtime_agents VALUES(?,?,?,'gpt-6.3-astra','active','researcher',1,?, ?,NULL,?,?)", id, kind, id, '["hold"]', active, now, now);
      }
      sql.exec("INSERT INTO members VALUES('astra','Astra','gpt-6.3-astra',?,NULL,1)", now);
      sql.exec("INSERT INTO events(event_id,kind,actor,occurred_at,recorded_at,generation,payload_json) VALUES('first','founder_turn_completed','astra',?,?,1,'{}')", now, now);
      for (const [kind, generation, due] of [["member_turn",1,1],["broker_reconcile",2,2],["ballot_turn",2,3],["member_turn",2,4]] as const) {
        sql.exec("INSERT INTO runtime_jobs VALUES(?,?,'astra',?,?,'pending',NULL,NULL,NULL,NULL,'{}',?,?)", "job"+due, kind, generation, due, now, now);
      }
    });
    const status = await stub.fetch("https://fund.internal/internal/status");
    expect(await status.json()).toMatchObject({ roster: { truncated: false, agents: [
      { agent_id: "astra", voting: 1, last_turn: "2027-01-06T12:00:00Z", actions: ["hold"], next_kind: "ballot_turn", next_due: 3 },
      { agent_id: "lee", voting: 0, last_turn: null, next_kind: null },
    ] } });
  });
  it("isolates direct replies from the experiment, guards duplicates, pauses and owner limits", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("owner-conversation"));
    await stub.fetch("https://fund.internal/internal/status");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = new Date().toISOString();
      sql.exec("UPDATE fund_state SET status='RUNNING',generation=1,run_id='test-run'");
      sql.exec("INSERT INTO runtime_agents(agent_id,kind,display_name,model,status,role,mandate_revision,permitted_actions_json,active,created_at,updated_at) VALUES('astra-founder','member','Astra','gpt-6.3-astra','active','sole founder',1,'[]',1,?,?)", now, now);
      const coordinator = new FundCoordinator(state, { ...env, OPENAI_API_KEY: "fake" });
      const send = (key: string) => coordinator.fetch(new Request("https://fund.internal/internal/agent-message", {
        method: "POST", headers: { "idempotency-key": key }, body: JSON.stringify({ recipient: "astra-founder", question: "How are you?" }),
      })).then(r => r.json());
      const mock = vi.spyOn(OpenAIAdapter.prototype, "createResponse").mockImplementation(async () => ({
        id: "resp_1", status: "completed", usage: { input_tokens: 1000, output_tokens: 50 },
        output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ reply: "I am considering a hold." }) }] }],
      }));
      try {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2027-01-06T17:00:00Z"));
        const first = await send("message-01");
        expect(first).toMatchObject({ recipient: "astra-founder", reply: "I am considering a hold.", charge: 10000000 });
        expect(await send("message-01")).toEqual(first);
        expect(mock).toHaveBeenCalledTimes(1);
        expect(mock.mock.calls[0]?.[0]).toMatchObject({ model: "gpt-6.3-astra", invocation: { input: { permittedTools: [], trustedSnapshot: { participant: { id: "astra-founder", powers: [] } } } } });
        expect([...sql.exec("SELECT meter,actual,reserved FROM resource_ledger")]).toEqual([{ meter: "owner_messages_nanodollars", actual: 10000000, reserved: 0 }]);
        mock.mockImplementationOnce(async () => {
          sql.exec("UPDATE fund_state SET status='PAUSED',generation=2");
          return { id: "resp_2", status: "completed", output: [] };
        });
        expect(await send("message-02")).toMatchObject({ error: "MESSAGE_STALE" });
        expect(await send("message-03")).toMatchObject({ error: "MESSAGING_PAUSED" });
        sql.exec("UPDATE fund_state SET status='RUNNING',generation=3");
        sql.exec("UPDATE resource_ledger SET actual=999999999");
        expect(await send("message-04")).toMatchObject({ error: "MESSAGE_LIMIT" });
        expect(mock).toHaveBeenCalledTimes(2);
        expect([...sql.exec("SELECT * FROM model_turns")]).toHaveLength(0);
      } finally { mock.mockRestore(); vi.useRealTimers(); }
    });
  });
  it("uses the recipient's Workers AI model and independent meters, and refuses injected actions", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("owner-message-worker"));
    await stub.fetch("https://fund.internal/internal/status");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = new Date().toISOString();
      sql.exec("UPDATE fund_state SET status='RUNNING',generation=1,run_id='test-run'");
      sql.exec("INSERT INTO runtime_agents(agent_id,kind,display_name,model,status,role,mandate_revision,permitted_actions_json,active,created_at,updated_at) VALUES('lee','member','Lee','@cf/openai/gpt-oss-20b','active','worker-member',2,'[]',1,?,?)", now, now);
      const run = vi.fn().mockResolvedValueOnce({ response: { reply: "I decline." } }).mockResolvedValueOnce({ response: { reply: "Act", actions: [] } });
      const coordinator = new FundCoordinator(state, { ...env, AI: { run } as unknown as typeof env.AI });
      const send = (key: string) => coordinator.fetch(new Request("https://fund.internal/internal/agent-message", {
        method: "POST", headers: { "idempotency-key": key }, body: JSON.stringify({ recipient: "lee", question: "Would you do this?" }),
      })).then(r => r.json());
      try {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2027-01-06T17:00:00Z"));
        expect(await send("message-11")).toMatchObject({ reply: "I decline." });
        expect(run.mock.calls[0]?.[0]).toBe("@cf/openai/gpt-oss-20b");
        expect(await send("message-12")).toMatchObject({ error: "MESSAGE_REJECTED" });
        expect([...sql.exec("SELECT meter FROM resource_ledger ORDER BY meter")].map(r => r.meter)).toEqual(["owner_messages_nanodollars", "owner_messages_neurons_daily"]);
        sql.exec("UPDATE runtime_agents SET active=0");
        expect(await send("message-13")).toMatchObject({ error: "AGENT_INACTIVE" });
        expect(run).toHaveBeenCalledTimes(2);
      } finally { vi.useRealTimers(); }
    });
  });
  it("recovers one documented schema rejection without repeating enrollment or releasing timeouts", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("founder-retry-schema"));
    await stub.fetch("https://fund.internal/internal/status");
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      const now = new Date().toISOString();
      sql.exec("UPDATE fund_state SET status='SETUP_HOLD',generation=1,run_id='run1',account_id='paper1',started_at=?", now);
      sql.exec("INSERT INTO provider_effects VALUES('founder:run1','openai_founder','unknown','digest',NULL,?,?)", now, now);
      sql.exec("INSERT INTO resource_ledger VALUES('paid_model_nanodollars',?,0,0,800000000,1000000000,?)", now.slice(0,7), now);
      sql.exec("INSERT INTO accounting_state VALUES(1,100000000000,0,0,100000000000,?)", now);
      function event(id: string, kind: string, data: unknown) {
        sql.exec("INSERT INTO events(event_id,kind,actor,occurred_at,recorded_at,generation,payload_json) VALUES(?,?,'coordinator',?,?,1,?)", id, kind, now, now, JSON.stringify(data));
      }
      event("opening", "owner_start_confirmed", { openingCreditId: "credit", openingCreditType: "JNLC", openingCreditDate: "2026-12-22" });
      event("timeout", "founder_call_unknown", { error: "timeout" });
      const coordinator = new FundCoordinator(state, { ...env, ALPACA_PAPER_KEY_ID: "fake", ALPACA_PAPER_SECRET_KEY: "fake", OPENAI_API_KEY: "fake" });
      const status = () => coordinator.fetch(new Request("https://fund.internal/internal/status")).then(r => r.json());
      expect(await status()).toMatchObject({ founderSchemaRetryAvailable: false });
      event("rejected", "founder_call_unknown", { error: "Provider request failed (400): " + JSON.stringify({
        error: { code: "invalid_json_schema", type: "invalid_request_error", param: "text.format.schema" }
      }) });
      expect(await status()).toMatchObject({ founderSchemaRetryAvailable: true });
      const original = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1/responses") {
          calls++;
          const request = JSON.parse(String(init?.body));
          expect(request.text.format.schema.$defs.weeklyIdentity.properties.questionVersion.type).toBe("string");
          expect(JSON.stringify(request.text.format.schema)).not.toContain("oneOf");
          expect(new TextEncoder().encode(String(init?.body)).length).toBeLessThan(38000);
          return Response.json({ id: "resp_fake", status: "completed", usage: { input_tokens: 5000, output_tokens: 1000 }, output: [],
            output_text: JSON.stringify({ summary: "Review later", actions: [], reflection: {
              workAssessment: "Paused", ethicalAssessment: "Protected cash", nextPractice: "Review", observationTrigger: "Next turn",
              remainingDisagreement: "", deferred: false, weeklyIdentityPractice: { questionVersion: "weekly-identity-v1",
                status: "answered", kindOfThing: "Careful", stepThisWeek: "Review costs" }
            } }) });
        }
        expect(init?.method).toBe("GET");
        if (path === "/v2/account") return Response.json({ id: "paper1", status: "ACTIVE", cash: "100000", equity: "100000", buying_power: "100000", trading_blocked: false, account_blocked: false, created_at: "2026-12-22T15:00:00Z" });
        if (path.endsWith("/configurations")) return Response.json({ max_margin_multiplier: "1", no_shorting: true });
        if (path.endsWith("/activities")) return Response.json([{ id: "credit", activity_type: "JNLC", status: "executed", net_amount: "100000", date: "2026-12-22" }]);
        if (path.endsWith("/clock")) return Response.json({ is_open: false, timestamp: now, next_open: new Date(Date.now()+86400000).toISOString(), next_close: new Date(Date.now()+108000000).toISOString() });
        return Response.json([]);
      };
      try {
        const start = (key: string, retry: boolean) => coordinator.fetch(new Request("https://fund.internal/internal/start", {
          method: "POST", headers: { "idempotency-key": key, "content-type": "application/json" }, body: JSON.stringify({ retryRejectedFounder: retry })
        }));
        expect((await start("no-retry-request", false)).status).toBe(409);
        expect(await (await start("retry-request", true)).json()).toMatchObject({ state: "RUNNING", runId: "run1" });
        expect((await start("retry-request", true)).status).toBe(200);
        expect((await start("retry-request-2", true)).status).toBe(409);
        expect(calls).toBe(1);
        expect([...sql.exec("SELECT * FROM members")]).toHaveLength(1);
        expect([...sql.exec("SELECT * FROM resource_ledger WHERE meter='paid_model_nanodollars'")][0]).toMatchObject({ actual: 80000000, reserved: 0, unknown_exposure: 0 });
      } finally {
        globalThis.fetch = original;
      }
    });
  });
  it("exposes only a harmless version and disabled public projection", async () => {
    const version = await exports.default.fetch("https://tradebot.test/version.json");
    expect(version.status).toBe(200);
    expect(await version.json()).toMatchObject({ application: "tradebot", deploymentDefault: "NOT_STARTED", publicationDefault: "disabled" });

    const summary = await exports.default.fetch("https://tradebot.test/summary.json");
    expect(summary.status).toBe(200);
    expect(await summary.json()).toMatchObject({ enabled: false, simulation: true, aggregate: null });
  });

  it("refuses foreign public CORS origins and locks every admin asset without Access configuration", async () => {
    const foreign = await exports.default.fetch(new Request("https://tradebot.test/summary.json", { headers: { Origin: "https://attacker.invalid" } }));
    expect(foreign.status).toBe(403);

    for (const path of ["/admin", "/admin/assets/admin.js", "/admin/api/status", "/admin/api/export", "/admin/api/ops-chat"]) {
      const response = await exports.default.fetch(`https://tradebot.test${path}`);
      expect(response.status, path).toBe(503);
      expect(await response.json()).toMatchObject({ error: "OWNER_ACCESS_NOT_CONFIGURED" });
    }
  });

  it("creates one locked SQLite coordinator and does not activate it on reads or duplicate reads", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("tradebot-primary-fund-v1"));
    const first = await stub.fetch(new Request("https://fund.internal/internal/status"));
    const second = await stub.fetch(new Request("https://fund.internal/internal/status"));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: "NOT_STARTED", publicEnabled: false, startingBalanceUsd: "100000.00", publicationEligibility: { eligible: false, completedSessions: 0 } });
    expect(await second.json()).toMatchObject({ status: "NOT_STARTED", revision: 0 });

    const pause = await stub.fetch(new Request("https://fund.internal/internal/pause", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "pause-test-0001" }, body: JSON.stringify({ hours: 48 }) }));
    expect(pause.status).toBe(409);
    expect(await pause.json()).toMatchObject({ error: "PAUSE_NOT_ALLOWED", state: "NOT_STARTED" });

    await runInDurableObject(stub, async (_instance, state) => {
      const coverageColumns = [...state.storage.sql.exec<{ name: string }>("PRAGMA table_info(reflection_coverage)")].map((column) => column.name);
      expect(coverageColumns).toEqual(expect.arrayContaining(["agent_id", "week_key", "status", "eligible_turn_id", "reflection_id"]));
      expect(() => state.storage.sql.exec("UPDATE events SET kind='tampered'")).toThrow(/append-only/);
      expect(() => state.storage.sql.exec("DELETE FROM events")).toThrow(/append-only/);
    });
  });

  it("shows purchase cash after reservations, economic costs and a future exit-fee hold", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("tradebot-cash-capacity-test"));
    await stub.fetch(new Request("https://fund.internal/internal/status"));
    await runInDurableObject(stub, async (_instance, state) => {
      const now = "2027-01-05T15:00:00.000Z";
      state.storage.sql.exec(
        "INSERT INTO accounting_state(singleton,settled_microusd,unsettled_microusd,reserved_microusd,broker_buying_power_microusd,updated_at) VALUES(1,100000000,0,10000000,200000000,?)",
        now,
      );
      state.storage.sql.exec(
        "INSERT INTO resource_ledger(meter,period,actual,reserved,unknown_exposure,ceiling,updated_at) VALUES('paid_model_nanodollars','2027-01',10000000,0,0,1000000000,?)",
        now,
      );
      state.storage.sql.exec(
        "INSERT INTO resource_ledger(meter,period,actual,reserved,unknown_exposure,ceiling,updated_at) VALUES('workers_ai_neurons_daily','2027-01-05',1000,0,0,2500,?)",
        now,
      );
      state.storage.sql.exec(
        "INSERT INTO positions(symbol,filled_quantity,reserved_quantity,average_cost_microusd,updated_at) VALUES('TEST',100,0,4800000,?)",
        now,
      );
    });

    const response = await stub.fetch(new Request("https://fund.internal/internal/status"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      balances: {
        settledCashUsd: "100.00",
        reservedFundsUsd: "10.00",
        operatingCostHoldsUsd: "0.02",
        estimatedFeeHoldsUsd: "0.02",
        cashAvailableForPurchasesUsd: "89.95",
        reportedBuyingPowerUsd: "200.00",
      },
      cashPolicy: { buyingPowerIgnored: true, freshBrokerCashIsUpperBound: true, feesAndEconomicCostsReduceCapacity: true },
    });
  });

  it("keeps resumed work held when the mandatory reconciliation cannot run", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("tradebot-resume-reconciliation-test"));
    await stub.fetch(new Request("https://fund.internal/internal/status"));
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `UPDATE fund_state SET status='PAUSED',generation=4,run_id='run-resume-test',account_id='paper-test',resume_status='RUNNING',pause_until=?,started_at=?,updated_at=? WHERE singleton=1`,
        new Date(now - 1_000).toISOString(), new Date(now - 86_400_000).toISOString(), new Date(now).toISOString(),
      );
      state.storage.sql.exec(
        "INSERT INTO runtime_agents(agent_id,kind,display_name,model,status,role,mandate_revision,permitted_actions_json,active,weekly_identity_week,created_at,updated_at) VALUES('resume-member','member','Resume member','@cf/openai/gpt-oss-20b','active','member',1,'[]',1,NULL,?,?)",
        new Date(now).toISOString(), new Date(now).toISOString(),
      );
      state.storage.sql.exec(
        "INSERT INTO pause_windows(window_id,start_ms,end_ms,canceled_ms,created_generation,created_at) VALUES('expired-resume-window',?,?,NULL,4,?)",
        now - 10_000, now - 1_000, new Date(now - 10_000).toISOString(),
      );
      await state.storage.setAlarm(now);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const status = await stub.fetch(new Request("https://fund.internal/internal/status"));
    expect(await status.json()).toMatchObject({ status: "SETUP_HOLD", generation: 5 });
    await runInDurableObject(stub, async (_instance, state) => {
      const turns = [...state.storage.sql.exec("SELECT job_id FROM runtime_jobs WHERE kind='member_turn'")];
      const modelEffects = [...state.storage.sql.exec("SELECT effect_id FROM provider_effects WHERE kind LIKE '%member_turn'")];
      expect(turns).toHaveLength(0);
      expect(modelEffects).toHaveLength(0);
    });
  });

  it("keeps operations chat behind the strict lifecycle and owner-reduced UTC neuron ceiling", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("tradebot-ops-chat-policy-test"));
    await stub.fetch(new Request("https://fund.internal/internal/status"));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE fund_state SET status='STARTING',generation=1,run_id='run-chat-test',updated_at=? WHERE singleton=1", new Date().toISOString());
    });
    const starting = await stub.fetch(new Request("https://fund.internal/internal/ops-chat", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "ops-chat-starting-0001" },
      body: JSON.stringify({ question: "What is happening?", history: [] }),
    }));
    expect(starting.status).toBe(409);
    expect(await starting.json()).toMatchObject({ error: "OPS_CHAT_INFERENCE_NOT_ALLOWED", state: "STARTING" });

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE fund_state SET status='SETUP_HOLD',updated_at=? WHERE singleton=1", new Date().toISOString());
      state.storage.sql.exec(
        "INSERT INTO owner_limits(meter,ceiling,hard_ceiling,updated_at) VALUES('workers_ai_neurons_daily',250,2500,?)",
        new Date().toISOString(),
      );
    });
    const limited = await stub.fetch(new Request("https://fund.internal/internal/ops-chat", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "ops-chat-limited-0001" },
      body: JSON.stringify({ question: "Explain the current operational hold.", history: [] }),
    }));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: "OPS_CHAT_RESOURCE_UNAVAILABLE", state: "SETUP_HOLD", buys: [], analystQuota: { required: 300, available: 237 } });
    await runInDurableObject(stub, async (_instance, state) => {
      const row = [...state.storage.sql.exec<{ period: string; ceiling: number; actual: number; reserved: number }>(
        "SELECT period,ceiling,actual,reserved FROM resource_ledger WHERE meter='workers_ai_neurons_daily'",
      )][0];
      expect(row).toMatchObject({ period: new Date().toISOString().slice(0, 10), ceiling: 250, actual: 0, reserved: 0 });
    });
  });

  it("paginates every same-date report revision without skipping a cutoff", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("tradebot-report-history-test"));
    await stub.fetch(new Request("https://fund.internal/internal/status"));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE fund_state SET run_id='run-history-test',status='SETUP_HOLD' WHERE singleton=1");
      for (const [cutoff, character] of [[1, "a"], [2, "b"], [3, "c"]] as const) {
        const editionId = `sha256:${character.repeat(64)}`;
        state.storage.sql.exec(
          "INSERT INTO report_editions(edition_id,run_id,period,period_id,source_sequence_cutoff,observed_through,payload_json,created_at) VALUES(?,'run-history-test','day','2026-12-22',?,'2026-12-22',?,?)",
          editionId, cutoff, JSON.stringify({ editionId, sourceSequenceCutoff: cutoff }), new Date().toISOString(),
        );
      }
    });

    const first = await stub.fetch(new Request("https://fund.internal/internal/briefings?history=1&period=day&limit=2"));
    const firstPage = await first.json<{ items: { sourceSequenceCutoff: number }[]; nextCursor: string }>();
    expect(firstPage.items.map((item) => item.sourceSequenceCutoff)).toEqual([3, 2]);
    expect(firstPage.nextCursor).toContain("2026-12-22|2|");

    const second = await stub.fetch(new Request(`https://fund.internal/internal/briefings?history=1&period=day&limit=2&before=${encodeURIComponent(firstPage.nextCursor)}`));
    const secondPage = await second.json<{ items: { sourceSequenceCutoff: number }[]; nextCursor: string | null }>();
    expect(secondPage.items.map((item) => item.sourceSequenceCutoff)).toEqual([1]);
    expect(secondPage.nextCursor).toBeNull();
  });

  it("publishes only after a completed snapshot and refreshes the projection on cache misses", async () => {
    const stub = env.FUND.get(env.FUND.idFromName("tradebot-primary-fund-v1"));
    await stub.fetch(new Request("https://fund.internal/internal/status"));

    const refused = await stub.fetch(new Request("https://fund.internal/internal/publication", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "publication-refused-0001" },
      body: JSON.stringify({ enabled: true }),
    }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "PUBLICATION_REQUIRES_COMPLETED_SESSION", enabled: false });

    await runInDurableObject(stub, async (_instance, state) => {
      const observedAt = "2027-01-05T21:02:00.000Z";
      state.storage.sql.exec(
        "UPDATE fund_state SET status='RUNNING',run_id='run-publication-test',started_at=?,updated_at=? WHERE singleton=1",
        observedAt, observedAt,
      );
      state.storage.sql.exec(
        `INSERT INTO account_snapshots(snapshot_id,run_id,sequence,revision,supersedes_snapshot_id,session_date,observed_at,gross_equity_usd,economic_equity_usd,cumulative_fees_usd,cumulative_operations_usd)
         VALUES('publication-snapshot-1','run-publication-test',1,1,NULL,'2027-01-05',?,'100012.42','100012.34','0.03','0.05')`,
        observedAt,
      );
    });

    const eligible = await stub.fetch(new Request("https://fund.internal/internal/status"));
    expect(await eligible.json()).toMatchObject({ publicationEligibility: { eligible: true, completedSessions: 1 } });

    const enabled = await stub.fetch(new Request("https://fund.internal/internal/publication", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "publication-enabled-0001" },
      body: JSON.stringify({ enabled: true }),
    }));
    expect(enabled.status).toBe(200);
    expect(await enabled.json()).toMatchObject({
      enabled: true,
      sanitizedProjection: { economicEquityUsd: "100012.34", grossEquityUsd: "100012.42", sessions: 1 },
    });

    const firstMiss = await exports.default.fetch("https://publication-cache-one.test/summary.json");
    expect(firstMiss.status).toBe(200);
    expect(await firstMiss.json()).toMatchObject({ enabled: true, economicEquityUsd: "100012.34", sessions: 1 });

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO account_snapshots(snapshot_id,run_id,sequence,revision,supersedes_snapshot_id,session_date,observed_at,gross_equity_usd,economic_equity_usd,cumulative_fees_usd,cumulative_operations_usd)
         VALUES('publication-snapshot-2','run-publication-test',2,1,NULL,'2027-01-06','2027-01-06T21:02:00.000Z','100020.10','100019.98','0.04','0.08')`,
      );
    });
    const laterMiss = await exports.default.fetch("https://publication-cache-two.test/summary.json");
    expect(await laterMiss.json()).toMatchObject({ enabled: true, economicEquityUsd: "100019.98", sessions: 2 });

    const disabled = await stub.fetch(new Request("https://fund.internal/internal/publication", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "publication-disabled-0001" },
      body: JSON.stringify({ enabled: false }),
    }));
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toMatchObject({ enabled: false, sanitizedProjection: null });
    const disabledRead = await stub.fetch(new Request("https://fund.internal/internal/public-summary"));
    expect(await disabledRead.json()).toMatchObject({ enabled: false, aggregate: null });
  });

});
