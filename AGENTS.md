# Getloy Status Page

Upptime-based status page for Getloy services, published at
https://status.getloy.com (GitHub Pages, served from the `gh-pages` branch).

Brand spelling: the product is written **Getloy** (capital G, the rest lower
case), never "GetLoy". (Jeff, 24 Dec 2026)

## Monitors

`.upptimerc.yml` is the single source of truth for what is checked and how.

| Monitor | Target | Notes |
|---|---|---|
| Exchange Rates API | `https://api.getloy.com/rate/` | sends `X-API-KEY` from the repo Actions secret `GETLOY_RATES_API_KEY` |
| NSSF Exchange Rate | `https://api.getloy.com/rate/nssf` | same secret |
| NBC Cambodia (upstream) | `https://www.nbc.gov.kh/` | needs the browser User-Agent in the config: NBC answers 403 to default/bot UAs |
| NSSF Cambodia (upstream) | `https://www.nssf.gov.kh/` | same browser User-Agent |
| NBC Bakong API (upstream) | `https://api-bakong.nbc.gov.kh/v1/check_transaction_by_md5` | no credentials; 200/401/405 expected; body "currently unavailable" counts as down |
| ABA PayWay API (upstream) | `https://checkout.payway.com.kh/api/payment-gateway/v1/payments/purchase` | no credentials; 405 expected |

## Naming and ticket policy

- Getloy's own services carry plain names. Third-party services Getloy depends on
  but does not own carry "(upstream)" (Jeff, 25 Dec 2026: we are not them, we just
  monitor).
- Upstream monitors never open incident issues. Issue #6, labelled `maintenance`,
  lists their slugs in `expectedDown`; while it is open and inside its window,
  Upptime suppresses issue creation for them. The page card and graphs still show
  the real status. When an upstream monitor is added or renamed, add its slug to
  issue #6; extend its `end` (2030-01-01) before it passes, or Upptime closes the
  issue and tickets resume.
- Upstream uptime counters start at 2026-01-01: `startTime` in each upstream
  `history/<slug>.yml` is set to that date so short or broken early history does
  not dominate the percentages.
| Bakong API (NBC) | `https://api-bakong.nbc.gov.kh/v1/check_transaction_by_md5` | GET with no token: answers when up (401/405), 503 with "Service is currently unavailable" (errorCode 20) when NBC's API is down, as on 25 Dec 2026 from 16:33 ICT. Never put a Bakong token here: real checks are limited to 100 a day, shared with posinfra |
| ABA PayWay API | `https://checkout.payway.com.kh/api/payment-gateway/v1/payments/purchase` | GET answers 405 (the API takes POST): proves the gateway answers |

Known behaviour of the NBC monitor (checked 2026-12-24): NBC answers **403 to
GitHub Actions runner IPs even with the browser User-Agent** (the same UA gets
200 from a normal residential/office IP, and node-libcurl was verified locally
to send the header UA over its built-in default). 403 is therefore in NBC's
`expectedStatusCodes`, and the monitor confirms NBC is reachable and answering,
not that it serves content to us. The authenticated rates-API monitors above
are the reliable business signal; the rates API reads MEF as its primary source
and only falls back to NBC.

How the secret reaches the monitors: the generated workflows pass a
`SECRETS_CONTEXT` env built from an allowlist the generator derives from the
`$GETLOY_RATES_API_KEY` reference in `.upptimerc.yml`; the action hydrates it
into its environment before making requests. To rotate the key: update the
Actions secret in repo Settings, no code change needed.

Not monitored here: **ACLEDA's e-payment gateway** (`epayment.acledabank.com.kh:8443`). It answers 302 from
Cambodia and from chaktomuk (Singapore), but GitHub Actions runners get no answer at all (timeout, code 0;
checked 25 Dec 2026), so it would show down all the time. It needs a check run from an Asian host instead.

## Workflows

- **Uptime CI** (every 5 min): runs the monitors, commits results into
  `history/`, opens and closes incident issues (assigned to `jflaflamme`).
- **Response Time CI** (daily 23:00 UTC): response times per monitor.
- **Static Site CI** (daily 01:00 UTC): builds the status site and deploys it
  to `gh-pages` (peaceiris/actions-gh-pages).
- **Summary CI** (daily 00:00 UTC): refreshes the README summary.
- **Graphs CI** (daily 00:00 UTC): regenerates uptime graphs.
- **Setup CI**: one-time repository setup (labels, incident issue template).
- **Update Template CI** and **Updates CI**: intentionally disabled.
  Update Template regenerates every workflow daily and cannot push
  `.github/workflows/*` changes with `GITHUB_TOKEN` (that needs the
  `workflows` permission, which no workflow can grant itself), and Updates CI
  uses an action on the removed node12 runtime. To upgrade Upptime: bump the
  `upptime/uptime-monitor@vX` pins by hand, or run the generator locally
  (`node dist/index.js` from the upptime/uptime-monitor repo at the target
  tag, with `INPUT_COMMAND=update-template`, `GITHUB_REPOSITORY` and a token
  in the environment) and push the result as a human.

## Running things by hand

All Upptime workflows share one concurrency group, so never dispatch two of
them at the same time: the queued run gets cancelled. Dispatch one, wait for
it to finish, then the next.

```sh
# run the monitors now
gh api repos/getloy/getloy-status/actions/workflows/uptime.yml/dispatches -X POST -f ref=main
# rebuild and redeploy the site now
gh api repos/getloy/getloy-status/actions/workflows/site.yml/dispatches -X POST -f ref=main
# watch
gh run list --repo getloy/getloy-status
```

## Infrastructure facts

- The repo is **public**: GitHub Pages on the current plan does not support
  private repositories, and the contents (monitor config, uptime results)
  hold nothing secret.
- Pages source: `gh-pages` branch (legacy build), created and updated by
  Static Site CI. The custom domain comes from the `CNAME` file in the
  deployed export.
- DNS: Cloudflare zone `getloy.com` (Innolabs Geekho account), record
  `status CNAME getloy.github.io`, **DNS-only (not proxied)** so GitHub can
  issue and renew its own Let's Encrypt certificate. Do not enable the
  Cloudflare proxy on this record without re-testing certificate issuance.
- Incident issues are the alert channel: a monitor that flips to down opens
  an issue assigned to `jflaflamme` and closes it when the monitor recovers.