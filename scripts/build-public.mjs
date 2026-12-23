import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = resolve(root, "web", "public");
const output = resolve(root, "dist", "public");
const requestedOrigin = (process.env.TRADEBOT_WORKER_ORIGIN ?? "").trim();

function validateWorkerOrigin(value) {
  if (!value) return "";
  const url = new URL(value);
  const localDemo = (url.hostname === "127.0.0.1" || url.hostname === "localhost") && url.protocol === "http:";
  const production = url.protocol === "https:" && /^tradebot\.[a-z0-9-]+\.workers\.dev$/i.test(url.hostname);
  if ((!localDemo && !production) || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("TRADEBOT_WORKER_ORIGIN must be an exact workers.dev HTTPS origin");
  }
  return url.origin;
}

await mkdir(output, { recursive: true });
await cp(source, output, { recursive: true, force: true });
const workerOrigin = validateWorkerOrigin(requestedOrigin);
const indexPath = resolve(output, "index.html");
const index = await readFile(indexPath, "utf8");
await writeFile(indexPath, index.replaceAll("__TRADEBOT_WORKER_ORIGIN__", workerOrigin), "utf8");
await writeFile(resolve(output, ".nojekyll"), "", "utf8");
await writeFile(resolve(output, "CNAME"), "tradebot.nickspeelman.com\n", "utf8");
await writeFile(resolve(output, "version.json"), `${JSON.stringify({
  schemaVersion: 1,
  commit: process.env.GITHUB_SHA ?? "local",
  publicOrigin: "https://tradebot.nickspeelman.com",
  workerOriginConfigured: Boolean(workerOrigin)
}, null, 2)}\n`, "utf8");

console.log(`Built static public site at ${output}`);
console.log(workerOrigin ? `Pinned owner link to ${workerOrigin}` : "Worker origin unavailable; anonymous summary button remains hidden");
