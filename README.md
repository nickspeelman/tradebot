# Trade Bot

Trade Bot is a paper-only research experiment in worker-owned AI cooperation. It starts with exactly one GPT-6.3 Astra founder, one equal vote, and a simulated $100,000 cash account. Runtime workers may govern strategy, roles, succession and bounded tools; trusted application code retains budgets, safety, scheduling, authentication and the human stop.

The production release has two deliberately separate surfaces:

- `https://tradebot.nickspeelman.com` is a static GitHub Pages prelaunch/methodology site. Ordinary visits make no Worker request.
- The existing `tradebot.<account-subdomain>.workers.dev` Worker hosts the Access-protected owner console, API, provider adapters and one SQLite Durable Object coordinator.

No live broker host, real funding path, margin purchase, short sale, credit, unsettled-proceeds reuse, custom Worker domain or automatic paid fallback exists in the application.

## Quick start

Prerequisites are Node 24, npm 11 and (for browser tests) Chromium installed by Playwright.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run test:integration
npm run test:acceptance
npm run build
npx playwright install chromium
npm run test:e2e
npm run deploy:dry
```

Run the deterministic multi-day demonstration with no credentials or provider calls:

```sh
npm run demo
```

Open `http://127.0.0.1:4173/admin/`. Stop the server with Ctrl+C. The demo is conspicuously synthetic and uses `examples/briefing.json`; it is never written to production history.

## Architecture

| Path | Responsibility |
| --- | --- |
| `src/fund` | Pure accounting, order, governance, research, ethics, pause and trusted-context policies. |
| `src/tools` | Total, bounded runtime tool interpreter and registry logic. |
| `src/reports` | Deterministic five-horizon reports and isolated market comparisons. |
| `src/providers` | Exact-host OpenAI, Workers AI and Alpaca paper/data adapters. |
| `src/worker` | Access authentication, owner API and SQLite Durable Object coordinator. |
| `web/public` | Static, sanitized Pages site; results require an explicit user click. |
| `web/admin` | Private console and offline demonstration client. |
| `tests` | Unit, integration, acceptance and 360/768/1440 px browser evidence. |
| `.github/workflows` | Secret-free verification, Pages publication and environment-gated Worker deployment. |

`scripts/generate-contract.mjs` embeds the authoritative constitution, alignment, ethics, tools and founder texts with SHA-256 digests. `scripts/verify-contracts.mjs` fails if a protected input or invariant disappears. Every provider model path is built through the same context builder; the model response remains untrusted and cannot create authority.

The Access-protected console also includes an owner-triggered **Ask operations** helper. It searches a bounded redacted view of the private ledger and returns record citations, confidence and limitations. It uses Workers AI only, shares the enforced daily neuron meter, runs only after an explicit question, and has no vote, trading power or ability to change reports or state.

## Runtime boundary

Production boots in `NOT_STARTED`, with public results disabled and no alarm, model call, broker read or order. An authenticated readiness request performs bounded Alpaca paper reads only. Start either confirms existing 1×/long-only restrictions or shows the exact minimal patch before the owner explicitly chooses **Apply restrictions and Start**. Start is idempotent and is the only route that may fund the first founder call.

All orders are regular-session, whole-share, DAY limit orders through `https://paper-api.alpaca.markets`. New buys and additions require an eligible U.S. exchange-listed common stock, fresh IEX ask and limit both strictly below $5, sufficient settled unreserved cash including costs, visible size and current authority. SPY, IWM, QQQ and DIA are read-only report proxies and are rejected by trading paths.

See [the operator runbook](docs/RUNBOOK.md), [owner setup](START-HERE.md), [deployment contract](docs/DEPLOY.md), [cost measurement](docs/COSTS.md) and [acceptance matrix](docs/ACCEPTANCE.md).

## Safe release order

1. Run every local check and inspect the offline demo.
2. Push the exact tested revision to `main`; branch and environment rules remain security boundaries.
3. Enable GitHub Actions as the Pages source and register `tradebot.nickspeelman.com` before the owner adds DNS.
4. Set repository Actions variable `TRADEBOT_WORKER_ORIGIN` to the reviewed pre-created Worker origin; keep the deployment secrets only in `tradebot-production`.
5. Configure Cloudflare Access and Worker runtime secrets separately, then verify anonymous denial and owner login.
6. Leave the installation unstarted and unpublished. Start and publication are later, independent owner decisions—not smoke tests.

The required Squarespace record, after GitHub accepts the hostname, is: `CNAME` name `tradebot`, data `nickspeelman.github.io`.

## Status language

Delivery reports distinguish code-ready, locally verified, simulated, deployed, externally verified, owner setup pending, activation pending and publication pending. A dry run or fixture never counts as a production release or a real experiment result.

