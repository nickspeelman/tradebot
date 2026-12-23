const meta = document.querySelector('meta[name="tradebot-worker-origin"]');
const workerOrigin = meta?.getAttribute("content")?.trim() ?? "";
const ownerLink = document.querySelector("#owner-link");
const summaryButton = document.querySelector("#summary-button");
const status = document.querySelector("#summary-status");
const summary = document.querySelector("#summary");

function allowedOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function localDemoOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  } catch {
    return false;
  }
}

const originReady = allowedOrigin(workerOrigin) || localDemoOrigin(workerOrigin);
if (originReady && ownerLink instanceof HTMLAnchorElement) {
  ownerLink.href = new URL("/admin/", workerOrigin).toString();
  ownerLink.removeAttribute("aria-disabled");
}
if (originReady && summaryButton instanceof HTMLButtonElement) summaryButton.hidden = false;

function validSummary(value) {
  if (!value || typeof value !== "object" || value.schemaVersion !== 1 || typeof value.enabled !== "boolean") return false;
  if (!value.enabled) return value.aggregate === null && (value.asOf === null || typeof value.asOf === "string");
  const money = /^(?:0|[1-9]\d*)(?:\.\d{1,8})?$/;
  return typeof value.asOf === "string" && Number.isFinite(Date.parse(value.asOf)) &&
    money.test(value.economicEquityUsd) && money.test(value.grossEquityUsd) &&
    Number.isSafeInteger(value.sessions) && value.sessions > 0 &&
    value.aggregate && typeof value.aggregate === "object" &&
    money.test(value.aggregate.cumulativeFeesUsd) && money.test(value.aggregate.cumulativeOperationsUsd) &&
    value.methodology === "reconciled-paper-account-session-snapshot-v1";
}

function addMeasure(list, label, value) {
  const wrapper = document.createElement("div");
  const term = document.createElement("dt");
  const definition = document.createElement("dd");
  term.textContent = label;
  definition.textContent = value;
  wrapper.append(term, definition);
  list.append(wrapper);
}

function renderSummary(value) {
  if (!(summary instanceof HTMLElement)) return;
  summary.replaceChildren();
  if (!value.enabled) {
    const text = document.createElement("p");
    text.textContent = "The operator has not enabled public results. No private state was requested.";
    summary.append(text);
    summary.hidden = false;
    return;
  }
  const heading = document.createElement("h3");
  heading.textContent = "Published aggregate";
  const list = document.createElement("dl");
  addMeasure(list, "As of", value.asOf);
  addMeasure(list, "Economic equity", `$${value.economicEquityUsd}`);
  addMeasure(list, "Gross paper equity", `$${value.grossEquityUsd}`);
  addMeasure(list, "Cumulative simulated fees", `$${value.aggregate.cumulativeFeesUsd}`);
  addMeasure(list, "Cumulative model operations", `$${value.aggregate.cumulativeOperationsUsd}`);
  addMeasure(list, "Completed sessions", String(value.sessions));
  addMeasure(list, "Method", "Reconciled completed-session snapshots");
  summary.append(heading, list);
  summary.hidden = false;
}

summaryButton?.addEventListener("click", async () => {
  if (!originReady || !(summaryButton instanceof HTMLButtonElement)) return;
  summaryButton.disabled = true;
  if (status) status.textContent = "Requesting the delayed public projection…";
  try {
    const response = await fetch(new URL("/summary.json", workerOrigin), {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: { Accept: "application/json" }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json();
    if (!validSummary(value)) throw new Error("Unexpected response shape");
    renderSummary(value);
    if (status) status.textContent = value.enabled
      ? `Projection retrieved. Public data timestamp: ${value.asOf}.`
      : "Projection retrieved. Public results remain disabled.";
  } catch {
    if (status) status.textContent = "Published results are unavailable. The static research description remains available.";
  } finally {
    summaryButton.disabled = false;
  }
});
