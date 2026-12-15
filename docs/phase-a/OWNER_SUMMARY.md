# Phase A, demo and telephony: owner summary

**13 December 2026.** Everything below is **built and tested on this machine, not committed and not deployed.** You commit once at the end. This is not a go-live approval: you decided that customer go-live also waits for phase B and Communications P0–P3.

## What phase A gives you

- **Stop-ship fixes (A1–A9):**
  - safer sign-in (2FA, IP allowlist, secrets encrypted at rest);
  - public forms that can't be abused;
  - automations that fail safely;
  - email that unsubscribes properly and respects quiet hours;
  - admin-only settings;
  - protection against the CRM being tricked into calling internal addresses;
  - a complete activity history;
  - honest form validation;
  - one phone-number standard everywhere.
- **Contextual "Create":** new records open pre-filled from wherever you start (lead, case, call outcome).
- **Demo workspace:** `npm run demo:seed` / `demo:reset`. Six role logins on `@unnati-demo.example`, password `Unnati-Demo#2026` locally; production needs `DEMO_PASSWORD`.
- **Telephony rework:**
  - a custom dialler connector flexible enough for MCube-style providers;
  - a secret call-update link;
  - outcome reports back to the dialler;
  - an agent phone panel;
  - incoming-call popups routed to the right person;
  - team caller IDs and numbers;
  - a Test tab that previews requests and places a confirmed test call;
  - a new phone settings screen with tabs.
- **Independent reviews:** a whole-branch review (0 Critical, 16 Important, all fixed) and a telephony review (0 Critical, 3 Important, all fixed, plus 9 Minor fixes).

## How it was checked (final gate, 13 Dec)

- Full automated tests: **365 test files, 4,455 tests, all passing**; type check and lint clean.
- All **88 database smoke tests** pass, run one at a time on a throwaway database with the demo seed last.
- The **production build** passes.
- **Not run:** the 51 browser-driven UI smokes (no browser here). That's what your browser check below covers.

## Deploy checklist (in this order)

1. **Commit and push** the working tree (you).
2. **Production `.env`:**
   - `MARKETPLACE_SECRET_ENCRYPTION_KEY` must be set. If it is missing on an existing install, set it to **the current `JWT_SECRET` value**, never a new random one: older saved secrets were encrypted with a key derived from `JWT_SECRET`, and a new value makes them unreadable;
   - set `APP_URL` to the public https address;
   - set `DEMO_PASSWORD` only if you seed the demo in production;
   - leave `FILE_STORAGE_DRIVER=local` until the S3 buckets exist.
3. **Stop web and worker**, run the migrations (0148–0168), then start them again. 0165–0167 are Communications P0 safety migrations, tested on throwaway databases.
4. **Run once after deploy:**
   - `npx tsx scripts/encrypt-secrets-at-rest.ts` (dry run first); (Since G5, 13 Dec 2026: this alias of `scripts/secrets-rewrap.ts` is a dry run unless `--apply` is given; after the G5 release use `secrets-rewrap.ts` per docs/runbooks/SECRET_KEYS.md.)
   - then `npx tsx scripts/recompute-rule-scores.ts`.
5. **Caddy:**
   - pin the image version and reload Caddy (the agent-panel frame needs it);
   - check `curl -sI https://<your-domain>/api/integrations/telephony/agent-panel/frame` shows exactly one `Permissions-Policy`;
   - run the IP check from the plan before any customer turns on the IP allowlist.
6. **Platform admins** enrol two-factor.
7. **Build memory:** on a quiet machine the production build passed with Node's default memory (13 Dec), so the Docker build needs no change. If a busy build server ever runs out of memory, set `NODE_OPTIONS=--max-old-space-size=8192` for the build step.
8. **Leave switched off:**
   - the ID-only notification producer (Communications B07; a separate, approved rollout);
   - model scoring;
   - the voice bot.

## Your browser check (owed before customers)

- **Records:** contextual Create forms; the call chip on records; Activity and History tabs on a lead and an opportunity.
- **Security:** IP allowlist page; 2FA enrolment; API keys page (create a key, the expiry picker, revoke).
- **Phone settings** (Settings → Integrations → Phone system):
  - provider card;
  - Numbers & agents;
  - Call updates (secret link, field names, status words);
  - Agent panel & popup;
  - Teams;
  - Compliance & queues;
  - Test tab (preview, test call, try a call update);
  - Recent Call Logs badges.
- **Live calls:** an incoming-call popup (390 px phone width, light and dark); the agent panel microphone after the Caddy reload.
- **Messaging:** campaign composer (save, then edit a drip campaign); case inbound email creates a case and sends the auto-acknowledgement.

## Known limits (parked deliberately)

- **Telephony Minors (details in the ledger):**
  - admins can still see saved header values and the signing secret in settings (accepted);
  - call correlation is best when the dialler echoes `{{call.id}}` (the guide says so);
  - a few extra smoke checks are wanted.
- **Whole-branch review Minors:** listed in the FIX-A..D reports (for example, the lock-order risk M2 was fixed; others remain parked).
- **Smoke fixtures:** smoke tests assume a developer database: the seed admin `admintest@test.com`, a platform admin and a lead. On a fresh database, seed those first.

## What's next (already planned)

- **Phase B, operate safely:** plan at [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md). All 11 of your decisions are recorded. It waits for your "start phase B". It covers:
  - backups to S3 Mumbai with a 30-day lock;
  - Better Stack monitoring;
  - the restricted database login before go-live;
  - legal templates with lawyer review;
  - the DPDP notice on forms;
  - recording notices;
  - retiring the website tracker.
- **Communications:** P0 continues (inputs needed from you: AWS buckets/IAM, server access for measurements). The P1 plan is drafted at [../communications-p1/P1_PLAN.md](../communications-p1/P1_PLAN.md), with 8 decisions to ask when P1 nears.
