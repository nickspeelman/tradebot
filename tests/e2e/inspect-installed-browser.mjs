import { access, mkdir, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const root = resolve(import.meta.dirname, "..", "..");
const output = resolve(root, "test-results", "manual-inspection");
const candidates = [
  process.env.TRADEBOT_BROWSER_EXECUTABLE,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
].filter(Boolean);

let executablePath;
for (const candidate of candidates) {
  try {
    await access(candidate);
    executablePath = candidate;
    break;
  } catch {
    // Try the next locally installed browser. No download is attempted.
  }
}
if (!executablePath) throw new Error("No installed Chrome or Edge executable was found");

await mkdir(output, { recursive: true });
const server = spawn(process.execPath, ["scripts/serve-demo.mjs", "--ci"], {
  cwd: root,
  stdio: "ignore",
  windowsHide: true
});

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch("http://127.0.0.1:4173/healthz");
      if (response.ok) return;
    } catch {
      // The bounded retry exists only while the local fixture server starts.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error("Offline fixture server did not become ready");
}

const evidence = [];
let browser;
try {
  await waitForServer();
  browser = await chromium.launch({ executablePath, headless: true });
  for (const width of [360, 768, 1440]) {
    const context = await browser.newContext({ viewport: { width, height: width === 360 ? 800 : 1000 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    await page.goto("http://127.0.0.1:4173/admin/", { waitUntil: "networkidle" });
    await page.getByText("Synthetic offline demonstration", { exact: false }).first().waitFor();
    for (const period of ["Day", "Week", "Month", "Quarter", "Year"]) {
      await page.getByRole("tab", { name: period }).click();
      if (await page.getByRole("tab", { name: period }).getAttribute("aria-selected") !== "true") throw new Error(`${period} tab did not select`);
    }
    await page.getByRole("button", { name: "Pause 48 hours" }).click();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 1) throw new Error(`${width}px layout overflowed by ${overflow}px`);
    const screenshot = resolve(output, `admin-${width}.png`);
    await page.screenshot({ path: screenshot, fullPage: true });
    evidence.push({ width, overflow, screenshot, pauseState: await page.locator("#lifecycle-status").textContent() });
    await context.close();
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  let summaryRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/summary.json") summaryRequests += 1;
  });
  await page.goto("http://127.0.0.1:4173/", { waitUntil: "networkidle" });
  if (summaryRequests !== 0) throw new Error("Public load automatically requested the Worker summary");
  await page.getByRole("button", { name: "View published results" }).click();
  await page.getByText("The operator has not enabled public results", { exact: false }).waitFor();
  if (summaryRequests !== 1) throw new Error(`Expected one explicit summary request, saw ${summaryRequests}`);
  const screenshot = resolve(output, "public-1440.png");
  await page.screenshot({ path: screenshot, fullPage: true });
  evidence.push({ surface: "public", automaticSummaryRequests: 0, explicitSummaryRequests: summaryRequests, screenshot });
  await context.close();

  const productionContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const productionPage = await productionContext.newPage();
  const productionIndex = (await readFile(resolve(root, "dist", "admin", "index.html"), "utf8"))
    .replace('data-mode="offline-demo"', 'data-mode="production"');
  const productionCss = await readFile(resolve(root, "dist", "admin", "assets", "admin.css"), "utf8");
  const productionJs = await readFile(resolve(root, "dist", "admin", "assets", "admin.js"), "utf8");
  await productionPage.route("https://tradebot.example/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/admin/" && request.method() === "GET") return route.fulfill({ contentType: "text/html", body: productionIndex });
    if (url.pathname === "/admin/assets/admin.css") return route.fulfill({ contentType: "text/css", body: productionCss });
    if (url.pathname === "/admin/assets/admin.js") return route.fulfill({ contentType: "text/javascript", body: productionJs });
    if (url.pathname === "/admin/api/status") return route.fulfill({ json: {
      schemaVersion: 1, status: "NOT_STARTED", revision: 0, generation: 0, updatedAt: "2026-12-22T12:00:00Z",
      startingBalanceUsd: "100000.00", publication: "disabled", nextAction: "Run readiness, review restrictions, then explicitly Start.",
      providerReadiness: { alpacaPaper: true, openai: true, access: true }
    } });
    if (url.pathname === "/admin/api/briefings") return route.fulfill({ json: {
      schemaVersion: 1, period: url.searchParams.get("period"), state: "NOT_STARTED", synthetic: false, coverage: "none",
      asOf: "2026-12-22T12:00:00Z", headline: "The experiment has not started.", stories: [], charts: [],
      marketComparison: { status: "unavailable", reason: "No matched completed-session boundaries." }, sourceSequenceCutoff: 1
    } });
    if (url.pathname === "/admin/api/briefings/history") return route.fulfill({ json: {
      schemaVersion: 1, runId: null, period: url.searchParams.get("period"), items: [], nextCursor: null, liveGenerationTriggered: false
    } });
    if (url.pathname === "/admin/api/costs") return route.fulfill({ json: {
      schemaVersion: 1, scheduleVersion: "2026-12-22.1", items: [], perParticipant: [], creditsIncreaseCeiling: false, paidModelMonthlyUsd: "1.00"
    } });
    if (url.pathname === "/admin/api/readiness" && request.method() === "POST") return route.fulfill({ json: {
      ready: false, cleanOpeningAccount: true, restrictionsEffective: false,
      proposedConfigurationPatch: { max_margin_multiplier: "1", no_shorting: true }, writes: 0, activationAttempted: false
    } });
    return route.fulfill({ status: 404, json: { error: "NOT_FOUND" } });
  });
  await productionPage.goto("https://tradebot.example/admin/", { waitUntil: "networkidle" });
  await productionPage.getByRole("heading", { name: "The experiment has not started." }).waitFor();
  await productionPage.getByRole("button", { name: "Check readiness" }).click();
  await productionPage.getByRole("button", { name: "Apply restrictions and Start" }).waitFor();
  await productionPage.getByText("max_margin_multiplier", { exact: false }).waitFor();
  const productionScreenshot = resolve(output, "production-not-started-1440.png");
  await productionPage.screenshot({ path: productionScreenshot, fullPage: true });
  evidence.push({ surface: "production-not-started", readinessWrites: 0, startClicked: false, restrictionDisclosureVisible: true, screenshot: productionScreenshot });
  await productionContext.close();
  console.log(JSON.stringify({ browser: executablePath, evidence }, null, 2));
} finally {
  await browser?.close();
  server.kill();
}
