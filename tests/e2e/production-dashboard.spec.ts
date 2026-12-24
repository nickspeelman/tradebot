import { expect, test } from "@playwright/test";

const report = {
  schemaVersion: 1,
  runId: "run-dashboard-test",
  period: "day",
  periodId: "2027-01-06",
  synthetic: false,
  coverage: "complete",
  periodStart: "2027-01-05",
  periodEnd: "2027-01-06",
  observedThrough: "2027-01-06",
  matchedStart: "2027-01-05",
  matchedEnd: "2027-01-06",
  headline: "Economic equity gained $19.98 after recorded costs.",
  financial: {
    openingGrossUsd: "100000.00", endingGrossUsd: "100020.10", grossChangeUsd: "20.10",
    openingEconomicUsd: "100000.00", endingEconomicUsd: "100019.98", economicChangeUsd: "19.98",
    economicReturnPct: "0.0200", feesUsd: "0.04", operationsUsd: "0.08",
  },
  stories: [],
  marketComparison: {
    status: "available",
    method: "Matched completed-session, split-adjusted IEX price returns; dividends excluded.",
    matchedStart: "2027-01-05",
    matchedEnd: "2027-01-06",
    rows: [
      { reference: "cash", returnPct: "0.0000", endingUsd: "100000.00", leadUsd: "19.98", leadPp: "0.0200" },
      { reference: "SPY", returnPct: "0.0100", endingUsd: "100010.00", leadUsd: "9.98", leadPp: "0.0100" },
      { reference: "IWM", returnPct: "-0.0100", endingUsd: "99990.00", leadUsd: "29.98", leadPp: "0.0300" },
      { reference: "QQQ", returnPct: "0.0150", endingUsd: "100015.00", leadUsd: "4.98", leadPp: "0.0050" },
      { reference: "DIA", returnPct: "0.0050", endingUsd: "100005.00", leadUsd: "14.98", leadPp: "0.0150" },
    ],
    sourceMarkIds: ["mark-cash", "mark-spy", "mark-iwm", "mark-qqq", "mark-dia"],
  },
  identityPractice: {
    weekKey: "2027-W01",
    activeAgentCount: 2,
    counts: { answered: 1, deferred: 0, unavailable: 0, no_eligible_turn: 1 },
    agents: [
      { agentId: "astra-founder", status: "answered", kindOfThing: "A candid and careful collaborator.", stepThisWeek: "Check one commitment against the ledger.", reason: "Recorded on an eligible turn.", reflectionId: "reflection-1", followThrough: null },
      { agentId: "weaver", status: "no_eligible_turn", kindOfThing: null, stepThisWeek: null, reason: "No eligible funded ordinary turn.", reflectionId: null, followThrough: null },
    ],
  },
  sourceSequenceCutoff: 12,
  sourceIds: ["snapshot-1", "snapshot-2"],
  editionId: `sha256:${"a".repeat(64)}`,
};

test("opening current and older daily editions reveals a focused report and keeps the exact revision on refresh", async ({ page }) => {
  const older = { ...report, editionId: "sha256:" + "b".repeat(64), observedThrough: "2027-01-05", headline: "Earlier saved edition", financial: null, marketComparison: { status: "unavailable" }, stories: [{ kind: "decision", summary: "The team deferred a purchase." }] };
  const writes: string[] = [];
  await page.route("**/admin/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET") writes.push(request.method());
    if (url.pathname === "/admin/") {
      const original = await route.fetch();
      return route.fulfill({ response: original, body: (await original.text()).replace('data-mode="offline-demo"', 'data-mode="production"'), contentType: "text/html" });
    }
    if (url.pathname === "/admin/api/status") return route.fulfill({ json: { schemaVersion: 1, status: "RUNNING", runId: report.runId } });
    if (url.pathname === "/admin/api/costs") return route.fulfill({ json: { perParticipant: [] } });
    if (url.pathname === "/admin/api/briefings/history") return route.fulfill({ json: { items: [report, older] } });
    if (url.pathname === "/admin/api/briefings") return route.fulfill({ json: url.searchParams.has("date") ? { coverage: "none" } : url.searchParams.get("revision") === older.editionId ? older : report });
    return route.continue();
  });
  await page.goto("/admin/#report-history");
  const header = page.locator("#briefing");
  await page.getByRole("button", { name: "Open this edition" }).first().click();
  await expect(header).toBeFocused();
  await expect(header).toBeInViewport();
  await expect(header).toContainText("Open edition · Day report · 2027-01-06");
  await expect(page.locator(".edition-summary")).toContainText("Closing equity");
  await page.screenshot({ path: test.info().outputPath("edition.png") });
  await page.getByRole("link", { name: "Back to report history" }).click();
  await page.getByRole("button", { name: "Open this edition" }).click();
  await expect(header).toContainText(older.headline);
  await expect(page.locator(".edition-summary")).toContainText("The team deferred a purchase.");
  expect(new URL(page.url()).searchParams.get("revision")).toBe(older.editionId);
  await page.reload();
  await expect(header).toContainText(older.headline);
  await page.locator("#history-date-day").fill("2001-01-01");
  await page.getByRole("button", { name: "Jump", exact: true }).click();
  await expect(page.locator("#report-history [role=alert]")).toBeVisible();
  await expect(header).toContainText(older.headline);
  expect(writes).toEqual([]);
});

test("fresh installation shows setup even when all report endpoints are unavailable", async ({ page }) => {
  const reads: string[] = [];
  await page.route("**/admin/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/admin/") {
      const response = await route.fetch();
      return route.fulfill({ response, body: (await response.text()).replace('data-mode="offline-demo"', 'data-mode="production"') });
    }
    if (!path.startsWith("/admin/api/")) return route.continue();
    reads.push(route.request().method() + " " + path);
    if (path !== "/admin/api/status") return route.fulfill({ status: 503 });
    return route.fulfill({ json: {
      schemaVersion: 1, status: "NOT_STARTED", runId: null, revision: 0, generation: 0,
      startingBalanceUsd: "100000.00", publication: "disabled", updatedAt: "2026-12-23T15:14:24.329Z",
      providerReadiness: { access: true, alpacaPaper: false, openai: false },
      balances: { settledCashUsd: null, cashAvailableForPurchasesUsd: null, reportedBuyingPowerUsd: null }
    } });
  });
  await page.goto("/admin/");
  await expect(page.getByRole("heading", { name: "The experiment has not started." })).toBeVisible();
  await expect(page.getByText("Missing", { exact: true })).toHaveCount(2);
  await expect(page.getByText("Configured", { exact: true })).toBeVisible();
  expect(reads).toEqual(["GET /admin/api/status"]);
});

test("only an explicit owner click requests recovery for a rejected founder schema", async ({ page }) => {
  const posts: unknown[] = [];
  await page.route("**/admin/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/admin/") {
      const response = await route.fetch();
      return route.fulfill({ response, body: (await response.text()).replace('data-mode="offline-demo"', 'data-mode="production"') });
    }
    if (path === "/admin/api/status") return route.fulfill({ json: {
      schemaVersion: 1, status: "SETUP_HOLD", runId: "held", founderSchemaRetryAvailable: true,
      providerReadiness: { openai: true, access: true, alpacaPaper: true }
    } });
    if (path === "/admin/api/start") {
      posts.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: "OPENING_ACCOUNT_CHANGED" } });
    }
    return route.continue();
  });
  await page.goto("/admin/");
  const retry = page.getByRole("button", { name: "Retry founder once" });
  await expect(retry).toBeVisible();
  expect(posts).toEqual([]);
  await retry.click();
  await expect(retry).toBeDisabled();
  await expect(page.locator("#control-status")).toContainText("OPENING_ACCOUNT_CHANGED");
  expect(posts).toEqual([{ retryRejectedFounder: true }]);
});

test("an unverified activity blocks Start even with proposed restrictions", async ({ page }) => {
  let clean = false;
  await page.route("**/admin/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/admin/") {
      const response = await route.fetch();
      return route.fulfill({ response, body: (await response.text()).replace('data-mode="offline-demo"', 'data-mode="production"') });
    }
    if (path === "/admin/api/status") return route.fulfill({ json: {
      schemaVersion: 1, status: "NOT_STARTED", runId: null, providerReadiness: { openai: true, access: true, alpacaPaper: true }
    } });
    if (path === "/admin/api/readiness") return route.fulfill({ json: {
      ready: false, cleanOpeningAccount: clean, positions: 0, openOrders: 0, recentActivities: 1,
      openingChecks: { activity: [{ type: "JNLC", amount: "100000", executed: true, matchesOpeningCredit: clean,
        issue: clean ? null : "activity date differs from account creation" }] },
      proposedConfigurationPatch: { max_margin_multiplier: "1", no_shorting: true }
    } });
    if (path === "/admin/api/start") return route.fulfill({ status: 409, json: { error: "OPENING_ACCOUNT_CHANGED" } });
    return route.continue();
  });
  await page.goto("/admin/");
  await page.getByRole("button", { name: "Check readiness", exact: true }).click();
  await expect(page.locator("#control-status")).toContainText("Start blocked");
  await expect(page.locator("#control-status")).toContainText("JNLC");
  await expect(page.locator("#control-status")).toContainText("activity date differs from account creation");
  await expect(page.locator('[data-action="start"]')).toHaveCount(0);
  clean = true;
  await page.getByRole("button", { name: "Recheck readiness" }).click();
  await page.getByRole("button", { name: "Apply restrictions and Start" }).click();
  await expect(page.locator("#control-status")).toContainText("OPENING_ACCOUNT_CHANGED");
  await expect(page.locator('[data-action="start"]')).toBeDisabled();
});

test("production reads render chart, report history, participant costs and weekly identity coverage", async ({ page }) => {
  const mutationRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") mutationRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  await page.route("**/admin/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/admin/" && request.method() === "GET") {
      const original = await route.fetch();
      const body = (await original.text()).replace('data-mode="offline-demo"', 'data-mode="production"');
      return route.fulfill({ response: original, body, contentType: "text/html" });
    }
    if (url.pathname === "/admin/api/status") return route.fulfill({ json: {
      schemaVersion: 1, status: "RUNNING", revision: 3, generation: 1, runId: "run-dashboard-test",
      continuity: { state: "running", nextCheck: "2027-01-07T15:00:00Z" },
      roster: { asOf: "2027-01-06T21:02:00Z", agents: [
        { agent_id: "astra-founder", display_name: "Astra", model: "gpt-6.3-astra", role: "Founder", kind: "member", voting: 1, admitted_at: "2027-01-01T13:00:00Z", last_turn: "2027-01-06T16:00:00Z", next_kind: "member_turn", next_due: Date.parse("2027-01-07T16:00:00Z"), mandate_revision: 2, actions: ["hold", "schedule_next_turn"] },
        { agent_id: "lee", display_name: "Lee", model: "@cf/openai/gpt-oss-20b", role: "Researcher", kind: "candidate", voting: 0, created_at: "2027-01-06T13:00:00Z", mandate_revision: 1, actions: [] },
      ] },
      messaging: { month: "2027-01", remaining: 1000000000, agents: [
        { agent_id: "astra-founder", display_name: "Astra", model: "gpt-6.3-astra", role: "Founder" },
        { agent_id: "lee", display_name: "Lee", model: "@cf/openai/gpt-oss-20b", role: "Researcher" },
      ] },
      updatedAt: "2027-01-06T21:02:00.000Z", startingBalanceUsd: "100000.00", publication: "disabled",
      publicationEligibility: { eligible: true, completedSessions: 2, reason: "RECONCILED_COMPLETED_SESSION_AVAILABLE" },
      balances: { settledCashUsd: "99950.00", unsettledSaleProceedsUsd: "20.00", reservedFundsUsd: "10.00", operatingCostHoldsUsd: "0.02", estimatedFeeHoldsUsd: "0.03", cashAvailableForPurchasesUsd: "99939.95", reportedBuyingPowerUsd: "199900.00" },
      providerReadiness: { alpacaPaper: true, openai: true, access: true },
    } });
    if (url.pathname === "/admin/api/briefings/history") return route.fulfill({ json: { schemaVersion: 1, runId: "run-dashboard-test", period: "day", items: [report], nextCursor: null, liveGenerationTriggered: false } });
    if (url.pathname === "/admin/api/briefings") return route.fulfill({ json: report });
    if (url.pathname === "/admin/api/costs") return route.fulfill({ json: {
      schemaVersion: 1, scheduleVersion: "2026-12-22.1", items: [], creditsIncreaseCeiling: false, paidModelMonthlyUsd: "1.00",
      perParticipant: [{ participantId: "astra-founder", kind: "worker", models: ["gpt-6.3-astra"], actualUnits: 12000000, heldOrUnknownUnits: 0, economicExpenseUsd: "12.000000", heldOrUnknownExpenseUsd: "0.000000", measurementConfidence: "coordinator-ledger" }],
    } });
    return route.continue();
  });

  await page.goto("/admin/");
  await expect(page.getByRole("img", { name: /Day returns/ })).toBeVisible();
  await expect(page.getByRole("table", { name: /Day comparison/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /S&P 500 \(SPY\)/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Report history" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open this edition" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Per-participant model expense" })).toBeVisible();
  await expect(page.getByRole("row", { name: /astra-founder/ })).toBeVisible();
  await expect(page.getByText("1 of 2 active agents answered", { exact: false })).toBeVisible();
  await expect(page.getByText("What kind of thing do I want to be?", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Publish delayed aggregate" })).toBeEnabled();
  await expect(page.getByText("$0.02", { exact: true })).toBeVisible();
  await expect(page.getByText("$0.03", { exact: true })).toBeVisible();
  const dimensions = await page.evaluate<{ scroll: number; client: number }>(
    "({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })",
  );
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client + 1);
  expect(mutationRequests).toEqual([]);
  await page.route("**/admin/api/ops-chat", route => route.fulfill({ status: 422, json: {
    error: "OPS_CHAT_RESPONSE_REJECTED", reason: "OPS_CHAT_CITATION_NOT_IN_DOSSIER",
    records: [{ id: "event:1", summary: "Founder proposed a hold." }],
  } }));
  const question = page.locator("#ops-chat-question");
  await question.fill("What did the founder propose?");
  await page.getByRole("button", { name: "Ask read-only analyst" }).click();
  await expect(page.getByText(/OPS_CHAT_CITATION_NOT_IN_DOSSIER/)).toBeVisible();
  await expect(question).toHaveValue("What did the founder propose?");
  await expect(page.getByText("View related records without analyst interpretation")).toBeVisible();
  await expect(page.getByText("event:1 — Founder proposed a hold.")).toBeVisible();
  expect(mutationRequests).toEqual(["POST /admin/api/ops-chat"]);
  await page.route("**/admin/api/records-search", route => route.fulfill({ json: { records: [], buys: [] } }));
  await page.getByRole("button", { name: "Search records without AI" }).click();
  await expect(page.getByText(/No paper buy fills/)).toBeVisible();
  await page.route("**/admin/api/agent-message", route => route.fulfill({ json: {
    recipient: route.request().postDataJSON().recipient, model: "gpt-6.3-astra", reply: "A synthetic reply",
  } }));
  await page.getByLabel("Message to Astra").fill("What are your plans?");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("A synthetic reply")).toBeVisible();
  await page.getByLabel("Recipient", { exact: true }).selectOption("lee");
  await expect(page.getByText("A synthetic reply")).toHaveCount(0);
  await expect(page.getByLabel("Message to Lee")).toHaveValue("");
  const roster = page.locator("#roster");
  await expect(roster).toContainText("Agent work is scheduled or in progress.");
  await expect(roster).toContainText("2 active · 1 voting member");
  await expect(roster).toContainText("No turn scheduled");
  await expect(roster).toContainText("No vote");
  await roster.getByText("Mandate · revision 2").click();
  await expect(roster.getByText("schedule next turn")).toBeVisible();
  await roster.screenshot({ path: test.info().outputPath("roster.png") });
  await roster.getByRole("button", { name: "Refresh roster" }).click();
  await roster.getByRole("button", { name: "Message Astra" }).click();
  await expect(page.getByLabel("Message to Astra")).toBeFocused();
  await expect(page.getByText("A synthetic reply")).toBeVisible();
  expect(mutationRequests.slice(1)).toEqual(["POST /admin/api/records-search", "POST /admin/api/agent-message"]);
  await page.route("**/admin/api/ops-chat", route => route.fulfill({ json: {
    source: "schedule", dueAt: "2027-01-06T13:00:00.000Z", answer: "Astra’s next queued member turn is scheduled for 2027-01-06T13:00:00.000Z.",
    citations: [{ sourceId: "job:upcoming", claim: "Current queue" }],
  } }));
  await question.fill("When is the founder's next scheduled turn?");
  await page.getByRole("button", { name: "Ask read-only analyst" }).click();
  await expect(page.getByText("Coordinator schedule · No AI used")).toBeVisible();
  await expect(page.locator("#ops-chat")).toContainText("job:upcoming");
  await expect(page.locator("#ops-chat")).not.toContainText("2027-01-06T13:00:00.000Z");
  for (const [state, label] of [["unscheduled", "No agent turn scheduled"], ["budget_exhausted", "Recovery budget exhausted"], ["dormant", "Intentionally dormant"]]) {
    await page.route("**/admin/api/status", route => route.fulfill({ json: {
      schemaVersion: 1, status: "RUNNING", revision: 4, runId: report.runId,
      roster: { agents: [], asOf: "2027-01-06T21:02:00Z" },
      continuity: { state, nextCheck: "2027-01-07T15:00:00Z", reviewAt: "2027-01-08T12:00:00Z" },
    } }), { times: 1 });
    await page.getByRole("button", { name: "Refresh roster" }).click();
    await expect(page.locator("#control-status")).toContainText(label!);
    await expect(roster).toContainText(label!);
  }
});
