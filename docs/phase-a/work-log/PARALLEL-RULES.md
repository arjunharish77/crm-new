PARALLEL WORK. Other agents may be editing OTHER files in this repo right now.

The other telephony tasks own these files:
- T10 (outcome push): dispositions.ts, telephony-disposition-push.ts, telephony-secrets.ts, webhook-outbox.ts, migrations/0168_*;
- T11 (agent panel): next.config.ts, deploy/vps/caddy/Caddyfile, the api/integrations/telephony/agent-panel routes, dashboard-layout.tsx, agent-panel-dock.tsx, telephony-agent-panel.ts;
- T17 (docs): docs/TELEPHONY_CUSTOM_CONNECTOR.md, docs/PLIVO_CONNECTOR_SETUP.md, docs/PHONE_NUMBER_STANDARD.md, src/lib/settings-pages.ts.

A separate "Communications P0" stream may also be active. It owns API keys, SCIM, auth/password, module switches, the worker core and scripts/lib/*. Never edit those, and preserve their changes.

Rules for working alongside them:
- Touch ONLY the files your brief needs. If you need a file in someone else's list, STOP and report NEEDS_CONTEXT.
- When tsc, the full vitest run or lint:crm fails ONLY in files you didn't change, wait 3–5 minutes and re-run (up to 3 times). If it persists, report it as "from a parallel task".
- Run smokes one at a time, and never leave anything running in the background.
- NEVER run scripts/demo-seed-smoke.ts.
- Only the T10 task creates a migration. Run `ls migrations | tail -3` first; if 0168 is taken, use the next free number and report it.
- There are no live customer tenants.
- In your report, list the EXACT files you changed.
