# Trade Bot operator runbook

This runbook operates the paper experiment; it does not grant runtime agents authority to change code, infrastructure, credentials or outer safety controls. `AGENTS.md`, the constitution and the release contract remain binding.

## 1. Verify a checkout

Use Node 24 and the committed lockfile. Do not put credentials in the shell for offline verification.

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

`npm run check` verifies every authoritative file, regenerates digested runtime contracts and type-checks strict TypeScript. Tests fail on an unexpected network call. `npm run build` produces `dist/public`, the embedded private console and a Wrangler dry-run bundle. `npm run audit:public` checks the exact Pages allowlist.

For the offline demonstration run `npm run demo`, open `http://127.0.0.1:4173/admin/`, and verify the visible **Synthetic fixture** label. Navigate Day → Week → Month → Quarter → Year, follow evidence links, inspect the H12 multi-session holding, R18 institutional change, R29 role trial, an unresolved concern, Scout's self-advocacy and each market proxy. This demonstration makes no provider call and cannot mutate production.

## 2. One-time GitHub and Cloudflare setup

Follow `START-HERE.md`. The repository is `nickspeelman/tradebot`, the default branch is `main`, and Worker deployment uses only the `tradebot-production` GitHub environment. Configure:

- environment secrets `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, scoped to Individual Workers → Editor for only the existing `tradebot` Worker;
- repository Actions variable `TRADEBOT_WORKER_ORIGIN`, the exact reviewed `https://tradebot.<account-subdomain>.workers.dev` origin, shared by the Pages build and the environment-gated Worker deploy job;
- branch-only environment protection for `main`;
- GitHub Actions as the Pages source.

The release token does not receive Access, DNS, Zone, billing or provider permissions. Runtime secrets are added only to the confirmed Worker: `OWNER_EMAIL`, `ACCESS_AUD`, `ACCESS_ISSUER`, `ALPACA_PAPER_KEY_ID`, `ALPACA_PAPER_SECRET_KEY`, `OPENAI_API_KEY`. Never paste their values in chat, logs, test recordings or repository files.

Protect `/admin` and all descendants with one Cloudflare Access application restricted to the owner's exact email. Verify both `/admin` and `/admin/anything` are denied anonymously. If only whole-Worker protection works, keep public result fetching disabled; the static Pages site remains functional.

## 3. Release and verification

The `verify` workflow has no deployment credential. `deploy-pages` uploads only `dist/public`. `deploy-worker` repeats verification, then receives the two environment secrets only in its deploy step. Releases serialize and never cancel a migration in flight.

After a successful workflow, compare `/version.json` with the tested commit. Verify:

1. the Pages URL loads relative assets, stays on the intended HTTPS origin and makes zero Worker requests before an explicit results click;
2. `/summary.json` is harmless while publication is disabled and rejects a foreign Origin;
3. anonymous `/admin`, assets, APIs and exports are denied;
4. authenticated status says `NOT_STARTED`, publication `disabled`, starting balance `$100,000.00`, and no next alarm/provider effect;
5. the Worker has one `FUND` SQLite Durable Object binding and one Workers AI binding, no route/custom domain/cron/KV/R2/D1;
6. no broker setting was written, paid model called or paper order placed by deployment.

GitHub must register `tradebot.nickspeelman.com` before DNS changes. Then the owner adds only:

| Type | Name | Data |
| --- | --- | --- |
| CNAME | `tradebot` | `nickspeelman.github.io` |

Keep Squarespace nameservers and every other record unchanged. Wait for authoritative resolution, the GitHub domain check and certificate; then enable HTTPS. Do not use the Worker hostname, URL forwarding or a permissive CORS workaround.

## 4. Readiness and Start

For a legacy founder request that OpenAI explicitly rejected with HTTP 400 and `invalid_json_schema`, the console may offer **Retry founder once** in SETUP_HOLD. This action rechecks the original account, opening credit and restrictions. It preserves the run, reconciles only the matching rejected reservation, and reserves up to $0.96 for one corrected request within the $1 monthly ceiling. The button cannot recover a timeout, unidentified provider error or existing founder. A refresh never dispatches a retry. If this action fails, stop and review the status and events.

Use **Check readiness** before starting. A proposed restriction alone does not establish eligibility. If **Start blocked** appears, check the private activity summary and the Alpaca paper activity ledger. Do not reset, fund or replace the account. A single executed CSD (cash deposit) or JNLC (cash journal) for exactly $100,000 on the account creation date (New York or UTC), with no trade fields, can explain the default balance. Missing evidence, other activity or blocked accounts prevent enrollment. No credit is added to the $100,000. Reconciliation recognizes only the original recorded ID, type and date with the same qualifying evidence.

If a control request fails, keep the displayed error code and verify the private status and event history before taking further action. Never repeat Start to diagnose an uncertain response.

Readiness is owner-requested and read-only. It checks only the dedicated Alpaca paper account and shows account suffix, cash/equity, reported buying power, positions, open orders and configuration. It must show exactly $100,000 cash and equity, no positions/orders, no blocks, the expected account identity and no unexplained activity. Reported $200,000 buying power is displayed but unusable.

If `max_margin_multiplier` is not `"1"` or `no_shorting` is not `true`, the console presents the exact patch. Nothing writes until the owner chooses **Apply restrictions and Start**. Start reads back both settings before the founder call. A mismatch or ambiguous response holds activation.

Start creates one run, one Astra member/seat and one bounded provider effect. A duplicate idempotency key returns the same result. If the response is lost, the coordinator records unknown exposure and holds; do not press Start repeatedly. Reconcile the recorded provider effect first. Start does not publish results.

## 5. Daily operation

The private console opens on the daily briefing below anchored stop controls. Confirm timestamps and evidence coverage before drawing conclusions. Cash is shown as settled, unsettled, reserved and spendable; reported buying power never enlarges spendable cash. Gross, economic and stress equity are separate.

Reports are deterministic reads. Opening the archive never wakes an agent, polls Alpaca, fetches benchmarks, runs inference, changes an alarm or mutates state. Day/week/month/quarter/year use one ledger and reproducible revisions. SPY/IWM/QQQ/DIA are split-adjusted, dividend-excluded IEX price proxies, private and outside every trade/reward path.

In **Report history**, choose **Open this edition** or jump to a date. The reading view shows the saved date, source cutoff, available financial results and recorded events. The URL preserves the exact revision. Use **Back to report history** to pick another edition. The roster, account controls and cash balances remain current. **Per-participant model expense** covers the run to date.

Publication is a separate owner action. **Publish delayed aggregate** stays unavailable until at least one reconciled completed-session snapshot exists. It copies only allowlisted numeric account totals into the 60-second public cache; it never publishes holdings, orders, actors, model prose, ballots or raw market data. An explicit public results click reads the cache and, only after that entry expires or is absent, refreshes it from the coordinator's latest reconciled completed-session snapshot. Ordinary public page loads still make no Worker request. **Disable public results** overwrites the cached projection immediately, though previously saved copies cannot be recalled. Neither action schedules work, calls a provider or changes the run lifecycle.

**Ask operations** is different from a report read: submitting a question explicitly invokes the read-only Workers AI helper and consumes its owner-reducible UTC-day neuron allowance. The answer cites at least one record from the relevance-ranked bounded dossier and is not an official report or new ethical/performance verdict. It has no operational authority. The form is enabled only in `RUNNING` or post-Start `SETUP_HOLD`; loading the console never calls it. A status or pause-generation change while inference is in flight discards the answer after charging the dispatch. Use the cited record ID to inspect the ledger; a coverage citation identifies lower-ranked records omitted by the documented bounds. An ambiguous response is not retried automatically.

Check urgent exceptions first: unknown order outcome, restriction drift, account identity mismatch, unexplained transfer/activity, settlement uncertainty, stale marks, storage pressure or a resource sleep. Never infer a fill or release a reservation from a cancel request alone.

Reconciliation also requires an active, unblocked enrolled account and a continuous activity window. A full 100-activity response must overlap the prior watermark. Duplicate activity IDs, an unowned fill, a correction/bust or any unsupported account activity fails closed in `SETUP_HOLD`; preserve the evidence and investigate rather than replaying or editing the ledger.

## 6. Pause, resume and stop

**Pause for 48 hours** is one step on mobile. The coordinator increments generation and blocks new work before attempting bounded cancellation of owned pending paper orders. Holdings remain; they can move while unmonitored. `PAUSING` and any uncertain cancellation remain visible. A pause creates no liquidation and no missed-work authority.

Timed pause uses one wake at its transition. Indefinite pause uses none. Resume reconciles account, orders, fills, positions, cash and restrictions once, invalidates stale decisions and skips missed jobs. It never launches a catch-up burst. A failed reconcile keeps new exposure on hold.

**Stop** overrides every agent and does not wait for inference, audit storage or a vote. It blocks new effects first, attempts safe cancellation, preserves holdings, membership, ledger and history, and never automatically restarts. Dissolution is a separate cooperative decision.

## 7. Costs and capacity

The $100,000 simulation never funds infrastructure. Project caps start at the explicit values in `examples/defaults.json`, including $1 list-price paid-model use per UTC month. Reservations, unknown exposure and actual use share the same ledger. Credits never expand the cap. At 70% the system warns; 85% disables discretionary research/new agents/nonessential meetings; 95% suspends routine work. Owner commands, checkpointing, reconciliation and safe cancellation retain headroom.

Reports distinguish list-price economic cost from actual provider cash expense; a missing invoice is unknown, not zero. A larger portfolio never expands compute budgets. There is no top-up, paid fallback, plan upgrade or new billing account.

## 8. Backup, export and recovery

Use the authenticated export endpoint for a versioned manifest and append-only events. Store it privately. Never commit a real export. Verify event count, run ID, schema and digest. A backup restore test goes only to a disposable namespace and may not call a provider or broker.

On corruption or an interrupted migration:

1. Stop or pause immediately when state is uncertain.
2. Preserve the export, current Worker build and logs without secrets.
3. Deploy a forward-compatible fix; do not wipe SQLite or roll back brokerage history.
4. Replay only valid ratified records to rebuild projections. The operator cannot choose an older majority.
5. Reconcile once and compare positions, cash, holds and provider IDs before allowing new exposure.

`npm run recover` prints this safe plan and performs no mutation.

## 9. Rollback and credential rotation

Static Pages can roll back to the last healthy artifact. Worker code can roll back only when its schema remains forward-compatible; state never rolls back. On schema uncertainty keep the coordinator stopped and ship a forward fix. Never restore an old quota meter, pause generation, vote or cash balance.

To rotate deployment access, replace the same two `tradebot-production` secrets, verify one trusted release, then revoke the old Worker-scoped token. Rotate Worker runtime credentials in Cloudflare after confirming the Access-protected code. For suspected compromise, revoke first, keep the experiment stopped, inspect releases and rotate all affected keys. Do not expose credential values during verification.

## 10. Troubleshooting

| Symptom | Safe response |
| --- | --- |
| Admin says Access not configured | Set the exact owner, audience, issuer and reviewed Worker origin; do not enable a bypass. |
| Readiness shows extra buying power | Expected in some paper accounts; it remains unavailable. Verify 1× and local cash ledger. |
| Wrong cash/equity, holdings or activity | Do not enroll, reset or fund. Confirm the dedicated account and investigate. |
| Restriction PATCH refused/ambiguous | Hold activation. Use read-only recheck; never broaden permissions. |
| Order response lost | Do not repost. Resolve by client order ID, activities, positions and account; one 404 is inconclusive. |
| DNS pending | Keep the build deployed and wait. Do not use a different origin or weaken CORS. |
| Worker deploy 403 | Check account ID, exact Worker scope, token validity and environment rule. Do not broaden the token. |
| Missing report comparison | Preserve the gap and reason; never treat missing market data as flat. |
| Budget exhausted | Let the applicable period reset while preserving other holds. Never top up or switch providers. |
| Operations chat unavailable | Use deterministic records and reports. Confirm the run is eligible and daily Workers AI headroom remains; never resume a pause or add paid inference just to answer a question. |

## 11. Release evidence template

Record the commit, workflow URLs, commands actually run, browser widths, Pages/Worker URLs, bindings, migration version, DNS/TLS status, Access anonymous/owner observations, provider calls, measured fixture counts and cost estimate. State separately: local tests, deterministic simulation, deployed build, external verification, owner setup omissions, activation (`NOT_STARTED` until owner Start) and publication (`disabled` until owner opt-in). Explicitly state whether any paid call, broker configuration write or paper order occurred.

## Private conversations and record searches

Open **Employee roster** to see the current team, including nonvoting candidates. **Refresh roster** reads the latest status without scheduling work. Times are local to your browser. Selecting an older report leaves this roster current. Expand a mandate to see the agent ID and permitted actions. **Message** selects the recipient and focuses the draft. Sending requires a separate click.

Start supplies the founder's initial turn. Nomination, admission and motions create candidate, new member and ballot jobs respectively. A successful resume check schedules one fresh turn for the earliest-created active member available outside a continuing rest. Future rest reviews survive a pause. Missed work is never replayed.

### When the roster says no turn is scheduled

Open the private dashboard after an upgrade so an already-running coordinator can initialize its clock if it has no pending alarm. **Refresh roster** shows the current state and the next daily check in local time. This read does not run a turn. No restart or new Start is needed.

At 15:00 UTC daily the existing coordinator checks whether active agents have queued or claimed work. Bookkeeping jobs do not count. If the queue is empty, one eligible worker-member may receive an ordinary funded recovery turn. Opportunities rotate by stable agent ID. No member is created or reinstated. The daily check itself uses no inference. A recovery call draws on the existing cooperative budget and can result in any normally authorized decision.

* **No agent turn scheduled** means an eligible member can be considered at the next check.
* **Intentionally dormant** means the members have chosen timed rest. A member with scheduling authority can choose a review 1–10,080 minutes ahead. A trading hold alone never implies consent to rest. Other members and ballot rights remain independent.
* **Recovery budget exhausted** means there is insufficient routine headroom for a full reservation. A positive balance may remain. Further checks respect the same caps and 5% buffer. The owner message budget is never used.
* **No eligible member** requires inspecting the membership history. There is no founder override.

Pause, stop and safety holds take precedence. A delayed alarm performs one check without replaying missed days. For evidence see `daily_continuity_check`, `runtime_job_scheduled`, `member_dormancy_chosen` and `runtime_turn_deferred_resource` in the private event history.

**Message an agent** lets you select Astra or another active agent and press **Send message**. The coordinator supplies the agent's identity, role, mandate description, shared purpose and bounded records. Each reply is a separate conversation turn using that agent's assigned model. It carries no operational powers, creates no work and never counts as a reflection. Agents can decline. Pause and stop block dispatch and invalidate late replies.

Each tab keeps separate threads for each recipient. Refresh clears the visible threads. Up to three prior exchanges accompany a message, truncated to 480 characters per entry. Requests go to the assigned provider. The coordinator retains a private response for duplicate protection and records dispatch metadata. Keep credentials out of messages.

All recipients share one separate $1 owner allowance per UTC month using existing credentials. The firm retains its own $1 cap. Neither the portfolio nor firm model meters pay for these conversations. Five percent stays in reserve. A request may be declined with money left if the maximum cost exceeds the remaining routine allowance. Missing usage and uncertain calls retain the maximum charge or hold. No automatic retries. Workers AI recipients also have a separate 2,500 daily neuron ceiling shared across owner messages and count conservatively at list price. The underlying provider account is shared. Sending is unavailable during the final two minutes of the UTC day.

**Ask operations** still uses the firm's shared Workers AI allowance. Each request needs 300 neurons under the routine ceiling (2,375 at default settings). The dashboard shows the local reset time. If capacity is insufficient, it returns matching saved records and up to five recent paper buy fills for the whole firm without inference. Use **Search records without AI** at any time, including during a pause. A missing fill does not rule out an outstanding order or unreconciled broker activity.

Ask “When is the founder’s next scheduled turn?” using either button. A direct timing lookup reads the current roster and queue, shows the local time and cites the job or agent. It uses no model allowance. The answer is a snapshot. Ask again or refresh the roster to check for changes. A queued time is a target and does not guarantee a turn.

If an analyst response fails validation, the console shows up to six redacted records and retains your draft. It discards partial replies and never retries automatically. An incomplete reply can still consume the reserved allowance. Only the record IDs supplied on that turn can be cited.

