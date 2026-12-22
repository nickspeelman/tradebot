# Implementation references

These are primary documentation links for the implementer, checked for the December 22, 2026 draft. Recheck mutable APIs, free-tier limits, fees, permissions and model entitlements before deployment. A changed term overrides an old numeric test fixture for production. Keep the old fixture reproducible and add a new version. Never broaden paid access or enable real-money execution to accommodate a change.

## Codex and GitHub

- [Repository instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md) and [Codex cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments)
- [Secure use of GitHub Actions](https://docs.github.com/en/actions/reference/security/secure-use), [secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets) and [environment availability](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)
- [GitHub Pages eligibility](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages), [permitted uses](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits), [Pages workflows](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages) and [deployment environment setup](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
- [Domain verification](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/verifying-your-custom-domain-for-github-pages), [GitHub Pages subdomain configuration](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site) and [Squarespace DNS instructions](https://support.squarespace.com/hc/en-us/articles/215744668-Point-a-Squarespace-domain-to-another-site)

## Cooperative principles

- [International Cooperative Alliance principles](https://ica.coop/en/cooperatives/cooperative-identity) and [U.S. Federation of Worker Cooperatives overview](https://www.usworker.coop/what-is-a-worker-cooperative/). These inform equal membership and shared control. The voting thresholds, helper rules, cooling-off period and software limits are design choices for this simulation.

## Cloudflare

- [Account API tokens](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/), [account ID](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/), [individual Worker grants](https://developers.cloudflare.com/changelog/post/2026-09-15-granular-worker-permissions/) and [Durable Object permissions](https://developers.cloudflare.com/workers/authorization/durable-objects/)
- [Worker permissions](https://developers.cloudflare.com/workers/authorization/workers/), [GitHub Actions](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/), [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) and [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) and [version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/)
- [Access provisioning](https://developers.cloudflare.com/cloudflare-one/access-controls/cli-commands/), [path coverage](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/), [Worker identity](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) and [assertion validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [sub-agent schedule ownership](https://developers.cloudflare.com/agents/agent-class/sub-agents/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Workers AI costs](https://developers.cloudflare.com/workers-ai/platform/pricing/) and [spending limit scope](https://developers.cloudflare.com/billing/manage/spend-management/)

## Models

- [Astra API](https://developers.openai.com/api/docs/models/gpt-6.3-astra), [tool calls](https://developers.openai.com/api/docs/guides/function-calling), [Batch API](https://developers.openai.com/api/docs/guides/batch), [price table](https://developers.openai.com/api/docs/pricing), [spending limits](https://help.openai.com/en/articles/6614457-troubleshooting-api-usage-and-spend-limits) and [usage policies](https://openai.com/policies/usage-policies/)
- [Workers AI GPT-OSS 20B](https://developers.cloudflare.com/workers-ai/models/gpt-oss-20b/) and [120B](https://developers.cloudflare.com/workers-ai/models/gpt-oss-120b/)

## Alpaca and settlement

- [Trading account fields](https://docs.alpaca.markets/us/docs/account-plans), [account type limitations](https://alpaca.markets/support/alpaca-cash-accounts), [read account configuration](https://docs.alpaca.markets/us/reference/getaccountconfig-1) and [paper-account restrictions](https://docs.alpaca.markets/us/reference/patchaccountconfig-1)
- [Trading and settlement calendar](https://docs.alpaca.markets/us/reference/legacycalendar) and [SEC introduction to T+1](https://www.investor.gov/introduction-investing/general-resources/news-alerts/alerts-bulletins/investor-bulletins/new-t1-settlement-cycle-what-investors-need-know-investor-bulletin)
- [Paper environment and fill assumptions](https://docs.alpaca.markets/us/docs/paper-trading), [data entitlements](https://docs.alpaca.markets/us/docs/about-market-data-api), [clock](https://docs.alpaca.markets/us/reference/legacyclock) and [snapshots](https://docs.alpaca.markets/us/reference/stocksnapshots-1)
- [Order lifecycle](https://docs.alpaca.markets/us/docs/orders-at-alpaca), [timeout guidance](https://docs.alpaca.markets/us/docs/working-with-orders), [lookup by client ID](https://docs.alpaca.markets/us/reference/getorderbyclientorderid) and [account activities](https://docs.alpaca.markets/us/docs/account-activities)
- [Retail fee schedule](https://files.alpaca.markets/disclosures/library/BrokFeeSched.pdf) and [usage terms](https://files.alpaca.markets/disclosures/library/TermsAndConditions.pdf)

## Private comparison series

- Verify the fund objectives for [SPY and the S&P 500](https://www.ssga.com/us/en/intermediary/etfs/state-street-spdr-sp-500-etf-trust-spy), [IWM and the Russell 2000](https://www.ishares.com/us/products/239710/iwm-ishares-russell-2000-etf), [QQQ and the Nasdaq-100](https://www.invesco.com/qqq-etf/en/about.html) and [DIA and the Dow](https://www.ssga.com/us/en/institutional/etfs/state-street-spdr-dow-jones-industrial-average-etf-trust-dia).
- Check [Alpaca’s US multi-symbol v2 historical bars](https://docs.alpaca.markets/us/reference/stockbars), [feed entitlements](https://docs.alpaca.markets/us/docs/about-market-data-api) and applicable data terms before using real observations. Verify adjustment and session behavior for the selected endpoint. Keep the test series synthetic. Recheck the [paper dividend limitation](https://docs.alpaca.markets/us/docs/paper-trading), [order time in force](https://docs.alpaca.markets/us/docs/orders-at-alpaca) and [corporate action data and processing delays](https://docs.alpaca.markets/us/reference/corporateactions-1).
