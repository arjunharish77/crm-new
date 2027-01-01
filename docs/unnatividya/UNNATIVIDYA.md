# Unnati Vidya website

The independent public website **unnatividya.com** (Next.js app in `apps/unnatividya`, own PostgreSQL database `unnatividya`, own admin/CMS at `/admin`), run on the same VPS and Caddy as the CRM. It helps learners compare online degrees from three universities (Manipal University Jaipur (MUJ), Sikkim Manipal University (SMU), Amity Online), use free tools, read guides, and enquire ("Apply now"); enquiries can be pushed to the CRM. **Never change website code without the owner's explicit approval for that work** ([../WORKING_RULES.md](../WORKING_RULES.md)). Unnati Vidya is also a CRM workspace (the owner's institute) and the first tenant sending email from its own domain (see [../crm/modules/communications-email.md](../crm/modules/communications-email.md)).

## Status (22 Dec 2026)

- **Production:** the 2 Dec 2026 release (`7644e29` "fact recheck, one-person CMS, tool fixes; Next.js 16.4.6", lockfile fix `a9e1cd3`, CI-only `196c3e2`), website migrations through **0013**; catalogue ready (3 universities, 30 courses); public pages 200. Earlier releases: launch Aug 2026; wave 0 on 5 Oct (`2811a1a`); UI redesign + waves 1–5 on 26 Oct (`fa8ca07`/`6178f61`, migrations to 0011, 26 articles + 34 guides in the CMS, 20 drafts queued, crons installed).
- **Working tree:** no uncommitted website changes recorded (memory, 22 Dec).
- **Next owner steps (from 2 Dec, not recorded as done):** publish the facts in the CMS (load updates → publish → verify), the live tool check with real ZeptoMail, Groq and CRM settings (one step at a time), then start the CRM sync worker.

## How it works (architecture)

- **App:** `apps/unnatividya` (Next.js 16.4.6, Node 24), own `tsconfig`, its own lint/type/smoke CI job (`.github/workflows/ci.yml` "Unnatividya website": eslint `apps/unnatividya/src`, export-catalog, tsc, migrate/sync scripts, build, standalone server on port 3100, every `scripts/*-smoke.{cjs,js}` plus the `.mts/.ts` logic suites run from the website folder).
- **Data:** catalogue in the database (synced from `src/data/catalog.ts` and CMS revisions; `export-catalog` builds the readiness validator), articles and guides in the CMS (`sync-articles-to-db.js`, `sync-guides-to-db.js`), prepared facts as private JSON proposals in `src/data/prepared-*.json` loaded through CMS panels — never straight into code. Migrations `apps/unnatividya/migrations/0001`–`0013` (0008 marketing consent/newsletter, 0009 articles, 0010 scheduled publishing, 0011 guides, 0012 one-person CMS, 0013 CRM auto-push + `site.currentSession`).
- **One-person CMS** (since Wave 2, 1 Dec): only Administrator accounts (Editor/Viewer disabled by 0012); Save draft / Preview (Draft Mode) / Publish / Discard / Unpublish; one draft per record; articles can be scheduled (cron every 5 minutes); course/university tabs Overview, Fees, Eligibility, Curriculum, FAQs, Sources, History; facts show **Verified**, **Needs check** (never verified, changed, or verified > 90 days ago) or **Changed at source**; Check source now; bulk Publish / Mark verified / Check sources / Unpublish / Discard; Fees & eligibility CSV export/import to drafts; Needs attention home; global search; grouped 9-link sidebar. Old admin addresses redirect.
- **Learner tools:** Find my course (Groq recommender, 5 hard-filter questions, AI ordering up to 3 courses with approved reason keys, scoped follow-up chat, deterministic fallback; answers in the URL), total cost planner (applicant categories, original currencies, semester schedules), EMI calculator (INR only, `?course=` prefill), eligibility checker (deterministic, structured CMS rules, applicant categories; "Needs university confirmation" for unreviewed courses), recognition check (published UGC-DEB status), document checklist, exam/device check (camera/mic only on `/tools/exam-check`, nothing recorded), mode helper, study planner, specialization finder; header Tools menu with labelled groups; interactive compare (OTP-gated; Share link, Print/PDF), shortlist ("Saved courses"), fees shown by visitor time zone with a "Showing fees for" switch (NRI first outside India; SAARC INR row for Nepal, Bhutan, Bangladesh, Sri Lanka when entered).
- **Enquiries:** contact-first Apply now form (Name, Email, Phone, course, optional university), email OTP verification, one unticked consent (v2) and no marketing box on Apply; newsletter + WhatsApp updates via one optional box elsewhere; leads saved locally and pushed to the CRM per the CMS setting "Send leads to the CRM" (Off / when saved / after email verified — default), queued and retried by `unnatividya-crm-worker`.
- **Content and SEO:** 101 specialization pages, 68 programme guides (fees, eligibility, careers, approvals) and hubs (`/online-degree-guides/fees`, `/admissions`, clusters), 26 blog articles, editorial comparisons, `/how-we-verify`, sitemaps index + sub-sitemaps, IndexNow, GA4 only (GTM removed), structured data (ratings markup removed, stars kept), Search Console verification variable.
- **Registers and evidence:** a **claims register** (owner-stated business claims, deferred ratings/outcome figures, removed claims and when they may return), dated fee/eligibility/recognition evidence files, weekly official-source checks (`scripts/weekly-source-check.js` → private CMS evidence items; MUJ/SMU only — Amity blocks the VPS, so Amity sources show as weekly "Failed" reminders for manual checks).
- **Design:** the Claude Design handoff look (primary `#5B4CF0`, navy surfaces, Plus Jakarta Sans self-hosted), shared system in `src/styles/ui/*.css`, design tokens in `globals.css`; earlier owner decisions win any conflict with the design.

## Owner decisions

**Fixed rules (master plan §14, Oct 2026):** "Apply now" CTA; contact-first lead form; only the interactive compare is OTP-gated; byline "Content Team, Unnati Vidya"; **three universities only** (MUJ, SMU, Amity Online); **English only**; existing ratings/testimonials kept visible but verification deferred; **never invent claims**; admin-reviewed publishing (now one-person admin CMS); Groq recommender; **lead capture only, no appointment booking**; international/NRI fee coverage per §14.8.

**Next-phase plan §11 (5 Oct 2026):** 1 deploy the current code on Next.js 16.3.8 (wave 0); 2 remove WhatsApp; 3 remove/reword unsupported homepage claims; 4 remove rating structured data, keep the stars; 5 per-programme values only (no template values on course pages); 6 keep all 101 specialization pages indexable and enrich them; 7 keep all 26 articles and differentiate them; 8 drafts go into the CMS; 9 marketing channels YouTube, LinkedIn + Instagram, WhatsApp Channel + newsletter; 10 wave order approved; 11 reword the homepage approvals line; 12 About page shows Unnati Vidya, A-116, URBTECH Trade Centre, Noida, Uttar Pradesh 201304, admin@unnatividya.com; 13 "Support till enrolment" stays (all three services exist); 14 no "how we're funded" section; 15 the five Amity programmes listed only under Amity University Uttar Pradesh are awarded by Amity UP (owner statement); 16 remove the 1800-120-4050 number; 17 GA4 tag only; 18 one optional consent box for newsletter + WhatsApp.

**Wave 4 (12–13 Oct 2026) W1–W10:** scope tools A1–A5, hubs C1/C2/C3/C5, enriched MBA/BCA/MCA comparisons; recognition tool shows only published CMS status; SMU/Amity document lists from official sites only ("Confirm with the university" otherwise); hub content in review batches of 3–4 as unpublished CMS drafts; C5 rewrites `/blog/online-mba-guide`; C5 quotes new-batch fees with the 12 Oct check date, published after the fee corrections; C2 and C3 hubs are catalogue pages (not CMS articles); no intake calendar (official deadlines are rolling promotions); eligibility guides show published CMS eligibility.

**Wave 5 (14–24 Oct 2026) V1–V16:** build Wave 5 before releasing 74–95; scope tools + clusters + platform (trust pages out); five tools (exam/device check, mode helper, study planner, EMI v2, specialization finder); clusters like Wave 4; **Node 24 LTS for CRM and website**; guides editable in the CMS, previews, scheduled publishing; scheduled revisions via VPS cron every 5 minutes; Amity NRI/foreign fees from official pages only; grouped Tools menu (10 tools); camera/mic only on `/tools/exam-check`; fees by visitor time zone with a remembered switch; applies to course pages, guides, hubs, listings, comparisons, cost planner (EMI stays INR); NRI fee first outside India; D4 revise only the WES post; D2/D3 revise four posts; D1 revise "studying while working".

**UI redesign (10–12 Oct 2026) Q1–Q29** (highlights): Q1 adopt the design identity fully; Q2 earlier decisions win all 16 conflicts; Q3 flat nav with two dropdowns; Q4 current names + bookmark icon; Q5 cards show View details + Compare (no Apply now on cards); Q6 compare toggle/tray (max 3, `uv_compare`); Q8 perks grid uses confirmed points only; Q9 tools keep behaviour with the design's look; Q10 subtle CSS-only entrance motion; Q11 two hubs; Q12 regulator logos with "How we verify"; Q13 status labels "Confirm with the university" / "Source verified" / "Being re-checked"; Q14 compare Share link and Print, no email report; Q15 hero search card + text field; Q16 sticky mobile bars on Course and Home only; Q17–Q29 copy and layout details (About H1 keeps "unbiased"; remove learner counts; university full-width panels; error tint token; answers-in-URL; EMI prefill; inline form errors; CSS pruning). Additions: pages missing from the designs and the admin panel also get the new format.

**Facts, CMS and tools plan (30 Nov – 1 Dec 2026) Q1–Q12:** Q1 also add SAARC fees (check Indian, NRI, foreign fees and eligibility for all 30 programmes); Q2 Verify = check the source, then Mark verified (Amity by hand); Q3 facts first; Q4 the admin enters the SAARC INR fee, no confirm note; Q5 Save draft → Publish, no review queue; Q6 admin only (Editor/Viewer removed); Q7 recheck after 90 days; Q8 CSV export/import to drafts; Q9 advanced settings folded into tabs, JSON read-only; Q10 grouped 9-link sidebar, Needs attention home, global search; Q11 CMS setting "Send leads to the CRM" (default after email verified); Q12 one "Current admission session" setting (2026-27). The owner commits only after all waves (done 1–2 Dec). The old category-fee batch and 13 old review-flow tests were deleted with the owner's OK.

**Operations (26 Oct 2026):** keep Amity sources as weekly "Failed" reminders for manual checks (Amity returns 404 to the VPS); don't start `unnatividya-crm-worker` until CRM sync is enabled.

## Done

| Item | Status | Release |
|---|---|---|
| **Limits on what a visitor can send (WEB-01, WEB-02; the owner allowed exactly these two findings of the January 2027 audit):** public routes and the admin sign-in take at most 16 KB (`src/lib/read-at-most.ts`); Caddy allows 64 KB for the site and 5 MB for the signed-in CMS (the fees sheet is its largest request). Admin sign-in: 20 tries per 15 minutes from one address, whatever the email; passwords at most 200 characters, also in `scripts/create-admin.js`. The in-memory limiter holds at most 50,000 counters. `scripts/request-limits-smoke.mts` | locally tested, 1 Jan 2027 | not released |
| Website launch, design refresh, platform enhancements (conversion tracking, shortlist, catalog/DB sync, FAQs), GA4 fixes | deployed | Aug 2026 |
| Increments 1–72 (master plan), wave 0 / increment 73 | deployed | by 5 Oct 2026 |
| Waves 1–3 (74–76: trust fixes, claims register, UGC-DEB check, category fees, intakes, publishing checklist, GA4 only, SEO metadata, last-good snapshot, consent/newsletter, CMS article editor, website CI), increments 77–87 (Groq recommender, cost planner, fee review batch, eligibility checker, weekly source checks, Apply form v2, NIRF), UI redesign (88), Wave 4 (89–95), Wave 5 (96–101), 102–104 (layout fixes, admin Save and publish, social links YouTube/Instagram/Facebook) | deployed | 26 Oct 2026 |
| Facts plan Wave 1 (30-programme recheck, SAARC fee group, prepared updates batch), Wave 2 (one-person CMS, 0012), Wave 3 (CRM auto-push + session setting 0013, tool fixes, all 11 tools browser-tested, CI runs `.mts/.ts` suites), Next.js 16.4.6, dependency advisories cleared | deployed | 2 Dec 2026 |
| unnatividya.com as the CRM's first client email domain (DKIM, MAIL FROM `bounce.unnatividya.com`, DMARC `p=none`) | production accepted | 15–16 Dec 2026 |

## Pending

**Owner actions after the 2 Dec deploy**
- Publish the facts in the CMS: Fees & eligibility → Load 30 updates into drafts → Courses "Has a draft" → Publish; then Check sources and Mark verified. **Six fee corrections still need to go live (owner, 26 Dec 2026: later):** checked on the live site 26 Dec, all six old fees are too low: MUJ BBA and BCA ₹1,39,500 (should be ₹1,44,000), MCA ₹1,58,000 (₹1,64,000), B.Com ₹99,000 (₹1,05,000), MSc Maths ₹80,000 (₹84,000), Amity MA JMC ₹1,30,000 (₹1,90,000). The right fees are from 30 Nov: open the official pages again before publishing. Amity publishes no international fees; the 8 Amity courses with held fee tables need tables entered by hand if wanted (memory; CMS_PUBLISHING_DEPLOYMENT).
- Live tool check with real ZeptoMail, Groq (production `GROQ_API_KEY`/`GROQ_MODEL` in `deploy/vps/.env`) and the CRM, one step at a time with the owner's own test details (facts plan Wave 3 item 5).
- Start the `unnatividya-crm-worker` profile once "Send leads to the CRM" is set (today it restart-loops because `UNNATIVIDYA_CRM_SYNC_WORKER_ENABLED` isn't true) (P1 ledger 15 Dec; memory).
- Review weekly source-check evidence items in the CMS; Amity facts are checked by hand.
- Change the admission session setting only after fees and UGC-DEB status are rechecked for 2027-28.
- Verify Search Console and Bing properties, submit the sitemap index, inspect representative URLs, check GA4 events and actual indexing (current status plan; master plan §14.4).
- External CRM create/update delivery and real email delivery checks with dedicated test recipients (master plan remaining work).
- Marketing channels (YouTube, LinkedIn, Instagram, WhatsApp Channel, newsletter) — owner's team (decision 9).

**Facts and trust**
- Amity awarding-entity question for the five programmes listed under Amity UP: owner says UP awards them; the research status stays "unclear" until independent evidence is recorded; three UP entries noted (current status plan).
- January 2027 period question (current status plan) — unresolved.
- Deferred claims (claims register): university/course ratings and review counts, learner counts, placement rates/packages/hiring partners, salary bands, homepage testimonials — verification deferred (decision 4); don't use them to rank courses or ground the recommender. Owner-stated claims ("10k+ learners guided", "No hidden charges", "₹0 extra lowest-fee guarantee", "no-cost EMI on every listed program", "Support till enrolment", "unbiased marketplace") are owner statements, not independent substantiation.
- Removed claims return only with evidence: the two named course reviews, "Full payment (2% off)", credit counts, "Online proctored" exams, Amity ₹500 application fee, "UGC-entitled" wording (until the 2026-27 check is published per programme), the toll-free number (owner gives a number) (claims register).
- Full field-level verification across all three universities incl. international/NRI fees and regulator evidence (master plan remaining work).

**Product and platform (from the Oct plans; status after Waves 4–5 partly unverified)**
- Persistent last-good snapshot across restarts, cross-request caching, shared rate limits, smaller image/runtime (current status plan; increment 76 notes).
- Content and UI expansion plan page by page (MBA pages first, university profiles) and publishing reviewed eligibility rules for all courses (current status plan; CONTENT_AND_UI_EXPANSION_PLAN).
- Aug 2026 content/SEO master plan items not clearly superseded: new Amity programme rows (B.A. JMC with a distinct id, B.Com Honours) after fact verification; per-course real eligibility, admission dates and sources instead of generic text; career-outcome narratives and sourced/labelled salaries; per-university approval evidence; `/compare/[course]/[uni-a]-vs-[uni-b]` slug routes, `ItemList`/`AggregateOffer` markup, cross-links between guides and comparisons; monthly Search Console query review (20_UNNATIVIDYA_CONTENT_SEO_MASTER_PLAN, 39 open boxes; many later built in Waves 4–5 — verify before building).
- Older implementation plan open boxes: guarded hard-delete flow if needed; image optimisation after production assets; Lighthouse checks; browser mobile screenshot checks (12_UNNATIVIDYA plan).
- Website security patch from the Sep audit (F26/F27) was implemented; keep the admin OTP (ZeptoMail) path working.

## Weekly checks

- Monday 04:00 UTC: `deploy/vps/scripts/weekly-unnatividya-source-check.sh` (cron, with `flock`) captures changed official pages as private CMS evidence; review them in the CMS.
- Every 5 minutes: `publish-scheduled-articles.sh` publishes scheduled revisions.
- Needs attention home: facts changed at source or older than 90 days, unpublished drafts, leads not reaching the CRM.

## Deploy

Owner, one command at a time, from `/opt/unnatify-crm`; stop when one fails. Never in the 02:30–04:00 IST window.

```bash
DC="docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env"
git rev-parse --short HEAD                               # write it down: the way back
sudo deploy/vps/scripts/backup-postgres.sh               # CRM and website databases; only when there is a website migration
git fetch origin && git reset --hard origin/main         # never with sudo
sudo $DC build unnatividya-web                           # also exports the catalogue
sudo $DC run --rm --no-deps unnatividya-web node scripts/db-migrate-local.js      # prints Skipped or Applied for each
sudo $DC run --rm --no-deps unnatividya-web node scripts/check-catalog-ready.js   # must say ready: true
sudo $DC up -d --no-deps unnatividya-web
sudo $DC logs --tail=80 unnatividya-web
```

- New articles or guides that live in the code: before the last two lines, run `scripts/sync-articles-to-db.js` or `scripts/sync-guides-to-db.js` the same way. They add what is missing and never overwrite what the CMS holds.
- Don't start `unnatividya-crm-worker`: without the CRM link switched on it restarts for ever.
- *Check:* the home page, a course, an article, an enquiry (it must appear under Leads in the website's admin; it reaches the CRM only once the CRM link and its worker are switched on), the sitemap, the admin sign-in.
- *Way back:* put the checkout on the commit written down above and build again; website migrations stay.
- The website's own image is built while the CRM runs: look at `free -h` first. Caddy is shared with the CRM: after a Caddyfile change recreate Caddy. First admin: the set-up page `/admin/setup`. `scripts/create-admin.js` takes the password on the command line, where the shell keeps it: only on an empty server, and change the password afterwards (email OTP on by default). Required `.env` keys for the website live in `deploy/vps/.env` (`UNNATIVIDYA_*`, `GROQ_API_KEY`, `GROQ_MODEL`, ZeptoMail, Search Console verification).

## Known issues / risks

- Amity blocks the VPS (404 to datacenter IPs): automated checks can't verify Amity.
- The CI smoke `prepared-updates-batch-smoke.mts` reads `apps/unnatividya/docs/FACTS_RECHECK_2026-11-30.json`: that file stays in place (not archived).
- Test gotchas: old website servers may run on 3100/3001 sharing `.next`; `apps/unnatividya/node_modules` has a partial `next` (run the standalone build from a scratch copy linked to `crm/node_modules`); reduced-motion rules must use `transition: none`; suites under load can race cleanup (check both DBs for `cms-smoke-%` / `@example.invalid` fixtures).
- `apps/unnatividya` has its own lint errors (201 in Oct 2026; CI lints `src` only).

## Where the code is

`apps/unnatividya/src/app/` (public pages, `admin/`, `api/`, `tools/`, `online-degree-guides/`, `specializations/`, `compare/`, `how-we-verify/`), `src/lib/` (CMS, facts, fee groups, recommender, eligibility rules, social links), `src/data/` (catalog, prepared JSON), `src/styles/ui/*.css`, `scripts/` (sync, export, smokes, `weekly-source-check.js`), `migrations/`, `apps/unnatividya/Dockerfile`, `apps/unnatividya/design_handoff_unnati_vidya/` (design asset package, kept), deploy scripts in `deploy/vps/scripts/` (`setup-unnatividya-db.sh`, `publish-scheduled-articles.sh`, `weekly-unnatividya-source-check.sh`). Kept in place: `apps/unnatividya/docs/FACTS_RECHECK_2026-11-30.json` (CI evidence).

## Older sources

All archived under `docs-archive/crm-repo/apps-unnatividya-docs/` (website docs: master plan, next-phase plan, waves 4–5, UI redesign plan + appendices A–E, facts/CMS/tools plan, CMS deployment, current status, implementation progress (104 increments), claims register, design and content standard, content/UI expansion plan, evidence files for fees, eligibility, recognition, curriculum, NIRF, weekly checks, content batches, reviews of 5 Oct, audit of 29 Sep) and `docs-archive/crm-repo/root/` (`12`–`18`, `20`–`24` UNNATIVIDYA plans, SEO runbooks, asset checklists, launch guide), `docs-archive/crm-repo/root/handoff_v2/` (Aug design handoff: README, GAP_ANALYSIS, PAGE_SPECS, PROMPT, google_seo, designs), `docs-archive/outer-workspace/UNNATIVIDYA_WEBSITE_IMPLEMENTATION_PLAN.md` (Aug plan) and `docs-archive/outer-workspace/static_site/README.md` (a plain-HTML prototype of the site in the outer workspace, not live).
