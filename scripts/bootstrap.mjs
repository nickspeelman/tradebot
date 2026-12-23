import { readFile } from "node:fs/promises";

const apply = process.argv.includes("--apply");
const repo = "nickspeelman/tradebot";
const hostname = "tradebot.nickspeelman.com";
const plan = {
  repository: repo,
  pagesSource: "GitHub Actions",
  customDomain: hostname,
  worker: "existing tradebot only",
  environment: "tradebot-production",
  initialState: "NOT_STARTED",
  publication: "disabled",
  dns: { ownerActionOnly: true, type: "CNAME", name: "tradebot", data: "nickspeelman.github.io" },
  secrets: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"].map((name) => ({ name, value: "[not read]" }))
};
if (!apply) {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}
const marker = process.env.TRADEBOT_BOOTSTRAP_CONFIRMED;
if (marker !== "nickspeelman/tradebot:main") {
  throw new Error("Apply is intentionally gated. Set TRADEBOT_BOOTSTRAP_CONFIRMED=nickspeelman/tradebot:main only in an authorized trusted administration session.");
}
const workflow = await readFile(new URL("../.github/workflows/pages.yml", import.meta.url), "utf8");
if (!workflow.includes("deploy-pages")) throw new Error("Pages workflow is not ready");
console.log(JSON.stringify({ ...plan, result: "configuration files verified; external settings remain owner/GitHub administration actions", mutatedExternalState: false }, null, 2));
