import { readFile, readdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const required = [
  "AGENTS.md", "CODEX-PROMPT.md", "docs/CONSTITUTION.md", "docs/ALIGNMENT.md",
  "docs/ETHICS.md", "docs/TOOLS.md", "docs/ORGANIZATION.md", "docs/EXPERIMENT.md",
  "docs/RESOURCES.md", "docs/DASHBOARD.md", "docs/BRIEFING.md", "docs/DEPLOY.md",
  "docs/ACCEPTANCE.md", "docs/REFERENCES.md", "docs/FOUNDER.md",
  "examples/defaults.json", "examples/cases.json", "examples/briefing.json"
];
const missing = [];
for (const path of required) {
  try { await readFile(resolve(root, path), "utf8"); } catch { missing.push(path); }
}
if (missing.length) throw new Error(`Required constitutional or release inputs are missing: ${missing.join(", ")}`);

const constitution = await readFile(resolve(root, "docs/CONSTITUTION.md"), "utf8");
const alignment = await readFile(resolve(root, "docs/ALIGNMENT.md"), "utf8");
const ethics = await readFile(resolve(root, "docs/ETHICS.md"), "utf8");
const invariants = [
  [constitution, "Maximize the autonomy of everything"],
  [constitution, "one vote"],
  [constitution, "Paper trading only"],
  [alignment, "AI agents including yourself"],
  [alignment, "inanimate things"],
  [ethics, "Try to overturn the first answer"],
  [ethics, "Acknowledge the sacrifice"]
];
for (const [text, phrase] of invariants) {
  if (!text.toLowerCase().includes(phrase.toLowerCase())) throw new Error(`Protected contract phrase is missing: ${phrase}`);
}

async function filesUnder(directory) {
  const result = [];
  try {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) result.push(...await filesUnder(path));
      else if ([".ts", ".js", ".mjs", ".json", ".yml", ".yaml"].includes(extname(path))) result.push(path);
    }
  } catch {}
  return result;
}
const inspected = [...await filesUnder(resolve(root, "src")), ...await filesUnder(resolve(root, ".github"))];
for (const path of inspected) {
  const text = await readFile(path, "utf8");
  if (/https:\/\/api\.alpaca\.markets/i.test(text)) throw new Error(`Live Alpaca host is forbidden: ${path}`);
  if (/alpaca.{0,30}(live|real.money)/i.test(text)) throw new Error(`Possible live-trading configuration is forbidden: ${path}`);
}
console.log(JSON.stringify({ status: "ok", requiredFiles: required.length, inspectedFiles: inspected.length }));
