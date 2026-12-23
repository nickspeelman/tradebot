import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { OwnerIdentity, TradeBotEnv } from "./types";

export class AccessConfigurationError extends Error {}
export class AccessDeniedError extends Error {}

type VerifyJwt = (token: string, options: { issuer: string; audience: string }) => Promise<JWTPayload>;
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function validatedIssuer(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".cloudflareaccess.com") || url.username || url.password || url.search || url.hash) {
    throw new AccessConfigurationError("ACCESS_ISSUER_INVALID");
  }
  return url.origin;
}

async function defaultVerify(token: string, options: { issuer: string; audience: string }): Promise<JWTPayload> {
  let keys = jwksCache.get(options.issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", options.issuer), { cooldownDuration: 30_000, cacheMaxAge: 3_600_000 });
    jwksCache.set(options.issuer, keys);
  }
  const result = await jwtVerify(token, keys, {
    issuer: options.issuer,
    audience: options.audience,
    algorithms: ["RS256"],
    clockTolerance: 5,
  });
  return result.payload;
}

export async function authenticateOwner(request: Request, env: TradeBotEnv, verify: VerifyJwt = defaultVerify): Promise<OwnerIdentity> {
  const configured = [env.OWNER_EMAIL, env.ACCESS_AUD, env.ACCESS_ISSUER, env.WORKER_ORIGIN];
  if (configured.some((value) => !value)) throw new AccessConfigurationError("OWNER_ACCESS_NOT_CONFIGURED");
  const issuer = validatedIssuer(env.ACCESS_ISSUER!);
  const requestUrl = new URL(request.url);
  const workerOrigin = new URL(env.WORKER_ORIGIN!);
  if (workerOrigin.protocol !== "https:" || !/^tradebot\.[a-z0-9-]+\.workers\.dev$/i.test(workerOrigin.hostname)
    || workerOrigin.pathname !== "/" || workerOrigin.username || workerOrigin.password || workerOrigin.search || workerOrigin.hash
    || workerOrigin.origin !== requestUrl.origin) {
    throw new AccessDeniedError("UNEXPECTED_WORKER_ORIGIN");
  }
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) throw new AccessDeniedError("ACCESS_ASSERTION_REQUIRED");
  let payload: JWTPayload;
  try { payload = await verify(token, { issuer, audience: env.ACCESS_AUD! }); }
  catch { throw new AccessDeniedError("ACCESS_ASSERTION_INVALID"); }
  const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
  if (email !== env.OWNER_EMAIL!.trim().toLowerCase()) throw new AccessDeniedError("OWNER_IDENTITY_MISMATCH");
  if (typeof payload.sub !== "string" || typeof payload.exp !== "number") throw new AccessDeniedError("ACCESS_CLAIMS_INCOMPLETE");
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp < now - 5 || (typeof payload.nbf === "number" && payload.nbf > now + 5)) throw new AccessDeniedError("ACCESS_ASSERTION_EXPIRED_OR_NOT_ACTIVE");
  return { email, subject: payload.sub, expiresAt: payload.exp };
}

export function requireMutationProtection(request: Request, env: TradeBotEnv): void {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
  if (!env.WORKER_ORIGIN) throw new AccessConfigurationError("WORKER_ORIGIN_NOT_CONFIGURED");
  const origin = request.headers.get("origin");
  if (origin !== env.WORKER_ORIGIN) throw new AccessDeniedError("ORIGIN_MISMATCH");
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new AccessDeniedError("JSON_CONTENT_TYPE_REQUIRED");
  if (request.headers.get("x-tradebot-csrf") !== "1") throw new AccessDeniedError("CSRF_HEADER_REQUIRED");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin") throw new AccessDeniedError("CROSS_SITE_MUTATION_REFUSED");
}
