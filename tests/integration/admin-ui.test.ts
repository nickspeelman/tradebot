import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { adminSecurityHeaders, renderAdminHtml } from "../../src/worker/admin-ui.js";

describe("private console shell", () => {
  it("escapes build metadata and stays on same-origin asset paths", () => {
    const html = renderAdminHtml({ buildId: '<script>alert("x")</script>', mode: "production" });
    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain('href="/admin/assets/admin.css"');
    expect(html).toContain('src="/admin/assets/admin.js"');
    expect(html).toContain("Paper trading · $100,000 starting balance");
  });

  it("requires no-store and disallows framing", () => {
    const headers = adminSecurityHeaders();
    expect(headers["Cache-Control"]).toBe("no-store");
    expect(headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(headers["X-Frame-Options"]).toBe("DENY");
  });

  it("renders live chart, persisted history, attributed costs and identity coverage without unsafe HTML", () => {
    const source = readFileSync(new URL("../../web/admin/app.js", import.meta.url), "utf8");
    expect(source).toContain("/admin/api/briefings/history");
    expect(source).toContain("/admin/api/costs");
    expect(source).toContain("Per-participant model expense");
    expect(source).toContain("What kind of thing do I want to be?");
    expect(source).toContain("chartForMarket(chartInput)");
    expect(source).toContain('role: "img"');
    expect(source).not.toContain(".innerHTML");
    expect(source).not.toContain(".outerHTML");
  });
});
