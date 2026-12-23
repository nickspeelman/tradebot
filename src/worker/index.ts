import { ADMIN_CSS, ADMIN_JS } from "../generated/admin-assets";
import { adminSecurityHeaders, renderAdminHtml } from "./admin-ui";
import { AccessConfigurationError, AccessDeniedError, authenticateOwner, requireMutationProtection } from "./auth";
import { FundCoordinator } from "./coordinator";
import type { TradeBotEnv } from "./types";

export { FundCoordinator };

const FUND_NAME = "tradebot-primary-fund-v1";

function publicCache(): Cache {
  return (caches as CacheStorage & { readonly default: Cache }).default;
}

function response(body: BodyInit | null, status: number, headers: HeadersInit = {}): Response {
  return new Response(body, { status, headers });
}

function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return response(JSON.stringify(body), status, { "content-type": "application/json; charset=utf-8", ...headers });
}

function publicSecurityHeaders(): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-site",
  };
}

async function fundRequest(env: TradeBotEnv, path: string, request: Request): Promise<Response> {
  const id = env.FUND.idFromName(FUND_NAME);
  const stub = env.FUND.get(id);
  const headers = new Headers();
  const idempotency = request.headers.get("idempotency-key");
  if (idempotency) headers.set("idempotency-key", idempotency);
  if (request.method !== "GET" && request.method !== "HEAD") headers.set("content-type", "application/json");
  const init: RequestInit = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = await request.text();
  return stub.fetch(new Request(new URL(path, "https://fund.internal"), init));
}

function internalPath(url: URL): string | null {
  const pathname = url.pathname;
  const map: Record<string, string> = {
    "/admin/api/status": "/internal/status",
    "/admin/api/events": "/internal/events",
    "/admin/api/briefings": "/internal/briefings",
    "/admin/api/briefings/history": "/internal/briefings",
    "/admin/api/briefings/cases": "/internal/briefing-cases",
    "/admin/api/org": "/internal/org",
    "/admin/api/constitution": "/internal/constitution",
    "/admin/api/members": "/internal/members",
    "/admin/api/motions": "/internal/motions",
    "/admin/api/ethics": "/internal/ethics",
    "/admin/api/reflections": "/internal/reflections",
    "/admin/api/alignment": "/internal/alignment",
    "/admin/api/tools": "/internal/tools",
    "/admin/api/tool-runs": "/internal/tool-runs",
    "/admin/api/orders": "/internal/orders",
    "/admin/api/costs": "/internal/costs",
    "/admin/api/export": "/internal/export",
    "/admin/api/readiness": "/internal/readiness",
    "/admin/api/start": "/internal/start",
    "/admin/api/pause": "/internal/pause",
    "/admin/api/resume": "/internal/resume",
    "/admin/api/stop": "/internal/stop",
    "/admin/api/publication": "/internal/publication",
    "/admin/api/reconcile": "/internal/reconcile",
    "/admin/api/windows": "/internal/windows",
    "/admin/api/limits": "/internal/limits",
    "/admin/api/quarantine-tool": "/internal/quarantine-tool",
    "/admin/api/recover-governance": "/internal/recover-governance",
    "/admin/api/ops-chat": "/internal/ops-chat",
    "/admin/api/records-search": "/internal/records-search",
    "/admin/api/agent-message": "/internal/agent-message",
  };
  const target = map[pathname];
  if (!target) return null;
  const query = new URLSearchParams(url.search);
  if (pathname === "/admin/api/briefings/history") query.set("history", "1");
  const suffix = query.size > 0 ? `?${query}` : "";
  return `${target}${suffix}`;
}

async function servePublicSummary(request: Request, env: TradeBotEnv): Promise<Response> {
  if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405, { Allow: "GET" });
  const origin = request.headers.get("origin");
  if (origin && origin !== env.PUBLIC_ORIGIN) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403, { Vary: "Origin" });
  const cacheKey = new Request(new URL("/__cache/public-summary", request.url).href, { method: "GET" });
  const disabledGateKey = new Request(new URL("/__cache/publication-disabled", request.url).href, { method: "GET" });
  const cache = publicCache();
  let cached: Response | undefined;
  let disabledGate: Response | undefined;
  try {
    [disabledGate, cached] = await Promise.all([cache.match(disabledGateKey), cache.match(cacheKey)]);
  } catch {
    disabledGate = undefined;
    cached = undefined;
  }
  const cors = origin === env.PUBLIC_ORIGIN ? { "Access-Control-Allow-Origin": env.PUBLIC_ORIGIN, "Vary": "Origin" } : { "Vary": "Origin" };
  if (disabledGate) {
    return json({ schemaVersion: 1, enabled: false, asOf: null, simulation: true, aggregate: null }, 200, {
      ...publicSecurityHeaders(), ...cors, "Cache-Control": "public, max-age=60",
    });
  }
  if (cached) {
    const headers = new Headers(cached.headers);
    for (const [key, value] of Object.entries(cors)) headers.set(key, value);
    return new Response(cached.body, { status: cached.status, headers });
  }
  const upstream = await fundRequest(env, "/internal/public-summary", request);
  if (!upstream.ok) {
    return json({ error: "PUBLIC_SUMMARY_UNAVAILABLE" }, 503, {
      ...publicSecurityHeaders(), ...cors, "Cache-Control": "no-store",
    });
  }
  const payload = await upstream.text();
  const fresh = response(payload, 200, {
    ...publicSecurityHeaders(), ...cors, "content-type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60",
  });
  try { await cache.put(cacheKey, fresh.clone()); } catch { /* A cache failure must not hide a valid projection. */ }
  return fresh;
}

async function updatePublicCache(enabled: boolean, projection: unknown, env: TradeBotEnv, requestUrl: string): Promise<void> {
  const cacheKey = new Request(new URL("/__cache/public-summary", requestUrl).href, { method: "GET" });
  const disabledGateKey = new Request(new URL("/__cache/publication-disabled", requestUrl).href, { method: "GET" });
  const cache = publicCache();
  const body = enabled
    ? projection
    : { schemaVersion: 1, enabled: false, asOf: null, simulation: true, aggregate: null };
  const cached = json(body, 200, { ...publicSecurityHeaders(), "Cache-Control": "public, max-age=60", "Access-Control-Allow-Origin": env.PUBLIC_ORIGIN, Vary: "Origin" });
  if (enabled) {
    await cache.put(cacheKey, cached);
    await cache.delete(disabledGateKey);
    return;
  }
  // The separate, short-lived gate makes a completed disable dominate a
  // summary cache-miss refresh that began just before the owner action.
  await cache.put(disabledGateKey, cached.clone());
  await cache.put(cacheKey, cached);
}

async function serveAdmin(request: Request, env: TradeBotEnv): Promise<Response> {
  try {
    await authenticateOwner(request, env);
    requireMutationProtection(request, env);
  } catch (error) {
    const configured = error instanceof AccessConfigurationError;
    const denied = error instanceof AccessDeniedError;
    return json({ error: configured ? "OWNER_ACCESS_NOT_CONFIGURED" : denied ? error.message : "ACCESS_VALIDATION_FAILED" }, configured ? 503 : 401, {
      ...adminSecurityHeaders(), "WWW-Authenticate": "Cloudflare-Access",
    });
  }
  const url = new URL(request.url);
  if (request.method === "GET" && (url.pathname === "/admin" || url.pathname === "/admin/")) {
    return response(renderAdminHtml({ buildId: env.BUILD_ID ?? "development", mode: "production", initialPeriod: "day" }), 200, { ...adminSecurityHeaders(), "content-type": "text/html; charset=utf-8" });
  }
  if (request.method === "GET" && url.pathname === "/admin/assets/admin.css") {
    return response(ADMIN_CSS, 200, { ...adminSecurityHeaders(), "content-type": "text/css; charset=utf-8" });
  }
  if (request.method === "GET" && url.pathname === "/admin/assets/admin.js") {
    return response(ADMIN_JS, 200, { ...adminSecurityHeaders(), "content-type": "text/javascript; charset=utf-8" });
  }
  const target = internalPath(url);
  if (!target) return json({ error: "NOT_FOUND" }, 404, adminSecurityHeaders());
  const upstream = await fundRequest(env, target, request);
  const payload = await upstream.text();
  if (url.pathname === "/admin/api/publication" && upstream.ok) {
    const parsed = JSON.parse(payload) as { enabled?: boolean; sanitizedProjection?: unknown };
    if (typeof parsed.enabled === "boolean") await updatePublicCache(parsed.enabled, parsed.sanitizedProjection, env, request.url);
  }
  const headers = new Headers(adminSecurityHeaders());
  headers.set("content-type", upstream.headers.get("content-type") ?? "application/json; charset=utf-8");
  return response(payload, upstream.status, headers);
}

const worker: ExportedHandler<TradeBotEnv> = {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/version.json" && request.method === "GET") {
      return json({ application: "tradebot", buildId: env.BUILD_ID ?? "development", deploymentDefault: "NOT_STARTED", publicationDefault: "disabled", worker: env.EXPECTED_WORKER_NAME }, 200, { ...publicSecurityHeaders(), "Cache-Control": "public, max-age=60" });
    }
    if (url.pathname === "/healthz" && request.method === "GET") {
      return json({ ok: true, application: "tradebot", activationChecked: false }, 200, { ...publicSecurityHeaders(), "Cache-Control": "no-store" });
    }
    if (url.pathname === "/summary.json") return servePublicSummary(request, env);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return serveAdmin(request, env);
    return json({ error: "NOT_FOUND" }, 404, { ...publicSecurityHeaders(), "Cache-Control": "no-store" });
  },
};

export default worker;
