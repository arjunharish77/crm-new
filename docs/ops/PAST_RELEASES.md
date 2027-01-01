# Steps of past releases

What had to be done for the releases of 25 December 2026 to 1 January 2027, kept as it was written. **All of them are live; nothing here is to be done again.** It is useful for three things: what people noticed after a release, how a large index was built beforehand, and how old calls were corrected from a phone system's list. The procedure for the next release is in [OPERATIONS.md §2](OPERATIONS.md#2-deploying-the-crm-owner-one-step-at-a-time); which release runs is in the [LEDGER](../LEDGER.md#production-release-history).

Moved here from OPERATIONS §2.2 on 1 January 2027. Commit names and "put the server on …" lines are of that day: never use them now.

**The release with migration 0212** (WhatsApp settings and reports, built 25–26 Dec 2026; goes out together with 0211).

*Before the deploy: how large is the audit log?* 0212 builds an index on `"AuditLog"` inside the migration, and gives up after 60 seconds (then nothing has changed). Its other indexes are on small tables. Read the size:

```bash
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select reltuples::bigint as about_rows, pg_size_pretty(pg_total_relation_size(oid)) as size from pg_class where oid = 'public."AuditLog"'::regclass;
SQL
```

Up to a few million rows: nothing to do. More than that: build the index beforehand, under the same name, while the CRM runs. This is a change to the production database and needs the owner's yes:

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
create index concurrently if not exists "AuditLog_tenant_action_created" on public."AuditLog" ("tenantId", action, "createdAt");
select indisvalid from pg_index where indexrelid = 'public."AuditLog_tenant_action_created"'::regclass;
SQL
```

The last line must print `t`; the migration then finds the index in place. With `f` the build didn't finish: ask before going on, because the migration would accept the unfinished index.

*After the deploy: put "Waiting for a reply" right once.* When `sudo $DC ps` shows web and worker of the new version only:

```bash
sudo $DC exec -T worker node_modules/.bin/tsx scripts/ops/whatsapp-waiting-repair.ts
```

It prints one line: how many workspaces it looked at and how many chats it corrected. It works the column `waitingSince` out again from each chat's own messages; it reads out, sends and changes no message, and can be run as often as wanted. **Run it again after any rollback and roll-forward:** an older version stores messages without keeping that column.

**The release with migration 0213** (MCP server, built 26 Dec 2026; 0213 approved by the owner on 26 Dec 2026).

- The migration must be in the database before the new version starts, as the deploy script does it. Password changes, deactivating a person and signing out a device write to its tables and fail without them.
- Nothing opens by itself: the module is off for every workspace until the Super Admin switches it on ([mcp](../crm/modules/mcp.md)).
- On a rollback, also remove the job schedule `mcp.upkeep` by hand. The tables can stay.

**The release with migration 0214** (MCP version 2, deployed 27 Dec 2026): one new empty table, nothing to do before or after. On a rollback the table can stay.

**The release with migration 0215** (help centre, points approval and the fixes of 27 Dec 2026; committed in `964fea9`, CI green, not released): two new tables, `"PlatformSettings"` (one row, help centre shown) and `"GamificationPointsReview"` (empty). It changes no existing table. It has to run before the new image starts, which `deploy.sh` does: without the second table the automation step "Award gamification points" fails, and without the first one the help links stay hidden. After the deploy: Super Admin → Platform settings shows the switch. On a rollback both tables can stay; points that wait for approval stay waiting until the new version is back.

**The release with migrations 0216 and 0217** (targets, journeys, stage rules, applications, blocked numbers, API reference and many faults; committed in `e7f4b08`, whose image build failed for lack of memory, fixed in the commit after it; **both approved for production by the owner, 27 Dec 2026**). It goes out after `964fea9` (0215) or together with it.

- **0216:** one new column on `"MarketingJourney"`; eight new tables; triggers on `"Lead"`, `"Opportunity"`, `"Application"` and `"User"` that note status, stage, owner and team changes from then on; eight small indexes on `"Activity"`, `"Task"`, `"Lead"`, `"Opportunity"` and `"OpportunityStageHistory"`. No existing row is changed. It takes a short lock on those tables (gives up after 5 seconds and can simply be run again).
- **0217:** one new column each on `"StageDefinition"` and `"OpportunityStageHistory"`. No existing row is changed.
- *Before the deploy: how large is `"Activity"`?* Run the read-only query of 0212 above with `"Activity"` instead of `"AuditLog"`. Up to a million rows: nothing to do. More: build `"Activity_lead_link"` and `"Activity_opportunity_link"` beforehand with `create index concurrently`, exactly as written in the migration, and check that both are valid. That is a change to the production database and needs the owner's yes.
- *After the deploy:* `/api/health`, and that the jobs run (`sudo $DC logs worker --since 5m`), among them the new `targets.refresh`.
- *On a rollback* everything can stay: the older version ignores the tables and columns, and the triggers go on noting changes.

*What people notice without anybody switching something on. Tell the admins before the release:*

| What changes | What to do |
|---|---|
| **Times typed in automation steps** ("Due at", "Reminder at", "Resume at") are the workspace's time. They were read as UTC, so 10:00 happened at 15:30 in India | Open automations with a typed time. If somebody typed an earlier time on purpose, correct it |
| **"Before" and "after" a day in conditions** start at the workspace's midnight, no longer at 05:30 in India. The same for the start and end dates of assignment rules | Nothing; a record dated between 00:00 and 05:30 can now match differently |
| **A shared report or metric that filters by a field hidden from the person** shows "This report uses something that your role can't see, so it can't be shown to you.", and its scheduled sends for them stop working; its rows were wrong before | Nothing; if somebody needs the report, make the field visible to them or take the filter out |
| **Pipeline by stage, Where deals get stuck, Lead groups over time and Leads being missed** are closed to people from whom the stage or the lead's status is hidden, and so are stage widgets on their dashboards | Nothing; look at permission templates that hide Stage if somebody misses a report |
| **"On" a day in a condition works** ("Is" with a date in automations). It never matched before, so a points rule, commission rule or automation that uses it can begin to act | Before the release, look for active rules and automations with "On" or "Is" and a date, and switch off what shouldn't start |
| **An automation whose "No" or "Else" path was deleted ends there.** People went down the other path before, so some messages stop | Look at automations with If/else and only one path |
| **Journeys start everybody who joins later.** People who joined earlier without getting a step are only counted; a button starts them | Decide per journey |
| **Messages and webhooks go out faster**; each campaign keeps its limit per minute | Nothing |
| **Admins get a daily notice** when three or more calls (and a fifth of all) couldn't be started | Open **Connection health** |
| **Phone numbers typed into names, companies and titles are hidden** for people who may not see numbers | Nothing |
| **Scheduled reports ask for approval again** when their view was changed after the approval | Approve once |
| **An application's owner** can be changed only by somebody with the "manage" right | Check the permission template of whoever hands applications over |
| **Automations from before December 2026** show the switch **Use up-to-date details**, off | Turn it on one by one after reading the conditions |
| **Opportunities show the student's name, phone and email** to everyone who can open the opportunity, also to roles without Leads; files of opportunities have two new columns, phone and email, and their Lead column is filled in for them too | Where that isn't wanted, hide Name, Phone and Email for **Lead** in the permission template of those people **before** the deploy (today a role without Leads doesn't see them) |
| **WhatsApp from an opportunity:** who can open an opportunity reads the student's whole WhatsApp chat, colleagues' messages included, and writes in it when they may change the opportunity. A role with Leads "none" that says nothing about Opportunities gets this too | Look at the roles that shouldn't: set Opportunities to "none" or "read" for them **before** the deploy |
| **Campaigns to opportunities:** a view with both tabs asks "Leads" or "Opportunities"; what is sent about an opportunity counts towards that lead's limits | Nothing to do; campaigns made before still go to leads |
| **A rejected template never sends,** also while "Send only approved templates" is off (SMS, older email campaigns, WhatsApp through another provider, automations) | Look for templates marked Rejected that are still in use; correct and save them, then choose the new version |

*Off until an admin sets it up:* targets and stage rules.

**Released together with it** (owner, 28 Dec 2026: "ok, single deploy"; migrations 0215 to 0218 in one deploy; rollback `sha-fa03a99`): the four additions of the finish and safety batch, MCP version 3, the automation triggers on an opportunity, the clean-up of ended imports, and the ring time of calls. The new job `communications.emailAlerts` must show in the worker's log. On a rollback nothing has to be removed: an older worker removes the schedule by itself.

*What people notice:*

| What changes | What to do |
|---|---|
| **Files of reports made in the report builder** wait for approval when a column is on the list in Settings › Export rules; only reports by an AI app did before | Tell whoever approves exports |
| **Super Admins get notices about email problems**, and the server check reports the urgent ones to Better Stack (`email:…`) | On the first day, look at Email health for old leftovers: each kind gives one notice |
| **Reports sorted by name** can have another order: names ending in a number were in the wrong place | Nothing |
| **Automations that start from an activity or a task on an opportunity** stay quiet until an admin publishes them again; this trigger never worked before | Look at the automations list: it shows which ones. Publish those that are still wanted |
| **An automation builder left open during the deploy** asks to reload before publishing | Reload |
| **Imports that failed, or were rejected or cancelled, more than 14 days ago** lose their stored rows within about six hours; their report stays | Nothing |

**Migration 0218 in the same deploy** (ring time of calls, 28 Dec 2026; approved by the owner that day; deployed 28 Dec 2026): one new empty column on `"TelephonyCallLog"`, no row changed. It has to run before the new version starts, as `deploy.sh` does: call updates fail without it. On a rollback the column can stay.

*Correct old calls from the phone system's list* (once, after that release; changes the production database, so only with the owner's yes to the preview). Save the list as CSV with the call IDs as text, copy it to the server, then:

```bash
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
FIX="node_modules/.bin/tsx scripts/ops/call-times-correction.ts"
# Preview; changes nothing. The column names are those of the file.
sudo $DC exec -T worker $FIX --workspace "<exact name>" --call-id "<column>" --talk "<column>" --ring "<column>" < calls.csv
# The same line with --apply before "< calls.csv" corrects the calls.
# Puts everything back (preview without --apply):
sudo $DC exec -T worker $FIX --workspace "<exact name>" --undo --apply < /dev/null
```

It prints counts and call IDs, never names or phone numbers. Take a backup first, and delete the file from the server afterwards.

**The release after `sha-2a316c8`** (recording player, fewer requests, built and deployed 28 Dec 2026 as `sha-5f881b7`; no migration, no new setting; rollback `sha-2a316c8`).

| What changes | What to do |
|---|---|
| **Recordings** open in a window from a speaker button, on answered calls only. All sound now comes through the server, up to 50 MB for each call; before, the browser opened the dialler's own link | Right after the deploy, play and download one real recording on the live CRM. If it can't be played, the window says why: note that sentence |
| **The incoming-call window** shows calls of the last five minutes only; closing it closes it in all tabs | Nothing; old unread calls stay in the notifications |
| **A change to a setup list** (statuses, fields, types, branding) can take up to a minute to show for other people's newly opened tabs | Nothing |

**The release with migrations 0220 to 0229** (portals, both builds, SMS providers, fields for applications; `96c24af`; all ten approved for production by the owner, 30 Dec 2026). Migration 0230 (lead sources) isn't in it.

- **Lead sources may already be on `main` by then:** put the server on this commit by name, `git fetch origin && git reset --hard 96c24af`, not on `origin/main`.

- The migrations make new tables and add empty columns; 0229 drops one unused index on `"CustomFieldValue"`. No existing record is changed.
- *Before the deploy, after the pull:* check the new Caddyfile in a throwaway container with made-up domains (it must end with "Valid configuration"):

  ```bash
  sudo docker run --rm -v "$PWD/deploy/vps/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" \
    -e APP_DOMAIN=app.example.com -e API_DOMAIN=api.example.com -e UNNATIVIDYA_DOMAIN=www.example.com -e ACME_EMAIL=ops@example.com \
    caddy:2.11.4-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  ```
- *After the deploy:* `deploy.sh` doesn't touch Caddy. Recreate it (`sudo $DC up -d --no-deps --no-build --pull never --force-recreate caddy`); the sites are away for a few seconds. Until then the CRM works as before, but a portal's payment windows and videos would be blocked.
- `FILE_SCANNER` stays empty until the scanner is set up in AWS (section 4): live portals take no files until then.
- New jobs: `portals.sweep` and `portalPayments.sweep`, every minute.
- Portals are off for every workspace until the Super Admin switches them on.
- *On a rollback* everything in the database can stay, and the older worker removes the two schedules by itself.

**All three together, `6778466`** (portals, lead sources, first contact; migrations 0220 to 0235, all approved for production by the owner; rollback `sha-3a1b4fa`). **Deployed 31 Dec 2026** as `sha-6778466e`; rehearsed the same evening ([LEDGER](../LEDGER.md)). Put the server on `6778466` by name. The steps are those of the portals release above: check the Caddyfile, build, `deploy.sh`, then recreate Caddy once (it also holds the line that phone and browser alerts need). More jobs than in that list: `firstCalls.advance` every 5 seconds, `bookings.sweep` and `adResults.sweep` every minute.

*What changes without anybody switching something on:* an API push for a lead that is there already answers 200 and updates it by the capture rules (it was the error 409); a form set to "Update" fills only empty fields at first, recognises people by phone too and starts "lead updated" automations; forms anybody can open never change or add a phone or email on a known lead; every form, ad, API push and chat leaves a "Lead capture" activity.

**Release A of the January 2027 audit** (committed 1 Jan 2027, `acbb97f`; deploy `a040066`, the same code with more time for CI's database job; one migration, 0236, approved for production by the owner; rollback `sha-6778466e`; no new setting). CRM, Caddy and the website; the Communications containers stay as they are. The repository is public, so deploy on the day it is pushed, as soon as CI is green. **Deployed 1 Jan 2027, 20:07 IST** as `sha-a0400668`.

- *Before the deploy, each with its own yes, all read-only:*
  - which workspaces have a retention rule, and what 0236 makes of it (periods under 365 days become 400; empty stays empty):

    ```sql
    select t.id, p."auditLogRetentionDays" as days, p."lastEnforcedAt" from "DataRetentionPolicy" p left join "Tenant" t on t.id = p."tenantId";
    ```
  - each workspace with a voice bot has the right phone country, and bots that call abroad: after the deploy a bot calls only the workspace's own country until other countries are added in the bot's Calling tab; waiting calls to other countries become "Not called";
  - whether a file `apps/unnatividya/.env` exists on the server (`ls`, never its contents): it no longer goes into the images;
  - no website admin uses a password of more than 200 characters.
- *After the pull, before the deploy:* check the new Caddyfile in a throwaway container (command above; it must end with "Valid configuration").
- *Order:* build the CRM image, `deploy.sh`, then the website image and its container (no website migration), then recreate Caddy once. Recreate Caddy the same day: the smaller request limits are partly in it.
- The deploy can take up to two minutes longer when long jobs run: the worker finishes them first. Web's own clean stop works from the deploy after this one.
- *After the deploy:* health; a normal CRM sign-in, a normal website admin sign-in, one website enquiry; then requests that are too large, which must be refused:

  | Address | Body | Answer |
  |---|---|---|
  | CRM `/api/auth/login` | 2 MB | 413 |
  | CRM `/api/cases/x/attachments` and `/api/agency/x/uploads/y`, not signed in | 2 MB | 401 |
  | Website `/api/newsletter/unsubscribe` and `/api/admin/login/request` | 100 KB | 413 |

- *What changes without anybody switching something on:* messages and calls that a change made by an AI app would set off wait in AI requests until a person confirms them (Settings > AI apps and agents > Settings can allow them); a new phone number or email from an AI app always waits; bots stop at 600 minutes a day for the workspace (Voice bots > Limits); typed dates are read day first and an unreadable date is refused; leaving a support visit asks for the Super Admin's own two-factor code; counters of failed sign-ins start again once.
- *Later, each with its own yes:* four read-only checks for calls without a lead and for dates stored with day and month swapped (in the private audit folder); the rebuild rehearsal on a rented server.
- *On a rollback* migration 0236 can stay: the older version works on it; only saving an audit-log period under 365 days fails there. Put the older Caddyfile back with the older checkout.

**Release B of the January 2027 audit** (`sha-488722ca`, live since 1 Jan 2027, 23:13 IST; migrations 0237 and 0238; no new setting). CRM and Caddy; the website and the Communications containers stayed as they were. The read-only checks before it were clean.

- *Before the deploy, each with its own yes, all read-only:*
  - how many repeated rows 0237 deletes (only repeats; the earliest of each visit and step stays, so the drop-off report's figures don't change):

    ```sql
    select count(*) as rows_now, count(*) - count(distinct ("formId", "sessionId", "tabId")) as repeats_to_delete from "FormProgressEvent";
    ```
  - leads longer than the guard of 0238. Not 0: shorten them first, because afterwards such a lead can't be saved:

    ```sql
    select count(*) as too_long from "Lead" where length(name) > 1000 or length(email) > 320 or length(phone) > 100 or length(company) > 1000 or length(source) > 1000;
    ```
  - workspaces without a limit for the AI assistant that spent 15 US dollars or more this month (from the deploy on they stop at 25 until an admin sets a limit):

    ```sql
    select u."tenantId", round(sum(u."estimatedCostUsd"), 2) as usd_this_month from "AiUsageLog" u left join "AiProviderSettings" s on s."tenantId" = u."tenantId" where u."createdAt" >= date_trunc('month', now()) and s."monthlySpendLimitUsd" is null group by 1 having sum(u."estimatedCostUsd") >= 15;
    ```
  - workspaces that come near 500 messages a day after form entries on a normal day (a long series of messages counts each one). WhatsApp templates and calls aren't in this figure. For a workspace it names: raise its number in Held messages & calls > Limits right after the deploy, or let its forms ask for a code:

    ```sql
    select o."tenantId", o."createdAt"::date as day, count(*)
      from "CommunicationOutbox" o
      left join "Opportunity" p on o."entityType" = 'OPPORTUNITY' and p.id = o."entityId" and p."tenantId" = o."tenantId"
     where o."createdAt" > now() - interval '30 days' and o."sourceType" in ('WORKFLOW', 'AUTOMATION', 'FIRST_CALL')
       and exists (select 1 from "FormSubmission" s where s."tenantId" = o."tenantId" and s."leadId" = coalesce(p."leadId", o."entityId") and s."createdAt" <= o."createdAt")
     group by 1, 2 having count(*) >= 250 order by 3 desc limit 20;
    ```
  - whether a timer on the server itself opens one of the timed-job addresses. They aren't reachable from outside any more; the worker runs these jobs. No output is the expected answer:

    ```bash
    crontab -l 2>/dev/null | grep -E "process-|retry-failed"; sudo grep -rE "process-|retry-failed" /etc/cron* /etc/systemd/system 2>/dev/null
    ```
- *After the pull:* check the new Caddyfile in a throwaway container (command above).
- *A migration stopped by a lock* (`lock timeout`) has changed nothing: run it again.
- *Order:* CRM image, `deploy.sh`, then recreate Caddy once.
- *What changes without anybody switching something on:* running sign-in locks end and all counters start again once; a public form asks for a code while a flood comes in; messages and calls that unproven entries set off are limited per day, and what is above waits for a person; codes by SMS and WhatsApp go to the workspace's own country only; an incoming bot call above the limits ends after one sentence; a wrong email from outside is left out instead of refusing the lead; the AI assistant has a standard monthly limit of 25 US dollars.
- *After the deploy:* `sudo $DC logs worker --since 5m` shows the new job `entries.held`. Without it nothing that waits ever ends, so web and worker always go out together (`deploy.sh` does that).
- *The firewall rule of [UNDER_ATTACK.md](../runbooks/UNDER_ATTACK.md)* (at most 200 open connections from one address) is a step of its own, on a quiet day.
- *On a rollback* both migrations can stay. Release nothing more in Held messages & calls, and wait until this answers 0, because the older version would run the rest of those automations a second time (what still waits stays where it is and goes on after the next deploy; the 72 hours go on):

  ```sql
  select count(*) from "AutomationQueue" where status in ('PENDING', 'RUNNING') and (record -> '__entryHold' ->> 'only' = 'true' or record -> '__entryHold' ->> 'waits' = 'true');
  ```

  Before going back, take the key `enquiry` out of the `settings` of every portal that has it (a production database change, its own yes): the older version can't read it and would show that portal with default settings. Backup codes for two-factor made after the deploy don't work on the older version; the codes of the app do.
