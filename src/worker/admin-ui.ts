export const ADMIN_ASSET_PATHS = {
  stylesheet: "/admin/assets/admin.css",
  script: "/admin/assets/admin.js"
} as const;

export interface AdminUiOptions {
  buildId: string;
  mode: "production" | "offline-demo";
  initialPeriod?: "day" | "week" | "month" | "quarter" | "year";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderAdminHtml(options: AdminUiOptions): string {
  const period = options.initialPeriod ?? "day";
  const buildId = escapeHtml(options.buildId);
  const mode = escapeHtml(options.mode);
  return `<!doctype html>
<html lang="en" data-mode="${mode}" data-initial-period="${period}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="referrer" content="no-referrer">
  <meta name="tradebot-build" content="${buildId}">
  <title>Trade Bot · Owner console</title>
  <link rel="stylesheet" href="${ADMIN_ASSET_PATHS.stylesheet}">
</head>
<body>
  <a class="skip-link" href="#report">Skip to briefing</a>
  <noscript><p class="fatal">JavaScript is required for this private report viewer. Safety controls remain available through the authenticated API.</p></noscript>
  <div id="app" aria-busy="true">
    <header class="app-header">
      <p class="eyebrow">Owner console</p>
      <h1>Trade Bot</h1>
      <p>Paper trading · $100,000 starting balance</p>
    </header>
    <main id="report" tabindex="-1">
      <p role="status">Loading the private briefing…</p>
    </main>
  </div>
  <script type="module" src="${ADMIN_ASSET_PATHS.script}"></script>
</body>
</html>`;
}

export function adminSecurityHeaders(): Readonly<Record<string, string>> {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  };
}
