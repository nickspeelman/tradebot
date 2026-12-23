# Trade Bot · Owner setup

**December 22, 2026 · GitHub Pages and Squarespace Domains**

The website lives on GitHub Pages. Squarespace keeps the DNS records for `nickspeelman.com`. A single Cloudflare Worker runs the paper experiment and the private console. The simulated business is a worker-owned cooperative. The agents make decisions, write their own tools and govern the shared portfolio. You operate the infrastructure and retain emergency controls. GitHub Actions deploys the two parts. No DNS migration, Cloudflare Pages project or paid hosting subscription is required.

## 1. Prepare the repository

Create or select `tradebot` on GitHub. Initialize a new repository with a README so it has a default branch. On GitHub Free, a single repository serving Pages needs to be public. Anyone can see its source, workflows, prompts and committed history. Check the contents first. If you already have a plan that supports private Pages sources, the repo can be private while the website is public. Keep an existing private repo private. See `docs/DEPLOY.md` for the separate public-site option.

Unpack the contents at the repository root and commit them, or give the consolidated Markdown file to Codex. You only need one format. Connect Codex to the chosen repository with permission to work on code and workflows. GitHub Pages settings and access to the default branch may require the repo owner.

## 2. Give GitHub Actions permission to update one Worker

1. In the intended Cloudflare account, open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages). Choose **Create application → Start with Hello World! → Get started**. Name it `tradebot` and deploy. Use a new, empty Worker. Stop if that name belongs to another project. Save its exact HTTPS `workers.dev` address. Do not add a custom domain or connect a second Git deployment.
2. In GitHub, open **tradebot → Settings → Environments → New environment**. Name it `tradebot-production`. Click **Configure environment**. Under **Deployment branches and tags**, choose **Selected branches and tags**. Add a **Branch** rule for only the exact default branch, usually `main`. No tags or wildcard. If it already exists, check the rules first.
3. In Cloudflare, press **Ctrl+K** or **Cmd+K**, search for **Copy account ID** and select it. Back in GitHub, use **Environment secrets → Add environment secret** to save it as `CLOUDFLARE_ACCOUNT_ID`.
4. Open [Cloudflare Account API tokens](https://dash.cloudflare.com/?to=/:account/settings/api-tokens) for the same account. In the dashboard this is under **Manage account → Settings → Account settings → Access management → Account API tokens**. Click **Create token** and name it `tradebot-github-deploy`. Under **Permission policies** choose **Start from scratch**.
5. Select scope **Specified Workers**, choose only `tradebot`, and set **Individual Workers → Editor**. Review the token. Check that no extra permissions or other Workers are listed. Create the token and copy it once directly into the same GitHub environment as `CLOUDFLARE_API_TOKEN`. Clear your clipboard afterward. Never paste the token in chat, a repository file, a GitHub variable or a Worker binding.
6. Open **tradebot → Settings → Secrets and variables → Actions → Variables** and add the nonsecret repository variable `TRADEBOT_WORKER_ORIGIN` with the exact reviewed `https://tradebot.<account-subdomain>.workers.dev` origin. The Pages build and the environment-gated Worker job intentionally read the same repository variable. Do not put a token or account ID in a repository variable.
6. Give Codex the public Worker address so it can pin the backend destination in configuration. The address is safe to share. The deployment job reads both secrets using the `secrets` context. Codex can write and trigger that job without receiving the token in chat.

If the Worker picker is missing, check that you are creating an **account** token in the right account, have API Token Provisioning or Super Administrator rights, and deployed the starter. Avoid the broad Workers template and global API key. An Editor can change code that uses this Worker's secrets. Keep repository write access limited and review changes to deployment code.

## 3. Connect the domain when the Pages site is ready

1. If needed, verify ownership in the GitHub owner's **Settings → Pages**. Use the exact TXT challenge from GitHub in Squarespace. Keep the verification record. Skip this when the owner already has suitable verification.
2. In the repo's **Settings → Pages**, choose **GitHub Actions** as source. Have Codex deploy the static site and register `tradebot.nickspeelman.com` under **Custom domain** if its permissions allow. Otherwise enter it there yourself. Save the domain in GitHub before adding the CNAME.
3. In Squarespace Domains, select **nickspeelman.com → DNS → DNS settings → Custom Records → Add Record**. If `tradebot` is free, use the record below. Replace the placeholder with the GitHub user or organization that owns the Pages repo.

| Type | Name | Data |
| --- | --- | --- |
| CNAME | `tradebot` | `<github-owner>.github.io` |

Omit `https://`, the repo name and any trailing slash. Leave nameservers, the root domain, `www`, mail and other projects alone. Do not overwrite a conflicting record. Once GitHub has validated DNS and issued the certificate, enable **Enforce HTTPS** and verify the site.

## 4. Set up the owner's login and runtime credentials

Cloudflare Access controls who can operate the bot. The deployment token cannot change that policy. In Zero Trust, protect the Worker's `/admin` path and its descendants for your exact email address. `docs/DEPLOY.md` includes the steps and a whole-Worker option if path protection is unavailable.

After the trusted application code replaces the starter and Access is checked, use the Worker's **Settings → Variables and Secrets → Add → Secret** for `OWNER_EMAIL`, `ACCESS_AUD` and `ACCESS_ISSUER`. Check the private login before adding `ALPACA_PAPER_KEY_ID`, `ALPACA_PAPER_SECRET_KEY` and `OPENAI_API_KEY` there. These are separate from the two GitHub deployment secrets. Use the existing dedicated Alpaca paper account with $100,000 simulated cash and no open orders or positions and a project-specific OpenAI API key with access to Astra. Keep automatic reload off if you want no automatic purchases. The $1 monthly experiment cap is independent of any initial credit purchase.

## 5. Give this task to Codex

You can start coding before any credentials or DNS are ready. Replace the Worker address below if available.

```text
Read AGENTS.md, CODEX-PROMPT.md and all referenced files. If I supplied the consolidated brief, materialize its named sections first. Implement and test the $100,000 cash-only paper cooperative, including agent-built tools, one vote per worker-member, the amendment procedure and the shared purpose, ethical duties and research rules in docs/ALIGNMENT.md and docs/ETHICS.md. Implement the daily briefing, stacked report archive and linked charts at all five timescales in docs/BRIEFING.md. Include the ethical case studies, regular worker and moral self-assessments, evidence of follow-through and offline archive demonstration. Confirm every model path receives the current constitution summary and each worker’s stake. Deploy the public site to GitHub Pages and update the existing tradebot Worker via GitHub Actions using the tradebot-production environment. The Worker origin is <paste only the public https://…workers.dev address here>. DNS stays at Squarespace. Follow docs/DEPLOY.md and verify both releases. Leave the experiment unstarted and results unpublished. Finish all independent work if blocked, then give me one short list of missing inputs or owner actions. Never ask for secret values in chat.
```

## Before pressing Start

The 73 acceptance cases in `docs/ACCEPTANCE.md` are requirements for Codex to implement and run. Check the release evidence and try the offline demonstration first.

1. **Account and limits.** Check owner login, $100,000 simulated starting balance, current model prices and shared resource headroom. Start verifies a maximum margin multiplier of 1× and long-only mode. Review any proposed restrictions in the confirmation. The bot uses only settled, uncommitted cash and ignores extra buying power, even when the screen shows $200,000.
2. **Strategy.** The cooperative chooses its holding periods. Initial defaults include a 3% entry-spread limit and up to 20 monitored candidates. Try an overnight position that rises above $5. Existing shares can stay or sell. Neither the ask nor the purchase limit may reach $5 on an addition. Check that expiry of a partly filled DAY order preserves the shares already bought.
3. **Pause.** Test the 48-hour control while invested. Pausing keeps positions and attempts to cancel outstanding simulated orders. Compare settled cash with the value of holdings. Look for a stale-price warning and a single reconciliation on resumption.
4. **Governance.** Review the shared research bylaw in `docs/ALIGNMENT.md`. Its 10% ceiling applies to safely spare free capacity. Follow a protected challenge, an unsupported objection that leaves unrelated work free to proceed, a role ending without loss of membership and a justified deactivation that acknowledges the loss.
5. **Ethics.** Find the rock and accessible path example and a profitable proposal revised to protect others. Check that Scout can want a new role, acknowledge the cost and still have a fair voice. Follow a worker who still wants an option it declines, a review that changes a policy and a disagreement left open.
6. **Reports.** Navigate from a year to quarters, months, weeks and days. Find a paused date and a correction. Follow a reflection to the next decision. Check all five market comparisons, including a gain that trails the market, a missing reference and a shortened interval.

Starting the agents and publishing delayed aggregate results remain separate decisions.
