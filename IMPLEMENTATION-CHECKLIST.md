# Trade Bot v1 implementation checklist

This file records completion evidence for the December 22, 2026 release candidate. A checked local item means the implementation exists and its cited check ran successfully against the working tree. It does **not** mean that GitHub, Cloudflare, Access, DNS, broker credentials, or the deployed revision were externally verified.

## Implemented and locally verified

- [x] Binding documents are versioned and embedded through the single trusted model-context path.
  - `npm run check` passed, including contract generation, digest verification, and TypeScript checks.
  - `tests/unit/context-builder.test.ts` and `tests/acceptance/core-contracts.test.ts` cover protected-purpose placement, constitutional version/digest enforcement, role and stake context, common results, member benefits, untrusted input separation, and every provider path.
- [x] The deterministic multi-day offline demonstration covers dissent, a genuine change of course, a principled unresolved disagreement, self-advocacy, voluntary sacrifice, pause/resume, preservation of positions, and the sub-$5 addition rule.
  - `npm run test:acceptance` passed 5 files and 23 tests, including `tests/acceptance/offline-session.test.ts` and `tests/acceptance/ethics-lifecycle.test.ts`.
- [x] Cash-only, long-only, paper-host, settlement, reservation, and purchase-eligibility controls are enforced outside model responses.
  - Unit and acceptance coverage includes fresh IEX evidence, qualified U.S. common stock, whole shares, regular-session DAY limits, ask and limit strictly below $5, settled-unreserved cash, owned-unreserved shares, ignored buying power, no shorting/leverage, idempotency, uncertain dispatch, reconciliation, and preserved holdings.
- [x] Equal-member governance, amendment safeguards, finite mandates, succession, dissent, ethical review, ordinary reflection, and the weekly identity practice are implemented.
  - The weekly practice asks each active agent on its first eligible funded turn: “What kind of thing do I want to be?” and “What is one thing I can do this week to move closer to being that kind of thing?” It permits deferral and cannot grant authority, alter priority, score prose, or trigger an extra wake or model call.
  - Governance, ethics, runtime, and reflection tests passed in the 78-test unit suite.
- [x] The bounded typed runtime-tool interpreter, immutable registry, deterministic replay, dependency validation, effect reauthorization, and quarantine behavior are implemented.
  - `tests/unit/tools.test.ts` and `tests/acceptance/runtime-state-machines.test.ts` passed.
- [x] The SQLite Durable Object coordinator, locked owner API, Cloudflare Access assertion validation, paper-only Alpaca adapter, OpenAI adapter, Workers AI adapter, and owner operations chat are implemented.
  - `npm run test:integration` passed 13 integration tests and 6 Worker tests outside the restricted sandbox required by local SQLite workerd.
  - The chat is an authenticated, read-only, quota-bounded Workers AI helper. It uses the trusted context builder, cites only supplied redacted records, has no vote or operational authority, and is unavailable before Start and during pause, stop, or dissolution.
- [x] The private five-scale report archive and isolated SPY/IWM/QQQ/DIA comparisons are implemented as reproducible reads of persisted ledger data.
  - Report tests cover matching dates, after-cost equity, cash comparison, benchmark lead/shortfall, revisions, missing coverage, source links, New York civil periods, and no inference or provider work on report reads.
- [x] The static public Pages artifact contains no automatic Worker request and defaults to unpublished, not-started results.
  - The source and generated artifact state “Experiment not started · results are not published”; the public application fetches no Worker endpoint and includes no private console data or credentials.
- [x] The production configuration defaults to `NOT_STARTED` with publication disabled.
  - Worker tests verify the default state and reject a pause before Start. `scripts/preflight.mjs`, `scripts/smoke.mjs`, `wrangler.jsonc`, and deployment workflows preserve the lock. External deployed state remains to be verified below.

## Release-gate checks still in progress

- [x] All 30 browser cases passed at 360, 768 and 1440 px. Playwright now closes its own demo server on Windows.
- [ ] The complete command matrix has passed against one exact release revision.
  - Local release checks on December 23 passed with 102 unit, 14 integration, 8 SQLite Worker and 49 acceptance tests. Clean install with lifecycle scripts disabled, contract and type checks, build, public audit, fixture profile and Worker dry run passed. GitHub Actions repeats the release checks on the pushed commit.
- [ ] The tested revision is committed and pushed, and both GitHub Pages and the pre-created `tradebot` Worker releases are externally verified.
  - Confirmed the starter response at https://tradebot.nick-958.workers.dev and pinned the origin in GitHub. Verified both deployment secret names and the main branch restriction. Enabled Pages Actions and registered tradebot.nickspeelman.com. Check workflow results, build identifiers, DNS, HTTPS and deployed responses before activation.
- [ ] Production deployment is observed as `NOT_STARTED`, public results are observed as disabled, and the owner-only console is protected by Cloudflare Access.
  - The local contract is verified above. Do not use Start or Publish as a deployment test.

## Owner/external actions kept separate

- The owner creates or confirms the scoped Cloudflare token, account ID, Access login policy, Worker runtime secrets, paper-broker credentials, and OpenAI key through the authorized provider interfaces. Secret values never enter chat or source control.
- After GitHub registers `tradebot.nickspeelman.com`, the owner adds only this Squarespace DNS record: `CNAME` name `tradebot`, data `nickspeelman.github.io`. Do not change nameservers or create a Cloudflare custom domain.
- The first installation remains locked until the owner uses authenticated Start after reviewing the paper-account restrictions. Publishing delayed aggregate results is a separate authenticated action.

No deploy or readiness check may place an order, call a paid model, alter broker settings, start the experiment, or publish results.
