import { readFile, readdir } from "node:fs/promises";
import { relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const directory = resolve(root, "dist/public");
const allowed = new Set(["index.html", "styles.css", "app.js", "CNAME", ".nojekyll", "version.json"]);
const entries = await readdir(directory, { withFileTypes: true });
const unexpected = entries.filter((entry) => !entry.isFile() || !allowed.has(entry.name)).map((entry) => entry.name);
if (unexpected.length) throw new Error(`Unexpected public artifact entries: ${unexpected.join(", ")}`);
const forbidden = [
  /ALPACA_PAPER_KEY/i, /OPENAI_API_KEY/i, /CLOUDFLARE_API_TOKEN/i,
  /Cf-Access-Jwt-Assertion/i, /private conversation/i, /paper-api\.alpaca\.markets/i,
  /\/admin\/api\//i
];
for (const entry of entries) {
  if (!entry.isFile()) continue;
  const path = resolve(directory, entry.name);
  const content = await readFile(path, "utf8");
  for (const pattern of forbidden) if (pattern.test(content)) throw new Error(`Forbidden private material in ${relative(root, path)}: ${pattern}`);
}
const html = await readFile(resolve(directory, "index.html"), "utf8");
if (!/Paper trading/i.test(html) || !/not started/i.test(html)) throw new Error("Public page must be clearly labeled as an unstarted paper simulation");
console.log(JSON.stringify({ status: "ok", files: entries.map((entry) => entry.name).sort() }));
