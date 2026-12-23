import { readFile } from "node:fs/promises";

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const wrangler = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const failures = [];
if (pkg.name !== "tradebot" || pkg.private !== true) failures.push("package identity must be private tradebot");
if (!/"name"\s*:\s*"tradebot"/.test(wrangler)) failures.push("Worker name must be tradebot");
if (!/"workers_dev"\s*:\s*true/.test(wrangler)) failures.push("workers.dev must remain enabled");
if (/custom_domain|routes?\s*:/i.test(wrangler)) failures.push("Worker custom routes are forbidden");
if (!/NOT_STARTED/.test(wrangler) || !/"PUBLICATION_DEFAULT"\s*:\s*"disabled"/.test(wrangler)) failures.push("deployment must default to locked and unpublished");
if (failures.length) throw new Error(failures.join("; "));
console.log(JSON.stringify({ status: "ready", worker: "tradebot", state: "NOT_STARTED", publication: "disabled", credentialsRead: false, providerCalls: 0 }));
