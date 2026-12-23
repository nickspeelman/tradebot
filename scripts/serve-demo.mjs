import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const publicRoot = resolve(root, "dist", "public");
const adminRoot = resolve(root, "dist", "admin");
const host = "127.0.0.1";
const port = Number(process.env.TRADEBOT_DEMO_PORT ?? 4173);
const quiet = process.argv.includes("--ci");

const mime = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

function send(response, status, headers, body) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(body);
}

function safeFile(base, relative) {
  const candidate = resolve(base, relative);
  if (candidate !== base && !candidate.startsWith(`${base}${sep}`)) throw new Error("Path escapes demo root");
  return candidate;
}

async function fileResponse(request, response, base, relative, injectDemoOrigin = false) {
  let file = safeFile(base, relative);
  const info = await stat(file);
  if (info.isDirectory()) file = safeFile(file, "index.html");
  let body = await readFile(file);
  if (injectDemoOrigin && extname(file) === ".html") {
    const html = body.toString("utf8").replace(
      /(<meta name="tradebot-worker-origin" content=")[^"]*(")/,
      `$1http://${host}:${port}/$2`
    );
    body = Buffer.from(html);
  }
  send(response, 200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream" }, body);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? "/", `http://${host}:${port}`);
    if (request.method !== "GET" && request.method !== "HEAD") {
      send(response, 405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" }, "Method not allowed");
      return;
    }
    if (url.pathname === "/healthz") {
      send(response, 200, { "Content-Type": "text/plain; charset=utf-8" }, "ok");
      return;
    }
    if (url.pathname === "/summary.json") {
      send(response, 200, {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": `http://${host}:${port}`,
        Vary: "Origin"
      }, JSON.stringify({ schemaVersion: 1, enabled: false, asOf: null, simulation: true, aggregate: null }));
      return;
    }
    const decoded = decodeURIComponent(url.pathname);
    if (decoded === "/admin") {
      response.writeHead(308, { Location: "/admin/", "Cache-Control": "no-store" });
      response.end();
      return;
    }
    if (decoded.startsWith("/admin/")) {
      const relative = decoded.slice("/admin/".length) || "index.html";
      await fileResponse(request, response, adminRoot, relative);
      return;
    }
    const relative = decoded.slice(1) || "index.html";
    await fileResponse(request, response, publicRoot, relative, true);
  } catch {
    send(response, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found");
  }
});

export default async function startDemo() {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const stop = await startDemo();
  if (!quiet) console.log(`Trade Bot offline demo: http://${host}:${port}/admin/`);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);
}
