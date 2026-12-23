import { access, readFile } from "node:fs/promises";

const publicUrl = process.env.TRADEBOT_PUBLIC_URL;
const workerUrl = process.env.TRADEBOT_WORKER_URL;
const expectedBuildId = process.env.TRADEBOT_EXPECTED_BUILD_ID;
if (!publicUrl && !workerUrl) {
  await access(new URL("../dist/public/index.html", import.meta.url));
  const html = await readFile(new URL("../dist/public/index.html", import.meta.url), "utf8");
  if (!html.includes("Paper trading") || !html.includes("not started")) throw new Error("Public prelaunch artifact is not safely labeled");
  console.log(JSON.stringify({ mode: "artifact", status: "ok", providerCalls: 0 }));
  process.exit(0);
}

for (const value of [publicUrl, workerUrl].filter(Boolean)) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error(`Unsafe smoke URL: ${url.origin}`);
}
const checks = [];
if (publicUrl) {
  const response = await fetch(publicUrl, { redirect: "manual" });
  checks.push({ surface: "public", status: response.status, url: publicUrl });
  if (!response.ok) throw new Error(`Public smoke failed: ${response.status}`);
}
if (workerUrl) {
  const root = new URL(workerUrl);
  if (!/^tradebot\.[a-z0-9-]+\.workers\.dev$/i.test(root.hostname)) throw new Error("Worker smoke target must be the pinned tradebot workers.dev origin");
  const versionUrl = new URL("/version.json", root);
  // During propagation an edge can still serve the starter or the previous build.
  let version;
  for (let attempt = 1; attempt <= 7; attempt++) {
    const response = await fetch(versionUrl, {
      redirect: "manual", headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`Worker version smoke failed: ${response.status}`);
    const body = await response.text();
    version = body.trim() === "Hello World!" ? null : JSON.parse(body);
    if (version && (!expectedBuildId || version.buildId === expectedBuildId)) {
      checks.push({ surface: "worker-version", status: response.status, url: versionUrl.href, attempt });
      break;
    }
    if (attempt === 7) throw new Error("Expected Worker revision did not propagate within 30 seconds");
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  if (version.application !== "tradebot" || version.worker !== "tradebot" || version.deploymentDefault !== "NOT_STARTED" || version.publicationDefault !== "disabled") {
    throw new Error("Worker version is not the locked Trade Bot prelaunch release");
  }
  if (expectedBuildId && version.buildId !== expectedBuildId) throw new Error(`Deployed build mismatch: expected ${expectedBuildId}`);

  const summaryUrl = new URL("/summary.json", root);
  const summaryResponse = await fetch(summaryUrl, { redirect: "manual", headers: { Accept: "application/json" } });
  if (!summaryResponse.ok) throw new Error(`Worker summary smoke failed: ${summaryResponse.status}`);
  const summary = await summaryResponse.json();
  if (summary.enabled !== false || summary.aggregate !== null || summary.simulation !== true) throw new Error("Public summary is not disabled and empty");
  checks.push({ surface: "disabled-summary", status: summaryResponse.status, enabled: false });

  const foreign = await fetch(summaryUrl, { redirect: "manual", headers: { Origin: "https://attacker.invalid" } });
  if (foreign.status !== 403) throw new Error(`Foreign-origin summary was not refused: ${foreign.status}`);
  checks.push({ surface: "foreign-origin", status: foreign.status });

  const admin = await fetch(new URL("/admin", root), { redirect: "manual", headers: { Accept: "text/html" } });
  const accessRedirect = admin.status >= 300 && admin.status < 400 && (admin.headers.get("location") ?? "").includes("cloudflareaccess.com");
  if (![401, 403, 503].includes(admin.status) && !accessRedirect) throw new Error(`Anonymous admin was not refused: ${admin.status}`);
  checks.push({ surface: "anonymous-admin", status: admin.status, refused: true });
}
console.log(JSON.stringify({ mode: "external-read-only", checks, mutations: 0, activationAttempted: false }));
