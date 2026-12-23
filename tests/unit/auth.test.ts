import { describe, expect, it } from "vitest";
import { AccessConfigurationError, AccessDeniedError, authenticateOwner, requireMutationProtection } from "../../src/worker/auth";
import type { TradeBotEnv } from "../../src/worker/types";

const baseEnv = (): TradeBotEnv => ({
  FUND: {} as DurableObjectNamespace,
  AI: { run: async () => ({}) },
  PUBLIC_ORIGIN: "https://tradebot.nickspeelman.com",
  WORKER_ORIGIN: "https://tradebot.owner-name.workers.dev",
  EXPECTED_WORKER_NAME: "tradebot",
  DEPLOYMENT_STATE: "NOT_STARTED",
  PUBLICATION_DEFAULT: "disabled",
  OWNER_EMAIL: "owner@example.test",
  ACCESS_AUD: "audience",
  ACCESS_ISSUER: "https://team.cloudflareaccess.com",
});

describe("Cloudflare Access and mutation boundary", () => {
  it("accepts only a current signed-claim result for the exact owner and pinned Worker origin", async () => {
    const request = new Request("https://tradebot.owner-name.workers.dev/admin", { headers: { "cf-access-jwt-assertion": "signed" } });
    const now = Math.floor(Date.now() / 1000);
    await expect(authenticateOwner(request, baseEnv(), async () => ({ email: "owner@example.test", sub: "subject", exp: now + 60 }))).resolves.toMatchObject({ email: "owner@example.test" });
    await expect(authenticateOwner(request, baseEnv(), async () => ({ email: "other@example.test", sub: "subject", exp: now + 60 }))).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(authenticateOwner(request, baseEnv(), async () => ({ email: "owner@example.test", sub: "subject", exp: now - 60 }))).rejects.toThrow("ACCESS_ASSERTION_EXPIRED_OR_NOT_ACTIVE");
  });

  it("fails closed on missing configuration, foreign hosts and malformed issuers", async () => {
    const request = new Request("https://tradebot.owner-name.workers.dev/admin", { headers: { "cf-access-jwt-assertion": "signed" } });
    const { ACCESS_AUD: _omitted, ...missingAudience } = baseEnv();
    await expect(authenticateOwner(request, missingAudience, async () => ({}))).rejects.toBeInstanceOf(AccessConfigurationError);
    await expect(authenticateOwner(new Request("https://other.owner-name.workers.dev/admin", { headers: { "cf-access-jwt-assertion": "signed" } }), baseEnv(), async () => ({}))).rejects.toThrow("UNEXPECTED_WORKER_ORIGIN");
    await expect(authenticateOwner(request, { ...baseEnv(), ACCESS_ISSUER: "https://attacker.invalid" }, async () => ({}))).rejects.toBeInstanceOf(AccessConfigurationError);
  });

  it("requires exact same-origin JSON and explicit CSRF proof on every mutation", () => {
    const valid = new Request("https://tradebot.owner-name.workers.dev/admin/api/pause", { method: "POST", headers: { Origin: "https://tradebot.owner-name.workers.dev", "content-type": "application/json", "x-tradebot-csrf": "1", "sec-fetch-site": "same-origin" }, body: "{}" });
    expect(() => requireMutationProtection(valid, baseEnv())).not.toThrow();
    for (const headers of [
      { Origin: "https://attacker.invalid", "content-type": "application/json", "x-tradebot-csrf": "1" },
      { Origin: "https://tradebot.owner-name.workers.dev", "content-type": "text/plain", "x-tradebot-csrf": "1" },
      { Origin: "https://tradebot.owner-name.workers.dev", "content-type": "application/json" },
    ]) {
      expect(() => requireMutationProtection(new Request(valid.url, { method: "POST", headers, body: "{}" }), baseEnv())).toThrow(AccessDeniedError);
    }
  });
});
