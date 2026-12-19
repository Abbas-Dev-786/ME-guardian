# Alerting

Workers logs and traces record what happened (D9). The monitor Worker decides when
something needs a person and tells them.

## How it works

`guardian-ops` (`web/cloudflare/ops-worker.mjs`, cron every 5 minutes) is the one scheduled
Worker per environment. The Workers Free plan allows 5 cron triggers per account, so the
monitor, stuck-transaction cancellation (through the relayer's private `/cancel-stuck`) and
the daily retention (03:00–03:05 UTC; jobs through the jobs Worker's private `/retention`)
all run from it. Each run applies the checks in `web/server/monitor.mjs`:

| Alert | Severity | Fires when | Runbook |
| --- | --- | --- | --- |
| `relayer-lane-blocked` | critical | A relayed payment is unresolved for over 15 minutes; it holds the shared relayer nonce for every tenant | `incident-runbook.md`, stuck nonce |
| `relayer-balance:<address>` | critical | A relayer has less than 3e10 wei (10 relays at the D4 ceiling) | relayer out of gas |
| `monitor-failed` | critical | The checks themselves could not run (database or RPC down) | RPC or D1 outage |
| `payments-paused` | warning | The platform stop switch is on | stop switch |
| `failed-operations` | warning | 5 or more payment operations failed in the last hour | — |
| `global-gas-budget` | warning | 80% of the shared daily relayer gas budget is used | — |
| `me-lookup-budget` | warning | 80% of the daily ME ID lookup budget is used | ME ID cost spike |
| `multiple-mandates:<vault>` | warning | A vault has more than one active mandate (Guardian stops paying from it) | multiple active mandates |
| `mandate-expiring:<vault>:<agent>` | warning | A vault's selected agent expires within 48 hours | — |

An alert is sent when it starts, repeated every 6 hours while it lasts, and sent once as
**resolved** when it clears (`alert_state`, migration 0022). Messages hold only public data
and counts.

Every alert is written to the Worker log as `GUARDIAN ALERT {…}`. To also receive it in
chat, set a webhook as a secret. The body carries both `text` (Slack) and `content`
(Discord):

```
npx wrangler secret put GUARDIAN_ALERT_WEBHOOK_URL -c web/cloudflare/ops-wrangler.jsonc
```

(staging: the staged `ops-wrangler.jsonc`, Worker `guardian-ops-staging`). The ops Worker
also needs `GUARDIAN_RELAYER_SERVICE_TOKEN` and `GUARDIAN_JOBS_SERVICE_TOKEN`, the same
values the app holds. A failed scheduled task is logged as a `GUARDIAN ALERT`. The URL
must be `https://`. Thresholds can be changed with the `GUARDIAN_ALERT_*` variables listed
at the top of `web/server/monitor.mjs`.

## Cloudflare's own notifications

Recommended in addition, in the Cloudflare dashboard (Notifications), because they cover
the case where the monitor Worker itself is not running: Workers error-rate and
script-failure notifications for every `guardian-*` Worker, and D1 usage notifications.
These need the dashboard or an API token with Notifications permissions; the OAuth login
used for deployments does not include it.
