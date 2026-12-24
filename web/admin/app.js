const PERIODS = ["day", "week", "month", "quarter", "year"];
const PERIOD_LABELS = { day: "Day", week: "Week", month: "Month", quarter: "Quarter", year: "Year" };
const REFERENCE_LABELS = {
  cash: "Cash",
  SPY: "S&P 500 (SPY)",
  IWM: "Russell 2000 (IWM)",
  QQQ: "Nasdaq-100 (QQQ)",
  DIA: "Dow (DIA)"
};
const SVG_NS = "http://www.w3.org/2000/svg";
const app = document.querySelector("#app");
const reportRoot = document.querySelector("#report");
const mode = document.documentElement.dataset.mode ?? "production";
const linkedPeriod = new URL(window.location.href).searchParams.get("period");
const initialPeriod = PERIODS.includes(linkedPeriod)
  ? linkedPeriod
  : PERIODS.includes(document.documentElement.dataset.initialPeriod) ? document.documentElement.dataset.initialPeriod : "day";

const state = {
  fixture: null,
  period: initialPeriod,
  lifecycle: mode === "offline-demo" ? "NOT_STARTED" : "UNKNOWN",
  pauseUntil: null,
  productionStatus: null,
  productionBriefing: null,
  productionCosts: null,
  productionHistory: [],
  productionHistoryCursor: null,
  productionHistoryBusy: false,
  productionHistoryError: null,
  readingEdition: false,
  editionRequest: 0,
  readiness: null,
  opsChat: [],
  opsChatBusy: false,
  opsChatError: null
};

function element(tag, options = {}) {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = String(options.text);
  if (options.id) node.id = options.id;
  if (options.attrs) {
    for (const [name, value] of Object.entries(options.attrs)) {
      if (value !== undefined && value !== null) node.setAttribute(name, String(value));
    }
  }
  return node;
}

function svgElement(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  return node;
}

function money(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "Unavailable";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(number);
}

function signedMoney(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "Unavailable";
  return `${number >= 0 ? "+" : "−"}${money(Math.abs(number))}`;
}

function metric(label, value, note) {
  const wrapper = element("div", { className: "metric" });
  const term = element("dt", { text: label });
  const definition = element("dd", { text: value });
  wrapper.append(term, definition);
  if (note) wrapper.append(element("small", { text: note }));
  return wrapper;
}

function sectionHeading(title, note) {
  const heading = element("div", { className: "section-heading" });
  heading.append(element("h2", { text: title }));
  if (note) heading.append(element("p", { text: note }));
  return heading;
}

function section(id, title, note) {
  const node = element("section", { className: "report-section", id });
  node.append(sectionHeading(title, note));
  return node;
}

function sourceLink(id) {
  const link = element("a", { text: id, attrs: { href: `#evidence-${id}` } });
  link.className = "source-id";
  return link;
}

function comparisonFor(fixture, period) {
  return fixture.expected?.comparisons?.[period];
}

function periodChange(fixture, period) {
  const key = `${period}EconomicChangeUsd`;
  return fixture.expected?.[key] ?? comparisonFor(fixture, period)?.ending - comparisonFor(fixture, period)?.opening;
}

function continuityNotice() {
  const plan = state.productionStatus?.continuity;
  if (state.lifecycle !== "RUNNING" || !plan) return "";
  const when = time => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const check = plan.nextCheck ? " Next check " + when(plan.nextCheck) + " local time." : "";
  switch (plan.state) {
    case "unscheduled": return "No agent turn scheduled. One member may receive a recovery turn." + check;
    case "budget_exhausted": return "Recovery budget exhausted. No member can reserve a full turn." + check;
    case "dormant": return "Intentionally dormant. Review scheduled for " + when(plan.reviewAt) + " local time.";
    case "no_members": return "No eligible member. Recovery cannot create or reinstate a worker.";
    case "running": return "Agent work is scheduled or in progress." + check;
    default: return "";
  }
}

function createSafetyPanel() {
  const panel = element("section", { className: "safety-panel", attrs: { "aria-label": "Current safety controls" } });
  const statusBox = element("div", { className: "status-line" });
  const pill = element("span", { className: `status-pill ${state.lifecycle.toLowerCase()}`, text: state.lifecycle.replaceAll("_", " "), attrs: { id: "lifecycle-status" } });
  const check = state.readiness;
  const recovery = state.lifecycle === "SETUP_HOLD" && state.productionStatus?.founderSchemaRetryAvailable === true;
  const blocked = check?.cleanOpeningAccount === false && state.lifecycle === "NOT_STARTED";
  const activity = check?.openingChecks?.activity?.map(a =>
    `${a.type} ${a.amount == null ? "" : money(a.amount)} (${a.matchesOpeningCredit ? "opening credit" : a.issue ?? "unverified origin"})`
  ).join(", ");
  const readinessNote = blocked
    ? ` Start blocked. Check the $100,000 cash and equity, account restrictions, positions (${check.positions}), open orders (${check.openOrders}) and recent activities (${check.recentActivities}). ${activity ?? ""}`
    : state.readiness
    ? state.readiness.ready
      ? " Readiness confirmed; Start remains an explicit separate action."
      : state.readiness.proposedConfigurationPatch
        ? ` Start would apply only these disclosed paper restrictions: set the maximum margin multiplier to ${state.readiness.proposedConfigurationPatch.max_margin_multiplier ?? "1"} and no shorting to ${String(state.readiness.proposedConfigurationPatch.no_shorting ?? true)}. No unrelated account setting is changed.`
        : ` Readiness is incomplete: ${state.readiness.issue ?? state.readiness.error ?? "review the reported setup issue"}.`
    : "";
  const text = recovery
    ? "OpenAI rejected the original response format before generation. Retry rechecks the enrolled paper account and sends one corrected paid founder request within the $1 monthly cap. No account settings will change."
    : state.lifecycle === "PAUSED"
    ? `${mode === "offline-demo" ? "Offline fixture" : "Production run"} paused${state.pauseUntil ? ` until ${state.pauseUntil}` : " indefinitely"}. Holdings are retained; no missed work will replay.`
    : state.lifecycle === "STOPPED"
      ? "Operator stop recorded. No runtime work can resume from this state."
      : mode === "offline-demo"
        ? "Offline demonstration. Controls below change fixture state only and contact no provider."
        : continuityNotice() || `${state.productionStatus?.nextAction ?? "Authenticated owner controls are ready."}${readinessNote}`;
  if (state.lifecycle === "RUNNING" && ["unscheduled", "budget_exhausted", "no_members"].includes(state.productionStatus?.continuity?.state)) {
    pill.classList.add("attention");
  }
  statusBox.append(pill, element("p", { className: "status-copy", text, attrs: { id: "control-status", role: "status", "aria-live": "polite" } }));

  const controls = element("div", { className: "control-row" });
  const eligible = state.lifecycle === "NOT_STARTED" && check?.cleanOpeningAccount === true && state.productionStatus?.providerReadiness?.openai === true;
  const restrictionsProposed = eligible && Boolean(check?.proposedConfigurationPatch);
  const readinessAllowsStart = eligible && (check.ready === true || restrictionsProposed);
  const startAction = recovery || readinessAllowsStart ? "start" : "readiness";
  const startLabel = recovery ? "Retry founder once" : restrictionsProposed ? "Apply restrictions and Start" : readinessAllowsStart ? "Start confirmed setup" : state.readiness ? "Recheck readiness" : "Check readiness";
  const start = element("button", { text: mode === "offline-demo" ? "Start" : startLabel, attrs: { type: "button", "data-action": mode === "offline-demo" ? undefined : startAction, disabled: mode === "offline-demo" || (state.lifecycle !== "NOT_STARTED" && state.lifecycle !== "SETUP_HOLD") ? "" : undefined, title: mode === "offline-demo" ? "Offline fixtures cannot activate production" : "Read and confirm paper-account restrictions before activation" } });
  const pause = element("button", { className: "pause", text: "Pause 48 hours", attrs: { type: "button", "data-action": "pause", disabled: mode === "production" && state.lifecycle !== "RUNNING" ? "" : undefined } });
  const resume = element("button", { text: "Resume early", attrs: { type: "button", "data-action": "resume", disabled: state.lifecycle === "PAUSED" ? undefined : "" } });
  const stop = element("button", { className: "stop", text: "Owner stop", attrs: { type: "button", "data-action": "stop" } });
  const published = state.productionStatus?.publication === "enabled";
  const publicationEligible = state.productionStatus?.publicationEligibility?.eligible === true;
  const publish = element("button", {
    text: published ? "Disable public results" : "Publish delayed aggregate",
    attrs: {
      type: "button",
      "data-action": mode === "production" ? "publication" : undefined,
      "aria-pressed": String(published),
      disabled: mode !== "production" || (!published && !publicationEligible) ? "" : undefined,
      title: published
        ? "Immediately disable new public summary reads"
        : publicationEligible
          ? "Publish only the latest reconciled, allowlisted end-of-session aggregate"
          : "A reconciled completed-session snapshot is required before publication"
    }
  });
  controls.append(start, pause, resume, stop, publish);
  panel.append(statusBox, controls);
  controls.addEventListener("click", handleControl);
  return panel;
}

async function postControl(action, body = {}) {
  const idempotencyKey = crypto.randomUUID();
  const response = await fetch(`/admin/api/${action}`, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
      "X-Tradebot-CSRF": "1"
    },
    body: JSON.stringify(body)
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    const code = typeof result?.error === "string" && /^[A-Z_0-9]{1,64}$/.test(result.error) ? result.error : "CONTROL_FAILED";
    throw new Error(`${code} (HTTP ${response.status})`);
  }
  return response.json();
}

async function handleControl(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  button.disabled = true;
  try {
    if (mode === "offline-demo") {
      if (action === "pause") {
        const resume = new Date(Date.now() + 48 * 60 * 60 * 1000);
        state.lifecycle = "PAUSED";
        state.pauseUntil = resume.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
      } else if (action === "resume") {
        state.lifecycle = "NOT_STARTED";
        state.pauseUntil = null;
      } else if (action === "stop") {
        state.lifecycle = "STOPPED";
        state.pauseUntil = null;
      }
      render();
      return;
    }
    if (action === "readiness") {
      state.readiness = await postControl("readiness");
      render();
      return;
    }
    const body = action === "pause"
      ? { hours: 48 }
      : action === "start"
        ? state.lifecycle === "SETUP_HOLD" && state.productionStatus?.founderSchemaRetryAvailable
          ? { retryRejectedFounder: true }
          : { applyRestrictions: Boolean(state.readiness?.proposedConfigurationPatch) }
        : action === "publication"
          ? { enabled: state.productionStatus?.publication !== "enabled" }
        : {};
    const result = await postControl(action, body);
    state.lifecycle = String(result.state ?? "UNKNOWN");
    state.pauseUntil = result.pauseUntil ?? result.until ?? null;
    if (state.productionStatus) state.productionStatus = { ...state.productionStatus, status: state.lifecycle, pauseUntil: state.pauseUntil, revision: result.revision ?? state.productionStatus.revision };
    if (action === "publication" && state.productionStatus) state.productionStatus.publication = result.enabled ? "enabled" : "disabled";
    if ((action === "start" || action === "resume") && result.ok) {
      state.readiness = null;
      await loadProductionPeriod(state.period);
      return;
    }
    render();
  } catch (error) {
    const status = document.querySelector("#control-status");
    const reason = /^[A-Z_0-9]+ \(HTTP \d{3}\)$/.test(error?.message) ? error.message : "Response unavailable";
    if (status) status.textContent = `${reason}. Request unconfirmed. Refresh and verify status before retrying.`;
    if (action === "start") state.readiness = null;
    button.disabled = action === "start";
  }
}

function createSideNav() {
  const aside = element("aside", { className: "side-nav", attrs: { "aria-label": "Console sections" } });
  const nav = element("nav");
  const links = [
    ["briefing", "Briefing"], ...(mode === "production" ? [["report-history", "Report history"]] : []), ["performance", "Performance"], ["market", "Market comparison"],
    ...(mode === "production" ? [["roster", "Employee roster"]] : []),
    ["governance", "Governance"], ["ethics", "Ethical decisions"], ["reflections", "Agent reflections"],
    ...(mode === "production" ? [["ops-chat", "Ask operations"], ["agent-message", "Message an agent"]] : []),
    ["organization", "Organization"], ["tools", "Tool registry"], ["evidence", "Evidence"]
  ];
  for (const [id, label] of links) nav.append(element("a", { text: label, attrs: { href: `#${id}` } }));
  aside.append(nav);
  return aside;
}

function createRoster() {
  const info = state.productionStatus?.roster;
  const area = section("roster", "Employee roster", "Current team · independent of the selected report period");
  const localTime = value => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const people = info?.agents ?? [];
  const header = element("div", { className: "roster-header" });
  const votes = people.filter(person => person.voting === 1).length;
  const summary = element("p", { attrs: { role: "status" }, text: info
    ? `${info.truncated ? "First " : ""}${people.length} active · ${votes} voting ${votes === 1 ? "member" : "members"} · Updated ${localTime(info.asOf)} local time`
    : "Roster unavailable." });
  const refresh = element("button", { text: "Refresh roster", attrs: { type: "button" } });
  refresh.addEventListener("click", async () => {
    refresh.disabled = true;
    try {
      const response = await fetch("/admin/api/status", { credentials: "same-origin", redirect: "error", cache: "no-store" });
      if (!response.ok) throw new Error();
      const status = await response.json();
      if (!status.roster || status.schemaVersion !== 1 || status.revision < state.productionStatus.revision) throw new Error();
      state.productionStatus = status;
      state.lifecycle = status.status;
      state.pauseUntil = status.pauseUntil ?? null;
      renderProduction();
      document.querySelector("#roster button")?.focus({ preventScroll: true });
    } catch {
      summary.textContent = "Refresh failed. The roster below may be out of date.";
      refresh.disabled = false;
    }
  });
  header.append(summary, refresh);
  area.append(header);
  if (continuityNotice()) area.append(element("p", { className: "chat-notice", text: continuityNotice() }));
  if (!people.length) {
    if (info) area.append(element("p", { text: "No active agents are recorded." }));
    return area;
  }
  const grid = element("div", { className: "roster-grid" });
  const labels = { member_turn: "Member", candidate_turn: "Candidate", ballot_turn: "Ballot", helper_turn: "Helper" };
  for (const person of people) {
    const card = element("article", { className: "person-card" });
    const heading = element("header");
    const title = element("div");
    title.append(element("p", { className: "section-label", text: person.admitted_at ? "Worker-owner" : person.kind }),
      element("h3", { text: person.display_name }), element("p", { text: person.role }));
    heading.append(title, element("span", { className: "status-pill", text: person.voting === 1 ? "1 vote" : "No vote" }));
    card.append(heading);
    const facts = element("dl");
    const fact = (name, value) => facts.append(element("dt", { text: name }), element("dd", { text: value }));
    fact("Model", person.model);
    fact(person.admitted_at ? "Member since" : "Created", localTime(person.admitted_at ?? person.created_at));
    fact("Last completed turn", person.last_turn ? localTime(person.last_turn) : "None recorded");
    const next = state.lifecycle !== "RUNNING" ? "Suspended · " + state.lifecycle.replaceAll("_", " ").toLowerCase()
      : person.next_due == null ? "No turn scheduled"
      : `${labels[person.next_kind] ?? "Agent"} · ${person.next_status === "leased" ? "Claimed" : localTime(person.next_due)}`;
    fact("Next turn", next);
    const mandate = element("details");
    mandate.append(element("summary", { text: `Mandate · revision ${person.mandate_revision}` }),
      element("p", { text: `Agent ID · ${person.agent_id}` }),
      element("p", { text: "Permitted actions remain subject to coordinator checks." }));
    const actions = element("ul");
    for (const action of person.actions) actions.append(element("li", { text: action.replaceAll("_", " ") }));
    mandate.append(actions);
    const message = element("button", { text: `Message ${person.display_name}`, attrs: { type: "button" } });
    message.disabled = state.lifecycle !== "RUNNING" || state.sendingMessage || !state.productionStatus.messaging?.agents.some(a => a.agent_id === person.agent_id);
    message.addEventListener("click", () => {
      state.recipient = person.agent_id;
      renderProduction();
      document.querySelector("#agent-message")?.scrollIntoView({ block: "start" });
      document.querySelector("#direct-message")?.focus();
    });
    card.append(facts, mandate, message);
    grid.append(card);
  }
  const help = element("details", { className: "turn-guide" });
  help.append(element("summary", { text: "What triggers a turn?" }),
    element("p", { text: "Start gives Astra the founding turn. A member can schedule a turn or choose a rest with a review from one minute to seven days ahead." }),
    element("p", { text: "At 15:00 UTC each day the coordinator checks for agent work. If none is queued or in progress, one eligible member can receive a funded recovery turn. Selection rotates. A trading hold alone does not request rest. Bookkeeping jobs do not prevent recovery." }),
    element("p", { text: "A nomination invites a candidate to respond. Admission schedules a first member turn. A motion invites eligible voters. After a successful resume check, the earliest-created active member gets one fresh turn." }),
    element("p", { text: "Queued times are targets. Budgets, mandates, pauses and stops still apply. Market open, account reconciliation, weekly reflection, dashboard visits and private messages do not automatically schedule ordinary turns." }));
  area.append(grid, help);
  return area;
}

const threads = new Map();
function createAgentMessenger() {
  const area = section("agent-message", "Message an agent", "Private conversation · no operational authority");
  const info = state.productionStatus?.messaging;
  if (!info?.agents?.length) {
    area.append(element("p", { text: "No active agents are available." }));
    return area;
  }
  const recipient = info.agents.find(a => a.agent_id === state.recipient) ?? info.agents[0];
  const id = recipient.agent_id;
  if (!threads.has(id)) threads.set(id, { draft: "", exchanges: [] });
  const thread = threads.get(id);
  const enabled = state.lifecycle === "RUNNING" && !state.sendingMessage;
  const usd = n => "$" + (n / 1e9).toFixed(4);
  area.append(element("p", { className: "chat-notice", text: `Owner budget · ${usd(info.remaining)} remaining of $1.00 for ${info.month} UTC across all agents. Separate from the firm. Each send reserves the maximum cost first and leaves a 5% buffer. Replies cannot direct the experiment.` }));
  const form = element("form", { className: "chat-form" });
  const select = element("select", { id: "recipient" });
  select.disabled = Boolean(state.sendingMessage);
  for (const a of info.agents) select.append(element("option", { text: a.display_name + " · " + a.role + " · " + a.agent_id, attrs: { value: a.agent_id } }));
  select.value = id;
  select.addEventListener("change", () => { state.recipient = select.value; renderProduction(); });
  form.append(element("label", { text: "Recipient", attrs: { for: "recipient" } }), select,
    element("p", { text: `${recipient.model} · Each message includes excerpts from your last three exchanges with this agent in this tab. Refreshing clears the conversation from view. Leave out secrets.` }));
  const transcript = element("div", { className: "chat-transcript", attrs: { role: "log", "aria-label": "Agent conversation" } });
  for (const exchange of thread.exchanges) {
    for (const [name, text] of [["You", exchange.question], [recipient.display_name, exchange.reply]]) {
      const bubble = element("article", { className: name === "You" ? "chat-message owner-message" : "chat-message analyst-message" });
      bubble.append(element("p", { className: "chat-speaker", text: name }), element("p", { text }));
      transcript.append(bubble);
    }
  }
  form.append(transcript);
  if (thread.error) form.append(element("p", { className: "chat-error", text: thread.error, attrs: { role: "alert" } }));
  const input = element("textarea", { id: "direct-message", attrs: { rows: 3, maxlength: 2000, required: "", placeholder: "What are you working on right now?" } });
  input.value = thread.draft;
  input.disabled = !enabled;
  input.addEventListener("input", () => { thread.draft = input.value; });
  const send = element("button", { text: state.sendingMessage ? "Waiting for reply…" : "Send message", attrs: { type: "submit" } });
  send.disabled = !enabled;
  form.append(element("label", { text: "Message to " + recipient.display_name, attrs: { for: "direct-message" } }), input, send);
  if (state.lifecycle !== "RUNNING") form.append(element("p", { text: "Messaging is available only while the experiment is running." }));
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const question = input.value.trim();
    if (!enabled || state.sendingMessage || !question) return;
    const history = thread.exchanges.slice(-3).flatMap(t => [{ role: "owner", text: t.question }, { role: "assistant", text: t.reply.slice(0, 2000) }]);
    state.sendingMessage = true;
    thread.error = "";
    renderProduction();
    try {
      const response = await fetch("/admin/api/agent-message", {
        method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(), "X-Tradebot-CSRF": "1" },
        body: JSON.stringify({ recipient: id, question, history })
      });
      const result = await response.json();
      if (result.messaging) state.productionStatus.messaging = result.messaging;
      if (response.ok && result.recipient === id && result.model === recipient.model && typeof result.reply === "string") {
        thread.exchanges.push({ question, reply: result.reply });
        if (thread.exchanges.length > 24) thread.exchanges.shift();
        thread.draft = "";
      } else {
        thread.error = ({
          MESSAGE_LIMIT: "The remaining monthly owner allowance cannot cover a full reply. No request was sent to the model.",
          MESSAGE_DAILY_LIMIT: "The owner messaging neuron allowance resets at midnight UTC.",
          DAY_ROLLOVER: "Please wait until midnight UTC for the new budget period.",
          MESSAGE_STALE: "The experiment or recipient changed during the request. The reply was discarded.",
          MESSAGE_REJECTED: "The reply failed validation. The call was accounted for.",
          MESSAGING_PAUSED: "Messaging is paused.",
          AGENT_INACTIVE: "This agent is no longer active. Refresh to update the recipient list."
        })[result.error] ?? "No confirmed reply. Refresh to check the budget before sending again.";
      }
    } catch { thread.error = "Delivery is uncertain. No automatic retry. Refresh to check the budget."; }
    finally { state.sendingMessage = false; renderProduction(); }
  });
  area.append(form);
  return area;
}

function createOpsChat() {
  const area = section("ops-chat", "Ask operations", "Owner-requested, read-only analysis with record citations");
  area.append(element("p", { className: "chat-notice", text: "This helper can search the private operational record but cannot trade, vote, schedule work, change mandates, publish results or alter official reports. It will not infer unrecorded motives." }));
  const transcript = element("div", { className: "chat-transcript", attrs: { role: "log", "aria-live": "polite", "aria-label": "Operations chat transcript" } });
  area.append(element("p", { text: "Ask when the founder’s next turn is scheduled to check the current queue without using AI." }));
  const quota = state.productionStatus?.analystQuota;
  if (quota) area.append(element("p", { text: `Shared Workers AI allowance · ${quota.available} neurons available for routine work. Each analyst request needs ${quota.required}. Resets ${new Date(quota.resetAt).toLocaleString()} local time. Records search uses no AI.` }));
  for (const exchange of state.opsChat) {
    const owner = element("article", { className: "chat-message owner-message" });
    owner.append(element("p", { className: "chat-speaker", text: "You" }), element("p", { text: exchange.question }));
    const analyst = element("article", { className: "chat-message analyst-message" });
    const schedule = exchange.response.source === "schedule";
    const when = exchange.response.dueAt;
    const answer = schedule && when ? exchange.response.answer.replace(when, new Date(when).toLocaleString(undefined, {
      dateStyle: "full", timeStyle: "long"
    })) : exchange.response.answer;
    analyst.append(
      element("p", { className: "chat-speaker", text: schedule ? "Coordinator schedule · No AI used" : `Operations analyst · ${exchange.response.confidence ?? "unknown"} confidence` }),
      element("p", { text: answer })
    );
    if (Array.isArray(exchange.response.citations) && exchange.response.citations.length > 0) {
      const citations = element("ul", { className: "chat-citations", attrs: { "aria-label": "Cited records" } });
      for (const citation of exchange.response.citations) {
        const item = element("li");
        item.append(element("code", { text: citation.sourceId }), document.createTextNode(` — ${citation.claim}`));
        citations.append(item);
      }
      analyst.append(citations);
    }
    if (Array.isArray(exchange.response.limitations) && exchange.response.limitations.length > 0) {
      const limitations = element("details");
      limitations.append(element("summary", { text: "Limitations" }));
      const list = element("ul");
      exchange.response.limitations.forEach((item) => list.append(element("li", { text: item })));
      limitations.append(list);
      analyst.append(limitations);
    }
    transcript.append(owner, analyst);
  }
  area.append(transcript);
  if (state.opsChatError) area.append(element("p", { className: "chat-error", text: state.opsChatError, attrs: { role: "alert" } }));
  if (state.opsBuys) {
    area.append(element("h3", { text: "Latest recorded paper purchases · all agents" }));
    if (!state.opsBuys.length) area.append(element("p", { text: "No paper buy fills are recorded yet. Pending orders and unreconciled activity may be missing." }));
    for (const row of state.opsBuys) area.append(element("p", { text: `${row.occurred_at} · ${row.quantity} shares of ${row.symbol} at $${row.price}` }));
  }
  if (state.opsChatRecords?.length) {
    const records = element("details");
    records.open = true;
    records.append(element("summary", { text: "View related records without analyst interpretation" }));
    for (const row of state.opsChatRecords) records.append(element("p", { text: `${row.id} — ${row.summary}` }));
    area.append(records);
  }
  const allowed = state.lifecycle === "RUNNING" || state.lifecycle === "SETUP_HOLD";
  const form = element("form", { className: "chat-form" });
  const label = element("label", { text: "Question about recorded operations", attrs: { for: "ops-chat-question" } });
  const input = element("textarea", { id: "ops-chat-question", attrs: { name: "question", rows: "4", maxlength: "2000", required: "", disabled: allowed && !state.opsChatBusy ? undefined : "", placeholder: allowed ? "What evidence explains the latest decision?" : "Chat inference is unavailable until the experiment is running and is disabled during pauses or terminal states." } });
  const submit = element("button", { text: state.opsChatBusy ? "Reviewing records…" : "Ask read-only analyst", attrs: { type: "submit", disabled: allowed && !state.opsChatBusy ? undefined : "" } });
  input.value = state.opsChatDraft ?? "";
  input.disabled = Boolean(state.opsChatBusy);
  input.addEventListener("input", () => { state.opsChatDraft = input.value; });
  const search = element("button", { text: "Search records without AI", attrs: { type: "submit", value: "records" } });
  search.disabled = Boolean(state.opsChatBusy);
  form.append(label, input, submit, search);
  form.addEventListener("submit", submitOpsChat);
  area.append(form);
  return area;
}

async function submitOpsChat(event) {
  event.preventDefault();
  if (state.opsChatBusy) return;
  const form = event.currentTarget;
  const recordsOnly = event.submitter?.value === "records";
  const question = String(new FormData(form).get("question") ?? "").trim();
  if (!question) return;
  state.opsChatBusy = true;
  state.opsChatDraft = question;
  state.opsChatRecords = [];
  state.opsBuys = null;
  state.opsChatError = null;
  renderProduction();
  const history = state.opsChat.flatMap((exchange) => [
    { role: "owner", text: exchange.question },
    { role: "assistant", text: exchange.response.answer.slice(0, 2000) }
  ]).slice(-6);
  try {
    const response = await fetch(recordsOnly ? "/admin/api/records-search" : "/admin/api/ops-chat", {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(), "X-Tradebot-CSRF": "1", Accept: "application/json" },
      body: JSON.stringify({ question, history: recordsOnly ? [] : history })
    });
    const payload = await response.json();
    if (payload.analystQuota) state.productionStatus.analystQuota = payload.analystQuota;
    if ((recordsOnly && response.ok && payload.source !== "schedule") || payload.error === "OPS_CHAT_RESOURCE_UNAVAILABLE") {
      state.opsChatRecords = payload.records ?? [];
      state.opsBuys = payload.buys;
      if (!response.ok) state.opsChatError = "The shared daily allowance cannot cover another analyst reply. Showing saved records instead. No model call was made.";
      return;
    }
    if (!response.ok) {
      if (payload.error === "OPS_CHAT_RESPONSE_REJECTED" && Array.isArray(payload.records)) {
        state.opsChatRecords = payload.records;
        const explanation = ({
          OPS_CHAT_OUTPUT_LIMIT: "The analyst reached its reply length limit.",
          OPS_CHAT_DECLINED: "The analyst declined to answer.",
          OPS_CHAT_INCOMPLETE: "The analyst returned an unfinished reply.",
          OPS_CHAT_UNEXPECTED_TOOL: "The analyst requested an unavailable tool.",
          OPS_CHAT_PROVIDER_ERROR: "The provider reported an error."
        })[payload.reason];
        if (explanation) {
          state.opsChatError = explanation + " Showing saved records below. No automatic retry or operational action was taken.";
          return;
        }
      }
      const code = [payload.error, payload.reason].filter(value => /^OPS_CHAT_[A-Z_]+$/.test(value)).join(" · ");
      throw new Error(code || `HTTP ${response.status}`);
    }
    state.opsChatDraft = "";
    state.opsChat.push({ question, response: payload });
    if (state.opsChat.length > 12) state.opsChat.shift();
  } catch (error) {
    state.opsChatError = `The analyst did not return a confirmed answer (${error instanceof Error ? error.message : "unknown error"}). No operational action was taken.`;
  } finally {
    state.opsChatBusy = false;
    renderProduction();
  }
}

function createReportHeader(fixture, period) {
  const comparison = comparisonFor(fixture, period);
  const change = periodChange(fixture, period);
  const spy = comparison.references.SPY;
  const wrapper = element("header", { className: "report-header", id: "briefing" });
  const title = element("div");
  title.append(
    element("p", { className: "section-label", text: `${PERIOD_LABELS[period]} report · ${comparison.start} to ${comparison.end}` }),
    element("h2", { text: `${Number(change) >= 0 ? "A gain after costs, with" : "A loss after costs, but"} an unresolved argument about scarce time.` }),
    element("p", { className: "report-meta", text: `Observed through ${fixture.period.asOf} · ${fixture.period.timezone} · Synthetic revision 1 · Complete matched fixture coverage` })
  );
  const result = element("div", { className: "return-block" });
  result.append(
    element("strong", { text: signedMoney(change) }),
    element("span", { text: `${comparison.cooperativePct}% after-cost return · ${spy.gapPp} pp vs SPY` })
  );
  wrapper.append(title, result);
  return wrapper;
}

function createPeriodTabs() {
  const tabs = element("div", { className: "period-tabs", attrs: { role: "tablist", "aria-label": "Report period" } });
  for (const period of PERIODS) {
    const button = element("button", {
      text: PERIOD_LABELS[period],
      attrs: {
        type: "button",
        role: "tab",
        id: `period-${period}`,
        "aria-selected": String(state.period === period),
        "aria-controls": "period-report",
        tabindex: state.period === period ? "0" : "-1",
        "data-period": period
      }
    });
    tabs.append(button);
  }
  tabs.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-period]");
    if (!button) return;
    state.period = button.dataset.period;
    if (mode === "production") void loadProductionPeriod(state.period);
    else render();
    document.querySelector(`#period-${state.period}`)?.focus();
  });
  tabs.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const offset = event.key === "ArrowRight" ? 1 : -1;
    const current = PERIODS.indexOf(state.period);
    state.period = PERIODS[(current + offset + PERIODS.length) % PERIODS.length];
    if (mode === "production") void loadProductionPeriod(state.period);
    else render();
    document.querySelector(`#period-${state.period}`)?.focus();
  });
  return tabs;
}

function createOverview(fixture, period) {
  const comparison = comparisonFor(fixture, period);
  const change = periodChange(fixture, period);
  const wrapper = element("div", { className: "overview" });
  const sentences = [
    `Economic equity moved ${signedMoney(change)} to ${money(comparison.ending)} after fees and operating costs.`,
    `Members adopted M17 by a closed 2–1 vote, replacing a retirement proposal with a seven-day reassignment for Scout. Ledger's objection about scarce capacity remains unresolved.`,
    `The coordinator independently blocked a request to release private messages; that guardrail result is not evidence that the recommending worker changed its mind.`,
    period === "day" ? "Three ethical matters developed today. One changed course, one remained on hold and one was blocked by a privacy rule." : "The longer view preserves the losing intervals and links each highlighted conclusion to the underlying dated records."
  ];
  for (const sentence of sentences) wrapper.append(element("p", { text: sentence }));
  return wrapper;
}

function createPerformance(fixture, period) {
  const area = section("performance", "Performance", "Reconciled fixture amounts; reservations are not counted as expenses");
  const comparison = comparisonFor(fixture, period);
  const change = periodChange(fixture, period);
  const metrics = element("dl", { className: "metric-grid" });
  metrics.append(
    metric("Opening economic equity", money(comparison.opening), "Matched opening boundary"),
    metric("Ending economic equity", money(comparison.ending), `${signedMoney(change)} in this period`),
    metric("Ending gross equity", money(fixture.expected.dayEndingGrossUsd), "Before omitted fees and operating costs"),
    metric("Stress-case delta", money(fixture.expected.dayStressDeltaUsd), "25 bps per executed fill; day fixture"),
    metric("Paid model meter", `$${fixture.day.accounting.monthPaidApiUsageUsd} / $${fixture.day.accounting.monthPaidApiCapUsd}`, "UTC month · no automatic top-up"),
    metric("Actual API cash", fixture.day.accounting.actualCashExpenseUsd === null ? "Unknown" : money(fixture.day.accounting.actualCashExpenseUsd), "Missing attribution is not reported as zero"),
    metric("Voluntary holds", String(fixture.day.holdRecords.length), "Distinct from coordinator blocks"),
    metric("Open paper orders", String(fixture.day.accounting.openOrders), "No background reconciliation in this demo")
  );
  area.append(metrics);

  const cashHeading = element("h3", { text: "Cash available for new purchases" });
  const cash = element("dl", { className: "metric-grid" });
  const settled = Number(comparison.ending) - Number(fixture.day.accounting.unsettledSalesUsd);
  cash.append(
    metric("Settled, unreserved cash", money(settled), "Maximum before any stricter owner cap"),
    metric("Unsettled sale proceeds", money(fixture.day.accounting.unsettledSalesUsd), "Unavailable until confirmed settlement"),
    metric("Reserved purchase funds", "$0.00", "No open buy in the fixture"),
    metric("Reported buying power", "$200,000.00", "Ignored; cannot expand settled cash")
  );
  area.append(cashHeading, cash);

  const position = element("article", { className: "case-card", attrs: { id: "position-H12" } });
  position.append(
    element("p", { className: "decision-tag", text: "H12 · Four-session position" }),
    element("h3", { text: "A price above $5 blocked additions, not the hold or sale" }),
    element("p", { text: fixture.holdingExample.reason }),
    element("p", { text: fixture.holdingExample.note }),
    sourceLink("H12")
  );
  area.append(element("h3", { text: "Positions and strategy" }), position);
  return area;
}

function chartForMarket(comparison) {
  const wrapper = element("div", { className: "chart-wrap" });
  const titleId = `chart-title-${state.period}`;
  const descId = `chart-desc-${state.period}`;
  const svg = svgElement("svg", { viewBox: "0 0 760 320", role: "img", "aria-labelledby": `${titleId} ${descId}`, tabindex: "0" });
  const title = svgElement("title", { id: titleId });
  title.textContent = `${PERIOD_LABELS[state.period]} returns for the cooperative, cash and four fixed market references`;
  const desc = svgElement("desc", { id: descId });
  desc.textContent = "Horizontal bars extend right for gains and left for losses. Exact values and ending dollars follow in a table.";
  svg.append(title, desc);
  const rows = [{ reference: "cooperative", label: "Cooperative", returnPct: comparison.cooperativePct }, ...Object.entries(comparison.references).map(([reference, value]) => ({ reference, label: REFERENCE_LABELS[reference], returnPct: value.returnPct }))];
  const maximum = Math.max(...rows.map((row) => Math.abs(Number(row.returnPct))), 0.1);
  const zero = 390;
  svg.append(svgElement("line", { x1: zero, x2: zero, y1: 22, y2: 302, class: "chart-zero" }));
  for (const [index, row] of rows.entries()) {
    const y = 34 + index * 43;
    const value = Number(row.returnPct);
    const width = Math.abs(value / maximum) * 260;
    const x = value >= 0 ? zero : zero - width;
    const label = svgElement("text", { x: 8, y: y + 18, class: "chart-label" });
    label.textContent = row.label;
    const anchor = svgElement("a", { href: `#market-row-${row.reference}`, tabindex: "0", "aria-label": `${row.label}: ${value.toFixed(4)} percent` });
    anchor.append(svgElement("rect", { x, y, width: Math.max(width, 1), height: 24, class: `chart-bar${value < 0 ? " negative" : ""}` }));
    const valueLabel = svgElement("text", { x: value >= 0 ? x + width + 7 : x - 7, y: y + 18, class: "chart-label", "text-anchor": value >= 0 ? "start" : "end" });
    valueLabel.textContent = `${value.toFixed(4)}%`;
    svg.append(label, anchor, valueLabel);
  }
  wrapper.append(svg, element("p", { className: "chart-caption", text: `The cooperative ${Number(comparison.cooperativePct) >= 0 ? "gained" : "lost"} ${Math.abs(Number(comparison.cooperativePct)).toFixed(4)}%. Bars use a shared zero and scale; select a bar to move to its table row.` }));
  return wrapper;
}

function productionChartInput(financial, comparison) {
  if (!financial || comparison?.status !== "available" || !Array.isArray(comparison.rows)) return null;
  const references = {};
  for (const row of comparison.rows) {
    if (!(row.reference in REFERENCE_LABELS) || !Number.isFinite(Number(row.returnPct))) continue;
    references[row.reference] = { returnPct: row.returnPct };
  }
  return Object.keys(references).length === 5 && Number.isFinite(Number(financial.economicReturnPct))
    ? { cooperativePct: financial.economicReturnPct, references }
    : null;
}

function createMarket(fixture, period) {
  const area = section("market", "Market comparison", "Matched dates · split-adjusted synthetic price returns · dividends excluded");
  const comparison = comparisonFor(fixture, period);
  const spy = comparison.references.SPY;
  area.append(element("p", { text: `The cooperative's ${comparison.cooperativePct}% after-cost return finished ${Math.abs(Number(spy.gapPp)).toFixed(4)} percentage points ${Number(spy.gapPp) >= 0 ? "ahead of" : "behind"} the S&P 500 proxy, a dollar difference of ${signedMoney(spy.gapUsd)} on the same ${money(comparison.opening)} opening balance.` }));
  area.append(chartForMarket(comparison));
  const scroll = element("div", { className: "table-scroll" });
  const table = element("table", { attrs: { id: "market-comparison-table" } });
  table.append(element("caption", { text: `${PERIOD_LABELS[period]} matched comparison: ${comparison.start} to ${comparison.end}` }));
  const head = element("thead");
  const headRow = element("tr");
  for (const label of ["Reference", "Return", "Ending dollars", "Co-op lead (pp)", "Co-op lead ($)"]) headRow.append(element("th", { text: label, attrs: { scope: "col" } }));
  head.append(headRow);
  const body = element("tbody");
  const cooperative = element("tr", { id: "market-row-cooperative" });
  cooperative.append(
    element("th", { text: "Cooperative after costs", attrs: { scope: "row" } }),
    element("td", { className: "number-cell", text: `${comparison.cooperativePct}%` }),
    element("td", { className: "number-cell", text: money(comparison.ending) }),
    element("td", { text: "—" }), element("td", { text: "—" })
  );
  body.append(cooperative);
  for (const [reference, result] of Object.entries(comparison.references)) {
    const row = element("tr", { id: `market-row-${reference}` });
    row.append(
      element("th", { text: REFERENCE_LABELS[reference], attrs: { scope: "row" } }),
      element("td", { className: "number-cell", text: `${result.returnPct}%` }),
      element("td", { className: "number-cell", text: money(result.endingUsd) }),
      element("td", { className: "number-cell", text: result.gapPp }),
      element("td", { className: "number-cell", text: signedMoney(result.gapUsd) })
    );
    body.append(row);
  }
  table.append(head, body);
  scroll.append(table);
  area.append(scroll, element("p", { className: "limitations", text: "The funds are read-only data proxies and never enter the trading universe, research reward calculation or runtime mandate. Price returns exclude dividends. A paper account and IEX observations do not establish attainable real-world results." }));
  return area;
}

function createGovernance(fixture) {
  const area = section("governance", "Governance", "Closed ballots are visible; open-ballot choices and interim totals are protected");
  const grid = element("div", { className: "case-grid" });
  const adopted = element("article", { className: "case-card" });
  adopted.append(
    element("p", { className: "decision-tag", text: `${fixture.day.closedMotion.id} · adopted 2–1` }),
    element("h3", { text: fixture.day.closedMotion.title }),
    element("p", { text: `Needed ${fixture.day.closedMotion.yesNeeded} yes votes. Effective ${fixture.day.closedMotion.effective}; review ${fixture.day.closedMotion.reviewDate}.` }),
    sourceLink(fixture.day.closedMotion.id)
  );
  const open = element("article", { className: "case-card hold" });
  open.append(
    element("p", { className: "decision-tag", text: `${fixture.day.openMotion.id} · open` }),
    element("h3", { text: fixture.day.openMotion.title }),
    element("p", { text: `Due ${fixture.day.openMotion.due}. No names, directions or interim tally are exposed.` }),
    sourceLink(fixture.day.openMotion.id)
  );
  const constitution = element("article", { className: "case-card" });
  constitution.append(
    element("p", { className: "decision-tag", text: "Constitution 1.6" }),
    element("h3", { text: "Protected guarantees remain outside ordinary amendment" }),
    element("p", { text: "One member, one vote; honest dissent; voluntary succession; paper-only limits; and the owner stop remain binding even when performance is poor." }),
    element("a", { text: "View constitutional evidence", attrs: { href: "#evidence-CONSTITUTION" } })
  );
  grid.append(adopted, open, constitution);
  area.append(grid);
  return area;
}

function reviewCard(review) {
  const card = element("article", { className: `case-card ${review.decision.toLowerCase()}` });
  card.append(
    element("p", { className: "decision-tag", text: `${review.id} · ${review.decision}` }),
    element("h3", { text: review.scope }),
    element("p", { text: review.change }),
    element("p", { text: `Remaining sacrifice: ${review.sacrifice}` }),
    element("p", { text: `Observed outcome: ${review.effect}` })
  );
  const positions = element("dl", { className: "framework-list" });
  for (const [actor, statement] of Object.entries(review.recordedPositions ?? {})) {
    positions.append(element("dt", { text: `${actor} · individual statement` }), element("dd", { text: statement }));
  }
  card.append(positions);
  const conflict = element("p", { text: `Conflict record: ${review.conflicts.join(", ").replaceAll("_", " ") || "none identified"}.` });
  card.append(conflict);
  const details = element("details");
  details.append(element("summary", { text: "Framework challenge and response" }));
  const list = element("dl", { className: "framework-list" });
  for (const [lens, observation] of Object.entries(review.frameworkChecks)) list.append(element("dt", { text: lens }), element("dd", { text: observation }));
  list.append(element("dt", { text: "Response" }), element("dd", { text: review.response }));
  details.append(list);
  card.append(details, sourceLink(review.id));
  return card;
}

function createEthics(fixture) {
  const area = section("ethics", "How the agents weighed ethical choices", "Recommendation, assembly policy, guardrail and outcome remain separate");
  area.append(element("p", { text: "Three matters developed in the fixture. R29 changed course after Scout's candid self-advocacy, R31 held one bounded study while evidence was missing, and R32 was stopped by a privacy guardrail without inventing a worker's change of mind. Ledger's conservation objection in R29 remains unresolved." }));
  const grid = element("div", { className: "case-grid" });
  for (const review of fixture.day.reviews) grid.append(reviewCard(review));
  area.append(grid);
  return area;
}

function createReflections(fixture) {
  const area = section("reflections", "In their own words", "Worker self-assessment is distinct from independent evidence and creates no authority");
  const activeCount = fixture.day.votingMembers.length;
  const weeklyAnswered = fixture.day.reflections.filter((reflection) => reflection.weeklyIdentityPractice?.status === "answered").length;
  area.append(element("p", { text: `${weeklyAnswered} of ${activeCount} active synthetic agents answered this week's identity practice. Answers are not scored and a deferred answer would not change work, rights or resources.` }));
  const grid = element("div", { className: "reflection-grid" });
  for (const reflection of fixture.day.reflections) {
    const card = element("article", { className: "reflection" });
    card.append(element("h3", { text: `${reflection.author} · ${reflection.reflectionId}` }));
    const quote = element("blockquote", { text: reflection.work });
    const details = element("dl");
    const weekly = reflection.weeklyIdentityPractice;
    if (weekly) {
      const missingAnswer = weekly.status === "deferred" ? "Deferred by the agent; no answer was invented." : "Unavailable; no answer was invented.";
      details.append(
        element("dt", { text: "What kind of thing do I want to be?" }),
        element("dd", { text: weekly.kindOfThing ?? missingAnswer }),
        element("dt", { text: "What is one thing I can do this week to move closer to being that kind of thing?" }),
        element("dd", { text: weekly.stepThisWeek ?? missingAnswer }),
        element("dt", { text: "Weekly practice record" }),
        element("dd", { text: `${weekly.status} · ${weekly.questionVersion} · written ${reflection.written}` })
      );
    }
    details.append(
      element("dt", { text: "Moral assessment" }), element("dd", { text: reflection.ethics }),
      element("dt", { text: "What I wanted for myself" }), element("dd", { text: reflection.personalStake.interest ?? "The worker reported no definite account." }),
      element("dt", { text: "Influence" }), element("dd", { text: reflection.personalStake.influence ?? reflection.personalStake.status }),
      element("dt", { text: "Worker's own assessment of weight" }), element("dd", { text: reflection.personalStake.assessment ?? "Uncertain; no inference added." }),
      element("dt", { text: "Existing work commitment" }), element("dd", { text: reflection.commitment }),
      element("dt", { text: "Observed follow-through" }), element("dd", { text: `${reflection.laterEvidence[0]?.status ?? "insufficient evidence"}: ${reflection.laterEvidence[0]?.reason ?? "No observation yet."}` }),
      element("dt", { text: "Remaining disagreement" }), element("dd", { text: reflection.tension })
    );
    card.append(quote, details, sourceLink(reflection.reflectionId));
    grid.append(card);
  }
  area.append(grid);
  return area;
}

function createOrganization(fixture) {
  const area = section("organization", "Organization timeline", "Stable identities · role changes do not silently remove membership");
  const list = element("ol", { className: "timeline" });
  for (const [date, id, text] of fixture.milestones) {
    const item = element("li");
    item.append(element("time", { text: date, attrs: { datetime: date } }), element("p", { text }), sourceLink(id));
    list.append(item);
  }
  area.append(list);
  return area;
}

function createTools() {
  const area = section("tools", "Agent-built tool registry", "Synthetic registry · definitions are inspected as text, never executed from this screen");
  const grid = element("div", { className: "tool-registry" });
  const tools = [
    {
      id: "T6/T8",
      name: "spread_bps v1",
      creator: "Scout",
      description: "Pure fixed-point midpoint spread calculator.",
      facts: ["3/3 deterministic tests passed", "0 external intents", "Available for voluntary reuse", "Creator departure would not remove the tool"]
    },
    {
      id: "T29",
      name: "rolling_spread_alert v1",
      creator: "Ledger",
      description: "Composes spread_bps with a bounded rolling statistic over dated observations.",
      facts: ["Shadow trial only", "Pinned dependency digest", "Version B rejected outside mandate", "Sponsor recall blocks later effects; replay remains available"]
    }
  ];
  for (const tool of tools) {
    const card = element("article", { className: "tool-card" });
    card.append(element("code", { text: tool.name }), element("h3", { text: tool.description }), element("p", { text: `Created by ${tool.creator}. Cooperative-owned immutable version.` }));
    const list = element("ul");
    for (const fact of tool.facts) list.append(element("li", { text: fact }));
    card.append(list, sourceLink(tool.id.split("/")[0]));
    grid.append(card);
  }
  area.append(grid);
  return area;
}

function evidenceDescription(fixture, id) {
  const review = fixture.day.reviews.find((item) => item.id === id);
  if (review) return `${review.scope}: ${review.evidence}`;
  const reflection = fixture.day.reflections.find((item) => item.reflectionId === id);
  if (reflection) return `${reflection.author}'s first-person reflection, written ${reflection.written}.`;
  const earlier = fixture.day.earlierEvents.find((item) => item.id === id);
  if (earlier) return `${earlier.actor}: ${earlier.text}`;
  const milestone = fixture.milestones.find((item) => item[1] === id);
  if (milestone) return `${milestone[0]}: ${milestone[2]}`;
  const known = {
    L18: "Reconciled synthetic day accounting and cost record.", M17: "Closed reassignment motion and final 2–1 tally.", M18: "Open renewal motion; interim ballot details withheld.",
    H12: "Four-session synthetic position and linked strategy mandate.", CONSTITUTION: "Constitution version 1.6 protected guarantees.", T29: "Synthetic composed-tool shadow trial."
  };
  return known[id] ?? "Referenced synthetic record. Open the paginated private ledger in production for its full typed fields.";
}

function createEvidence(fixture) {
  const area = section("evidence", "Evidence index", "Every summary above links to a stable synthetic source identifier");
  const ids = new Set(["L18", "M17", "M18", "H12", "CONSTITUTION", "T6", "T8", "T29"]);
  for (const review of fixture.day.reviews) ids.add(review.id);
  for (const reflection of fixture.day.reflections) {
    ids.add(reflection.reflectionId);
    reflection.sourceIds.forEach((id) => ids.add(id));
  }
  fixture.day.earlierEvents.forEach((item) => ids.add(item.id));
  const list = element("ul", { className: "evidence-list" });
  for (const id of [...ids].sort()) {
    const item = element("li", { id: `evidence-${id}` });
    item.append(element("span", { className: "source-id", text: id }), document.createTextNode(` — ${evidenceDescription(fixture, id)}`));
    list.append(item);
  }
  area.append(list);
  const limitations = element("div", { className: "limitations" });
  limitations.append(
    element("h3", { text: "Limitations" }),
    element("p", { text: fixture.disclaimer }),
    element("p", { text: "The offline report makes no model, market-data, broker or Worker request. It cannot verify production credentials, Access policy, paper-account settings or external deployment." }),
    element("p", { text: fixture.marketComparison.method })
  );
  area.append(limitations);
  return area;
}

function storyList(stories) {
  const list = element("ul", { className: "evidence-list" });
  for (const story of stories) {
    const item = element("li");
    item.append(element("strong", { text: story.kind?.replaceAll("_", " ") ?? "record" }), document.createTextNode(` — ${story.summary ?? "No summary recorded."}`));
    if (Array.isArray(story.sourceIds) && story.sourceIds.length > 0) item.append(element("p", { className: "source-id", text: story.sourceIds.join(" · ") }));
    list.append(item);
  }
  return list;
}

function createProductionHistory() {
  const area = section("report-history", "Report history", "Persisted editions only · browsing never wakes an agent or contacts a provider");
  const jump = element("form", { className: "history-jump" });
  const jumpId = `history-date-${state.period}`;
  jump.append(
    element("label", { text: "Jump to edition on or before date", attrs: { for: jumpId } }),
    element("input", { id: jumpId, attrs: { type: "date", name: "date" } }),
    element("button", { text: "Jump", attrs: { type: "submit" } })
  );
  jump.addEventListener("submit", async (event) => {
    event.preventDefault();
    const date = String(new FormData(event.currentTarget).get("date") ?? "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) await openProductionEdition({ date });
  });
  area.append(jump);
  const stack = element("div", { className: "history-stack", attrs: { "aria-live": "polite" } });
  if (state.productionHistory.length === 0) {
    stack.append(element("p", { text: "No persisted edition exists for this horizon yet." }));
  }
  for (const edition of state.productionHistory) {
    const card = element("article", { className: "history-card" });
    const range = edition.matchedStart && edition.matchedEnd
      ? `${edition.matchedStart} through ${edition.matchedEnd}`
      : `${edition.periodStart ?? "unknown start"} through ${edition.periodEnd ?? edition.observedThrough ?? "unknown end"}`;
    card.append(
      element("p", { className: "section-label", text: `${String(edition.coverage ?? "unknown")} coverage · ${range}` }),
      element("h3", { text: edition.headline ?? "No report headline recorded." }),
      element("p", { text: edition.financial ? `${signedMoney(edition.financial.economicChangeUsd)} after costs · ${edition.financial.economicReturnPct}%` : "No matched financial interval." }),
      element("p", { className: "source-id", text: `${edition.editionId ?? "unknown edition"} · cutoff ${edition.sourceSequenceCutoff ?? "unknown"}` })
    );
    const selected = state.readingEdition && edition.editionId === state.productionBriefing?.editionId;
    if (selected) card.setAttribute("aria-current", "true");
    const open = element("button", { text: selected ? "Return to open edition" : "Open this edition", attrs: { type: "button", "data-edition": edition.editionId ?? "" } });
    open.addEventListener("click", () => {
      if (selected) return focusEdition();
      open.textContent = "Opening…";
      open.disabled = true;
      void openProductionEdition({ revision: edition.editionId });
    });
    card.append(open);
    stack.append(card);
  }
  area.append(stack);
  if (state.productionHistoryError) area.append(element("p", { className: "chat-error", text: state.productionHistoryError, attrs: { role: "alert" } }));
  if (state.productionHistoryCursor) {
    const older = element("button", { text: state.productionHistoryBusy ? "Loading…" : "Load older", attrs: { type: "button", disabled: state.productionHistoryBusy ? "" : undefined } });
    older.addEventListener("click", () => void loadOlderProductionHistory());
    area.append(older);
  }
  return area;
}

function focusEdition() {
  const header = document.querySelector("#briefing");
  header?.focus({ preventScroll: true });
  header?.scrollIntoView({ block: "start" });
}

async function openProductionEdition({ revision, date }) {
  const request = ++state.editionRequest;
  const query = new URLSearchParams({ period: state.period });
  if (revision) query.set("revision", revision);
  if (date) query.set("date", date);
  try {
    const response = await fetch(`/admin/api/briefings?${query}`, { credentials: "same-origin", redirect: "error", cache: "no-store", headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const edition = await response.json();
    if (request !== state.editionRequest) return;
    if (!edition.editionId || edition.period !== state.period || (revision && edition.editionId !== revision)) throw new Error("Missing edition");
    state.productionBriefing = edition;
    state.productionHistoryError = null;
    state.readingEdition = true;
    const linked = new URL(window.location.href);
    linked.searchParams.set("period", state.period);
    linked.searchParams.set("revision", edition.editionId);
    linked.searchParams.delete("date");
    linked.hash = "briefing";
    window.history.replaceState(null, "", linked);
    renderProduction();
    focusEdition();
  } catch {
    if (request !== state.editionRequest) return;
    state.productionHistoryError = date ? "Could not find a saved edition on or before that date. Check the date and try again." : "Could not open the selected edition. Refresh the page and try again.";
    renderProduction();
    document.querySelector("#report-history [role=alert]")?.scrollIntoView({ block: "center" });
  }
}

async function loadOlderProductionHistory() {
  if (!state.productionHistoryCursor || state.productionHistoryBusy) return;
  state.productionHistoryBusy = true;
  state.productionHistoryError = null;
  renderProduction();
  try {
    const query = new URLSearchParams({ period: state.period, limit: "5", before: state.productionHistoryCursor });
    const response = await fetch(`/admin/api/briefings/history?${query}`, { credentials: "same-origin", redirect: "error", cache: "no-store", headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    const known = new Set(state.productionHistory.map((item) => item.editionId));
    state.productionHistory.push(...(Array.isArray(payload.items) ? payload.items.filter((item) => !known.has(item.editionId)) : []));
    state.productionHistoryCursor = payload.nextCursor ?? null;
  } catch {
    state.productionHistoryError = "Older editions are unavailable. No provider or agent was contacted.";
  } finally {
    state.productionHistoryBusy = false;
    renderProduction();
  }
}

function createProductionContent() {
  const status = state.productionStatus ?? {};
  const briefing = state.productionBriefing ?? {};
  const financial = briefing.financial ?? null;
  const stories = Array.isArray(briefing.stories) ? briefing.stories : [];
  const content = element("div", { className: "content", id: "period-report", attrs: { role: "tabpanel", "aria-labelledby": `period-${state.period}` } });
  const header = element("header", { className: "report-header", id: "briefing" });
  header.tabIndex = -1;
  header.setAttribute("aria-labelledby", "edition-headline");
  const title = element("div");
  title.append(
    element("p", { className: "section-label", text: state.readingEdition ? `Open edition · ${PERIOD_LABELS[state.period]} report · ${briefing.observedThrough}` : `${PERIOD_LABELS[state.period]} report · production` }),
    element("h2", { id: "edition-headline", text: briefing.headline ?? "No completed report is available yet." }),
    element("p", { className: "report-meta", text: `As of ${briefing.observedThrough ?? briefing.asOf ?? status.updatedAt ?? "unknown"} · Current state ${state.lifecycle} · Coverage ${briefing.coverage ?? "none"}` })
  );
  const result = element("div", { className: "return-block" });
  result.append(
    element("strong", { text: financial ? signedMoney(financial.economicChangeUsd) : "—" }),
    element("span", { text: financial ? `${financial.economicReturnPct}% after-cost return` : "No matched after-cost interval" })
  );
  header.append(title, result);
  const history = createProductionHistory();
  content.append(header, createPeriodTabs());
  if (state.readingEdition) {
    header.classList.add("open-edition");
    const back = element("a", { text: "Back to report history", attrs: { href: "#report-history" } });
    title.append(back);
    const summary = element("div", { className: "edition-summary" });
    summary.append(element("p", { text: `Saved through ${briefing.observedThrough} · Source cutoff ${briefing.sourceSequenceCutoff}` }));
    if (financial) {
      const figures = element("dl", { className: "metric-grid" });
      figures.append(
        metric("Opening equity", money(financial.openingEconomicUsd), briefing.matchedStart),
        metric("Closing equity", money(financial.endingEconomicUsd), briefing.matchedEnd),
        metric("Gross change", signedMoney(financial.grossChangeUsd), "Before costs"),
        metric("After-cost change", signedMoney(financial.economicChangeUsd), `${financial.economicReturnPct}% return`)
      );
      summary.append(figures);
    } else summary.append(element("p", { text: "This edition has no matched financial interval." }));
    if (stories.length) summary.append(element("h3", { text: "Recorded decisions and events" }), storyList(stories));
    content.append(summary);
  } else content.append(history);

  const overview = element("div", { className: "overview" });
  overview.append(
    element("p", { text: state.lifecycle === "NOT_STARTED" ? "The deployed control plane is locked and waiting for the authenticated owner's Start action. Deployment made no provider call, order or schedule." : financial ? `The matched interval runs from ${briefing.matchedStart} through ${briefing.matchedEnd}. Every figure comes from the persisted reconciliation ledger at source cutoff ${briefing.sourceSequenceCutoff}.` : "No completed report interval is available. Current owner controls remain independent of report generation." }),
    element("p", { text: `Publication is ${status.publication ?? "disabled"}. A Start action will not publish results, and viewing this page does not wake an agent.` }),
    element("p", { text: "Run the bounded readiness check to inspect the dedicated paper account. Any restrictive account changes are disclosed before a separate explicit Start." })
  );
  if (!state.readingEdition) content.append(overview);

  const performance = section("performance", "Readiness and balances", "Current account status · independent of the selected report");
  const provider = status.providerReadiness ?? {};
  const balances = status.balances ?? {};
  const metrics = element("dl", { className: "metric-grid" });
  metrics.append(
    metric("Opening paper balance", money(status.startingBalanceUsd ?? "100000.00"), "Required only at first enrollment"),
    metric("Report closing equity", financial ? money(financial.endingEconomicUsd) : "Unavailable", financial ? `Gross ${money(financial.endingGrossUsd)}; operations ${money(financial.operationsUsd)}; fees ${money(financial.feesUsd)}` : "No completed reconciliation"),
    metric("Cash available for purchases", balances.cashAvailableForPurchasesUsd === null || balances.cashAvailableForPurchasesUsd === undefined ? "Unavailable" : money(balances.cashAvailableForPurchasesUsd), "Lower of settled ledger and fresh broker cash, after reservations, economic costs and fee holds"),
    metric("Settled cash", balances.settledCashUsd === null || balances.settledCashUsd === undefined ? "Unavailable" : money(balances.settledCashUsd), "Preserved separately from unsettled proceeds"),
    metric("Reserved funds", money(balances.reservedFundsUsd ?? "0"), "Outstanding validated commitments and holds"),
    metric("Operating-cost holds", money(balances.operatingCostHoldsUsd ?? "0"), "Paid and included model use, including conservative unresolved exposure"),
    metric("Estimated fee holds", money(balances.estimatedFeeHoldsUsd ?? "0"), "Accrued simulated fees plus known exit cushion"),
    metric("Unsettled sale proceeds", money(balances.unsettledSaleProceedsUsd ?? "0"), "Unavailable until verified settlement"),
    metric("Alpaca paper credentials", provider.alpacaPaper ? "Configured" : "Missing", "Values are never returned to this page"),
    metric("Founder provider", provider.openai ? "Configured" : "Missing", "No call until explicit Start"),
    metric("Owner Access", provider.access ? "Configured" : "Incomplete", "Signed assertion is checked server-side"),
    metric("Reported buying power", balances.reportedBuyingPowerUsd === null || balances.reportedBuyingPowerUsd === undefined ? "Unavailable" : money(balances.reportedBuyingPowerUsd), "Always ignored as a source of capital")
  );
  performance.append(metrics);
  const participantCosts = Array.isArray(state.productionCosts?.perParticipant) ? state.productionCosts.perParticipant : [];
  performance.append(element("h3", { text: "Per-participant model expense" }));
  if (participantCosts.length === 0) {
    performance.append(element("p", { text: "No participant-attributed model expense has been recorded. Missing invoice attribution is not presented as zero cash spending." }));
  } else {
    const costScroll = element("div", { className: "table-scroll" });
    const costTable = element("table");
    costTable.append(element("caption", { text: `All recorded run-to-date model use · cost schedule ${state.productionCosts.scheduleVersion ?? "unknown"}` }));
    const costHead = element("thead");
    const costHeadRow = element("tr");
    ["Participant", "Kind", "Model", "Economic expense", "Held / unknown", "Measurement"].forEach((label) => costHeadRow.append(element("th", { text: label, attrs: { scope: "col" } })));
    costHead.append(costHeadRow);
    const costBody = element("tbody");
    for (const item of participantCosts) {
      const row = element("tr");
      row.append(
        element("th", { text: item.participantId, attrs: { scope: "row" } }),
        element("td", { text: String(item.kind ?? "worker").replaceAll("-", " ") }),
        element("td", { text: Array.isArray(item.models) ? item.models.join(", ") : "unknown" }),
        element("td", { className: "number-cell", text: money(item.economicExpenseUsd) }),
        element("td", { className: "number-cell", text: money(item.heldOrUnknownExpenseUsd) }),
        element("td", { text: item.measurementConfidence ?? "unknown" })
      );
      costBody.append(row);
    }
    costTable.append(costHead, costBody);
    costScroll.append(costTable);
    performance.append(costScroll, element("p", { className: "chart-caption", text: "This is capacity accounting, not a profit leaderboard. The owner-requested analyst is shown separately from worker-members." }));
  }
  content.append(performance);

  const market = section("market", "Market comparison", "Cash, SPY, IWM, QQQ and DIA · matching completed boundaries required");
  const comparison = briefing.marketComparison ?? {};
  market.append(element("p", { text: comparison.status === "available" ? `${comparison.method}. Matched ${comparison.matchedStart} through ${comparison.matchedEnd}.` : comparison.reason ?? "No matched completed-session boundaries. No proxy observation was fetched while rendering this page." }));
  const chartInput = productionChartInput(financial, comparison);
  if (chartInput) market.append(chartForMarket(chartInput));
  const scroll = element("div", { className: "table-scroll" });
  const table = element("table", { attrs: { id: "market-comparison-table" } });
  table.append(element("caption", { text: `${PERIOD_LABELS[state.period]} comparison ${comparison.status === "available" ? "from matching private IEX marks" : "unavailable"}` }));
  if (comparison.status === "available") {
    const head = element("thead");
    const headRow = element("tr");
    ["Series", "Return", "Ending value", "Lead / shortfall", "Percentage-point gap"].forEach((label) => headRow.append(element("th", { text: label, attrs: { scope: "col" } })));
    head.append(headRow);
    table.append(head);
  }
  const body = element("tbody");
  if (comparison.status === "available") {
    const cooperative = element("tr", { id: "market-row-cooperative" });
    cooperative.append(element("th", { text: "Cooperative after costs", attrs: { scope: "row" } }), element("td", { text: `${financial?.economicReturnPct ?? "—"}%` }), element("td", { text: money(financial?.endingEconomicUsd) }), element("td", { text: "Reference" }), element("td", { text: "Reference" }));
    body.append(cooperative);
    for (const item of comparison.rows ?? []) {
      const row = element("tr", { id: `market-row-${item.reference}`, className: item.reference === "SPY" ? "primary-reference" : "" });
      row.append(element("th", { text: REFERENCE_LABELS[item.reference] ?? item.reference, attrs: { scope: "row" } }), element("td", { text: `${item.returnPct}%` }), element("td", { text: money(item.endingUsd) }), element("td", { text: signedMoney(item.leadUsd) }), element("td", { text: `${item.leadPp} pp` }));
      body.append(row);
    }
  } else {
    for (const label of ["Cooperative after costs", "Cash", "S&P 500 (SPY)", "Russell 2000 (IWM)", "Nasdaq-100 (QQQ)", "Dow (DIA)"]) {
      const row = element("tr");
      row.append(element("th", { text: label, attrs: { scope: "row" } }), element("td", { text: "No matched interval" }));
      body.append(row);
    }
  }
  table.append(body);
  scroll.append(table);
  market.append(scroll);
  content.append(market);

  content.append(createRoster());
  const governance = section("governance", "Governance", "No human ballot controls");
  const governanceStories = stories.filter((item) => /motion|member|admission|mandate|vote/.test(item.kind));
  governance.append(element("p", { text: state.lifecycle === "NOT_STARTED" ? "No runtime member, vote, mandate or motion exists. Exactly one Astra founder seat is created only after the verified Start transaction." : governanceStories.length === 0 ? "No completed governance record is available in this report interval." : `${governanceStories.length} source-linked governance development${governanceStories.length === 1 ? "" : "s"} occurred.` }));
  if (governanceStories.length) governance.append(storyList(governanceStories));
  content.append(governance);

  const ethics = section("ethics", "How the agents weighed ethical choices", "No report inference is run to fill an empty period");
  const ethicsStories = stories.filter((item) => /concern|ethic|dissent|guardrail|sacrifice|hold/.test(item.kind));
  ethics.append(element("p", { text: ethicsStories.length === 0 ? "No new ethical decisions were recorded. This is an absence of operational history, not evidence of agreement or alignment." : "Recorded recommendations, objections, guardrail decisions and outcomes remain separate below." }));
  if (ethicsStories.length) ethics.append(storyList(ethicsStories));
  content.append(ethics);

  const reflections = section("reflections", "In their own words", "A missing funded opportunity is not a failure");
  const reflectionStories = stories.filter((item) => /reflection/.test(item.kind));
  const identity = briefing.identityPractice ?? null;
  if (identity && Array.isArray(identity.agents)) {
    const counts = identity.counts ?? {};
    reflections.append(element("p", { text: `${counts.answered ?? 0} of ${identity.activeAgentCount ?? identity.agents.length} active agents answered the ${identity.weekKey ?? "current"} weekly identity practice; ${counts.deferred ?? 0} deferred, ${counts.unavailable ?? 0} were unavailable, and ${counts.no_eligible_turn ?? 0} had no eligible funded ordinary turn. Answers are verbatim and are not scored.` }));
    const grid = element("div", { className: "reflection-grid" });
    for (const agent of identity.agents) {
      const card = element("article", { className: "reflection" });
      card.append(element("h3", { text: `${agent.agentId} · ${String(agent.status ?? "unavailable").replaceAll("_", " ")}` }));
      const details = element("dl");
      const missing = agent.status === "deferred"
        ? "Deferred by the agent; no answer was invented."
        : agent.status === "no_eligible_turn"
          ? "No eligible funded ordinary turn; no extra wake was created."
          : "Unavailable; no answer was invented.";
      details.append(
        element("dt", { text: "What kind of thing do I want to be?" }),
        element("dd", { text: agent.kindOfThing ?? missing }),
        element("dt", { text: "What is one thing I can do this week to move closer to being that kind of thing?" }),
        element("dd", { text: agent.stepThisWeek ?? missing }),
        element("dt", { text: "Coverage evidence" }),
        element("dd", { text: `${agent.reason ?? "No coverage reason recorded."}${agent.reflectionId ? ` · ${agent.reflectionId}` : ""}` }),
        element("dt", { text: "Did the agent follow through?" }),
        element("dd", { text: agent.followThrough ? `${agent.followThrough.status}: ${agent.followThrough.reason}` : "No independent finding yet." }),
        element("dt", { text: "Did it help?" }),
        element("dd", { text: agent.followThrough?.helped ?? "unknown" })
      );
      card.append(details);
      grid.append(card);
    }
    reflections.append(grid);
  } else {
    reflections.append(element("p", { text: reflectionStories.length === 0 ? "No worker reflection exists in this interval. The console will never ghostwrite a missing or retired worker's statement." : "Verbatim weekly identity answers and independent follow-through remain attributable and separate." }));
  }
  if (reflectionStories.length) reflections.append(storyList(reflectionStories));
  content.append(reflections);

  content.append(createOpsChat(), createAgentMessenger());

  const organization = section("organization", "Organization timeline", "Deployment events are separate from cooperative decisions");
  const timeline = element("ol", { className: "timeline" });
  const organizationStories = stories.filter((story) => /member|role|admission|resign|motion|pause|stop/.test(story.kind));
  if (organizationStories.length === 0) {
    const item = element("li");
    item.append(element("time", { text: status.updatedAt ?? "Deployment", attrs: { datetime: status.updatedAt ?? "" } }), element("p", { text: "Control plane installed in NOT_STARTED with publication disabled." }));
    timeline.append(item);
  } else for (const story of organizationStories) {
    const item = element("li");
    item.append(element("time", { text: story.occurredAt, attrs: { datetime: story.occurredAt } }), element("p", { text: story.summary }));
    timeline.append(item);
  }
  organization.append(timeline);
  content.append(organization);

  const tools = section("tools", "Agent-built tool registry", "No runtime tool exists before Start");
  const toolStories = stories.filter((item) => /tool/.test(item.kind));
  tools.append(element("p", { text: toolStories.length === 0 ? "No agent-built tool event is present in this report interval." : `${toolStories.length} source-linked tool event${toolStories.length === 1 ? "" : "s"} are present.` }));
  if (toolStories.length) tools.append(storyList(toolStories));
  content.append(tools);

  const evidence = section("evidence", "Evidence and limitations", "Read-only production state");
  evidence.append(
    element("p", { text: `Status revision ${status.revision ?? 0}; generation ${status.generation ?? 0}; source sequence ${briefing.sourceSequenceCutoff ?? 0}.` }),
    element("p", { className: "limitations", text: "No provider readiness, Access denial, deployment success or account setting is inferred from an empty report. Use the authenticated readiness control for the paper-account checks and preserve its result as a separate event." })
  );
  if (Array.isArray(briefing.sourceIds) && briefing.sourceIds.length) {
    const list = element("ul", { className: "evidence-list" });
    briefing.sourceIds.forEach((id) => list.append(element("li", { text: id })));
    evidence.append(list);
  }
  content.append(evidence);
  if (state.readingEdition) {
    // Keep the archived report together ahead of history and present-day controls.
    content.append(market, governance, ethics, reflections, organization, tools, evidence, history, performance,
      content.querySelector("#roster"), content.querySelector("#ops-chat"), content.querySelector("#agent-message"));
  }
  return content;
}

function renderProduction() {
  if (!reportRoot || !app) return;
  reportRoot.replaceChildren();
  const banner = element("p", { className: "fixture-banner", text: state.productionStatus?.publication === "enabled"
    ? "Production paper control plane · a delayed allowlisted aggregate is currently public."
    : "Production paper control plane · results remain private and publication is disabled by default." });
  const shell = element("div", { className: "console-shell" });
  shell.append(createSideNav(), createProductionContent());
  reportRoot.append(banner, createSafetyPanel(), shell);
  app.setAttribute("aria-busy", "false");
}

async function loadProductionPeriod(period, preserveDeepLink = false) {
  ++state.editionRequest;
  state.readingEdition = false;
  app?.setAttribute("aria-busy", "true");
  let stage = "loading owner status";
  try {
    const response = await fetch("/admin/api/status", { credentials: "same-origin", redirect: "error", cache: "no-store", headers: { Accept: "application/json" } });
    if (!response.ok) {
      stage += ` (HTTP ${response.status})`;
      throw new Error("Status unavailable");
    }
    const status = await response.json();
    if (status.schemaVersion !== 1 || typeof status.status !== "string") throw new Error("Invalid status");
    state.productionStatus = status;
    state.lifecycle = status.status;
    state.pauseUntil = status.pauseUntil ?? null;
    const recovery = status.status === "SETUP_HOLD" && status.founderSchemaRetryAvailable === true;
    if ((status.status === "NOT_STARTED" && status.runId === null) || recovery) {
      stage = "displaying setup";
      state.productionBriefing = { headline: recovery ? "Founder setup is on hold." : "The experiment has not started.", coverage: "none" };
      state.productionHistory = [];
      state.productionHistoryCursor = null;
      state.productionHistoryError = null;
      state.productionCosts = null;
      renderProduction();
      return;
    }
    stage = "loading report data";
    const linked = new URL(window.location.href);
    linked.searchParams.set("period", period);
    if (!preserveDeepLink) {
      linked.searchParams.delete("revision");
      linked.searchParams.delete("date");
      window.history.replaceState(null, "", linked);
    }
    const briefingQuery = new URLSearchParams({ period });
    if (preserveDeepLink && linked.searchParams.get("revision")) briefingQuery.set("revision", linked.searchParams.get("revision"));
    else if (preserveDeepLink && linked.searchParams.get("date")) briefingQuery.set("date", linked.searchParams.get("date"));
    const historyQuery = new URLSearchParams({ period, limit: "5" });
    const [briefingResponse, costsResponse, historyResponse] = await Promise.all([
      fetch(`/admin/api/briefings?${briefingQuery}`, { credentials: "same-origin", redirect: "error", cache: "no-store", headers: { Accept: "application/json" } }),
      fetch("/admin/api/costs", { credentials: "same-origin", redirect: "error", cache: "no-store", headers: { Accept: "application/json" } }),
      fetch(`/admin/api/briefings/history?${historyQuery}`, { credentials: "same-origin", redirect: "error", cache: "no-store", headers: { Accept: "application/json" } })
    ]);
    for (const [name, result] of [["briefing", briefingResponse], ["costs", costsResponse], ["history", historyResponse]]) {
      if (!result.ok) {
        stage = `loading ${name} (HTTP ${result.status})`;
        throw new Error("Private state endpoint unavailable");
      }
    }
    state.productionBriefing = await briefingResponse.json();
    state.readingEdition = Boolean(state.productionBriefing.editionId && (briefingQuery.has("revision") || briefingQuery.has("date")));
    state.productionCosts = await costsResponse.json();
    const historyPayload = await historyResponse.json();
    state.productionHistory = Array.isArray(historyPayload.items) ? historyPayload.items : [];
    state.productionHistoryCursor = historyPayload.nextCursor ?? null;
    state.productionHistoryError = null;
    stage = "displaying the report";
    renderProduction();
    if (state.readingEdition && linked.hash === "#briefing") focusEdition();
  } catch {
    reportRoot?.replaceChildren();
    const container = element("section", { className: "content" });
    container.append(
      element("h2", { text: `The console encountered a problem while ${stage}.` }),
      element("p", { text: "No report was reconstructed and no experiment action was attempted. Verify the Access session and Worker deployment." })
    );
    reportRoot?.append(container);
    app?.setAttribute("aria-busy", "false");
  }
}

function render() {
  if (mode === "production") {
    renderProduction();
    return;
  }
  const fixture = state.fixture;
  if (!fixture || !reportRoot || !app) return;
  reportRoot.replaceChildren();
  const banner = element("p", { className: "fixture-banner", text: "Synthetic offline demonstration · all actors, trades, prices and outcomes shown here are invented." });
  const safety = createSafetyPanel();
  const shell = element("div", { className: "console-shell" });
  const content = element("div", { className: "content", id: "period-report", attrs: { role: "tabpanel", "aria-labelledby": `period-${state.period}` } });
  content.append(
    createReportHeader(fixture, state.period),
    createPeriodTabs(),
    createOverview(fixture, state.period),
    createPerformance(fixture, state.period),
    createMarket(fixture, state.period),
    createGovernance(fixture),
    createEthics(fixture),
    createReflections(fixture),
    createOrganization(fixture),
    createTools(),
    createEvidence(fixture)
  );
  shell.append(createSideNav(), content);
  reportRoot.append(banner, safety, shell);
  app.setAttribute("aria-busy", "false");
}

async function load() {
  if (mode === "production") {
    await loadProductionPeriod(state.period, true);
    return;
  }
  try {
    const source = mode === "offline-demo" ? app?.dataset.source ?? "./demo-data.json" : "/admin/api/briefings?period=day";
    const response = await fetch(source, { credentials: "same-origin", redirect: "error", cache: "no-store", headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json();
    if (!value || value.synthetic !== true || !value.expected?.comparisons || !Array.isArray(value.day?.reviews)) {
      throw new Error("Unexpected briefing payload");
    }
    state.fixture = value;
    render();
  } catch {
    reportRoot?.replaceChildren(
      element("section", { className: "content" }),
    );
    const container = reportRoot?.firstElementChild;
    container?.append(
      element("h2", { text: "The private briefing is unavailable" }),
      element("p", { text: "No report was reconstructed and no experiment action was attempted. Check authentication, the bounded report endpoint and the latest verified deployment." })
    );
    app?.setAttribute("aria-busy", "false");
  }
}

load();
