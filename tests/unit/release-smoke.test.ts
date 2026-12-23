import { expect, it, vi } from "vitest";

it("waits out a starter response before checking the exact locked revision", async () => {
  vi.stubEnv("TRADEBOT_WORKER_URL", "https://tradebot.fixture.workers.dev");
  vi.stubEnv("TRADEBOT_PUBLIC_URL", "");
  vi.stubEnv("TRADEBOT_EXPECTED_BUILD_ID", "candidate");
  const request = vi.fn()
    .mockResolvedValueOnce(new Response("Hello World!"))
    .mockResolvedValueOnce(Response.json({ application: "tradebot", worker: "tradebot",
      deploymentDefault: "NOT_STARTED", publicationDefault: "disabled", buildId: "candidate" }))
    .mockResolvedValueOnce(Response.json({ enabled: false, aggregate: null, simulation: true },
      { headers: { "Access-Control-Allow-Origin": "https://tradebot.nickspeelman.com" } }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("setTimeout", (fn: () => void) => queueMicrotask(fn));
  try {
    const path = "../../scripts/smoke.mjs";
    await import(path);
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls[0]?.[0].pathname).toBe("/version.json");
    expect(request.mock.calls[1]?.[0].pathname).toBe("/version.json");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
