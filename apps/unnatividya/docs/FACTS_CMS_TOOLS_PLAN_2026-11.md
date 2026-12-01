# Facts, CMS and tools plan (November 2026)

Status: **draft, waiting for answers and approval.** Nothing is built until it is approved. Questions are asked one at a time and the answers are logged in section 6.

## 1. What was asked (30 November 2026)

1. Check the fees and eligibility of every course on the site, including the international (NRI and foreign-national) fees and eligibility.
2. Make the CMS work for one person:
   - only the admin works in it;
   - there is no separate content team and approval team;
   - direct buttons to verify each fact and push it live, one at a time or in bulk;
   - a clearer interface that is easy to move around in.
3. Make sure every tool on the website works.

The voice bot work in the CRM is on hold meanwhile.

## 2. Where things stand

### 2.1 Course facts

- **Catalog:** 3 universities and 30 degree programs:

  | University | UG | PG | Total |
  |---|---|---|---|
  | MUJ | 3 | 6 | 9 |
  | SMU | 3 | 6 | 9 |
  | Amity Online | 6 | 6 | 12 |

- **Last fee check:** 12 October 2026, for all 30 program pages (`FEE_RECHECK_2026-10-12`). Six MUJ fees had risen:

  | Program | Old | New |
  |---|---|---|
  | MBA | 1.80 lakh | 1.84 lakh |
  | BBA | 1.395 lakh | 1.44 lakh |
  | BCA | 1.395 lakh | 1.44 lakh |
  | MCA | 1.58 lakh | 1.64 lakh |
  | B.Com | 99,000 | 1.05 lakh |
  | MSc Mathematics | 80,000 | 84,000 |

  Amity MA JMC was also wrong (1.30 lakh in the catalog, 1.90 lakh on the official page). The seven corrections are prepared as CMS drafts, but the repo shows no sign they were published.
- **International fees:**
  - Prepared but unpublished for 18 courses:
    - MUJ: Indian, NRI and foreign-national rows, in USD;
    - SMU: Indian and "international applicants" rows.
  - Amity has none. Its USD figures could not be confirmed.
  - On the live site, visitors outside India see "Confirm the fee for international applicants with the university" wherever nothing is published.
- **Eligibility:**
  - The text is published.
  - 28 text corrections (Indian and international) and 7 structured checker rules are prepared but unpublished.
  - Three conflicts are open:
    - Amity BA;
    - SMU BA;
    - MUJ MSc Mathematics, which is marked "verified" even though its sources conflict.
  - The eligibility checker currently answers "Needs university confirmation" for every program.
- **Where the newest values live:** the prepared files in `src/data/prepared-*.json`, which the CMS loads through buttons. The seed in `src/data/catalog.ts` still has the old fees.
- **Not modelled as fields:** work experience, English proficiency and entrance tests exist only as text.
- **Weekly source check:** runs on the server for MUJ and SMU. Amity blocks the server, so its sources are checked by hand.

### 2.2 The CMS today

- **Built for a team:** the roles are ADMIN, EDITOR and VIEWER. The flow is:
  1. an editor saves a draft;
  2. the editor submits it, and it waits for review;
  3. an admin applies or rejects it.

  "Save and publish" exists for admins, but the review step still shapes every screen.
- **Two edit screens per course or university:**
  - the "revisions" editor, which goes through the review flow;
  - an "Advanced record settings" form, which changes the live record directly, including raw JSON and the publish status.
- **Fifteen ungrouped links in the sidebar.**
  - Six of them (Courses, Universities, Catalog preview, Content quality, Catalog revisions and Publishing checklist) list the same 33 records with different filters.
  - Articles and Guides have no search, filter or paging.
- **No way to mark a fact verified.**
  - "Verified" exists only in seed data.
  - The editor can only downgrade a field.
  - Each block's "checked on" date is typed in by hand.
  - The source register in `docs/` is read by no code.
- **Bulk publish is all-or-nothing** over everything waiting. There is no bulk edit, no bulk verify and no catalog export or import.
- **Code deploys for new facts:** prepared facts are JSON files in the repo, so new facts need a code deploy. The category-fee batch is hard-coded to MUJ and SMU.
- **Raw JSON editing** is still needed for FAQs and some other fields.

### 2.3 Tools

Eleven tools are on the site:
- recommender;
- eligibility checker;
- total cost planner;
- EMI calculator;
- compare (unlocked after the email code);
- recognition check;
- document checklist;
- exam and device check;
- mode helper;
- study planner;
- specialization finder.

Also on the site: the Apply form (contact, preferences, email code), newsletter, search and saved courses.

Problems found in the code:
1. **CRM:** new leads are never sent to the CRM automatically. The admin setting for automatic pushing exists, but nothing acts on it; only a manual push from the lead page sends a lead.
2. **Email code:** the code is emailed before it is stored. If storing fails, the learner gets a code that can never work.
3. **Newsletter:** when the confirmation email times out, the visitor gets an unhandled error.
4. **Raw errors:**
   - the Apply form's preferences step can show an internal error message;
   - the recommender's follow-up questions can show a JSON parse error.
5. **Compare:** a database error locks compare with no message.
6. **Sitemap:** it leaves out the eligibility checker and recognition check.
7. **Stale year labels:** "2026-27" is hard-coded in the recognition check, compare and program facts.
8. **Tests:**
   - the eligibility checker has no browser test;
   - CI skips the logic tests for the recommender, total cost and eligibility rules;
   - real email sending and the live Groq recommender are never tested.

## 3. Proposed work (to be confirmed by the answers in section 6)

### A. Re-check every fact

For all 30 programs, against the official pages and prospectuses:
1. **What to check:**
   - the Indian fee;
   - per-semester amounts;
   - NRI and foreign-national (international) fees;
   - application fee;
   - eligibility for Indian and international applicants (marks, reserved-category marks, accepted routes, the AIU rule for education outside India, work experience where required).
2. **Recording each value:**
   - every value gets its source address, the date checked and a one-line note;
   - any conflict is listed for the owner rather than guessed.
3. **Loading the results:** the results go into the new CMS (B), not into code. The admin then reviews and publishes them in bulk.

### B. A one-person CMS

1. **One role (admin) and one flow:**
   - **Save draft** (private);
   - **Preview**;
   - **Publish**.

   No submit-for-review step, and no approve or reject queue. History and **Restore** stay for every content type.
2. **One page per course and per university**, with tabs:
   - Overview, Fees, Eligibility, Curriculum, FAQs, Sources, History;
   - each fact block shows its source, when it was last checked and its status: **Verified**, **Needs check** or **Changed at source**.
3. **Direct buttons on each block:**
   - **Mark verified:** records the date, the admin and the source address;
   - **Check source now:** fetches the official page and highlights what differs;
   - **Publish.**
4. **Bulk actions** from one list, with checkboxes over courses, articles and guides:
   - verify;
   - publish;
   - unpublish;
   - change status;
   - export and import CSV for fees and eligibility.
5. **A "Needs attention" home screen:**
   - stale facts (not checked in N days);
   - unverified facts;
   - sources that changed in the weekly check;
   - drafts not yet published;
   - leads not sent to the CRM.
6. **Grouped sidebar:**
   - Catalog (Courses, Universities);
   - Content (Articles, Guides);
   - Facts and sources;
   - Leads;
   - Site (SEO, redirects, newsletter, CRM sync).

   Search, filters and paging on every list.
7. **Prepared facts come in through an Import screen**, not code files. FAQs and other lists get proper form fields instead of raw JSON.

### C. Every tool working

1. Fix the problems listed in 2.3.
2. Add a browser test for every tool and put the skipped logic tests into CI.
3. Do a live end-to-end pass on the server with the real email, Groq and CRM settings.

## 4. Order (decided in Q3)

1. **Wave 1: facts.**
   - Re-check all 30 programs (A):
     - the Indian fee, per semester;
     - NRI, foreign-national and SAARC fees;
     - application fee;
     - eligibility for Indian and international applicants, plus checker rules.
   - Prepare the corrections as CMS drafts in today's CMS. The admin reviews and publishes them with **Save and publish** and bulk publish.
   - Show SAARC fees to visitors from Nepal, Bhutan, Bangladesh and Sri Lanka. This is a small change to the fee display; until then they see the NRI fee.
2. **Wave 2: the one-person CMS (B).** The remaining CMS questions are asked before it starts.
3. **Wave 3: tool fixes and the full tool test pass (C).**
4. **Each wave:** tested locally, then deployed by the owner one step at a time.

## 5. Not changing

- The owner rules in the master plan:
  - three universities;
  - English only;
  - "Apply now";
  - contact-first form;
  - byline "Content Team, Unnati Vidya";
  - never invent claims;
  - existing ratings and testimonials kept.
- The UI redesign's look, applied to the admin too.

## 6. Questions and answers

| # | Question | Answer |
|---|---|---|
| Q1 | What "international" covers | **Also add SAARC fees.** For the 30 programs at MUJ, SMU and Amity, check the Indian fee, the NRI and foreign-national fees, and eligibility for Indian and international applicants. Also check separate INR prices for applicants from Nepal, Bhutan, Bangladesh and Sri Lanka where the university offers them; today those visitors see the USD NRI fee. No new universities. |
| Q2 | What "Verify" does | **Check the source, then confirm.** The CMS fetches the official page, shows the value it finds next to ours and highlights any difference. The admin then clicks **Mark verified**, which records the date, who and the source link. Amity's pages block the server, so Amity facts are confirmed by hand. |
| Q3 | What goes live first | **Facts first.** Re-check all 30 programs now and publish the corrections with today's CMS; the new CMS and the tool fixes follow. |
| Q4 | What visitors from Nepal, Bhutan, Bangladesh and Sri Lanka see | **The admin enters the SAARC fee in the CMS, and no confirm note is shown.** The CMS gets a SAARC fee row per course: an INR amount, entered by the admin. Visitors from those four countries see that row. Until it is entered, they see the NRI or international fee as today. The "confirm the tuition with the university" note for these countries is removed everywhere. |
| Q5 | How saving works in the new CMS | **Save draft, then Publish.** "Save draft" keeps the change private and it can be previewed on the real page. "Publish" puts it live. "Publish selected" does the same in bulk from the list. There is no submit-for-review step and no approve or reject queue. |
| Q6 | Roles | **Admin only.** The Editor and Viewer roles are removed, and existing Editor or Viewer accounts can no longer sign in. More Admin accounts can still be added, for example a backup person. Screens and steps that existed only for the review team go. |
| Q7 | When a verified fact needs a recheck | **90 days.** A fact verified more than 90 days ago turns to **Needs check** and appears on the "Needs attention" home screen. The weekly source check for MUJ and SMU still flags changes sooner as **Changed at source**. |
| Q8 | Spreadsheet export and import | **Export and import.** One CSV holds every course's fees and eligibility. It is edited in Excel or Google Sheets and uploaded back. The CMS shows every change side by side before saving, and the changes become drafts, which are then published singly or in bulk. |
| Q9 | The "Advanced record settings" screen | **Folded in; the JSON becomes read-only.** Name, slug, level, stream, fee, status and the rest become normal fields on the course or university tabs, saved as drafts like everything else. FAQs and other lists get proper form fields. The raw JSON stays only as a read-only "Technical data" panel for troubleshooting. Nothing changes the live record without going through Publish. |
| Q10 | Sidebar | **Grouped, 9 links.** The six overlapping catalog screens (Courses, Universities, Catalog preview, Content quality, Catalog revisions, Publishing checklist) merge into Courses and Universities, with filters and bulk buttons. **Needs attention** is the home screen. A search box at the top finds any course, university, article, guide or lead. Groups: Catalog (Courses, Universities, Fees and eligibility), Content (Articles, Guides), Leads, Site (SEO pages, Redirects, Newsletter, CRM sync). |
| Q11 | When leads go to the CRM automatically | **A setting in the CMS.** The CRM sync page gets "Send leads to the CRM" with three choices: Off (manual push only), when contact details are saved, or after the email code is verified. It starts on **after the email code is verified**. A change applies to new leads from then on; existing leads can still be pushed by hand. |
| Q12 | The "2026-27" session label | **One CMS setting.** A single "Current admission session" field in the CMS, starting at 2026-27, that every page reads. The admin changes it once, after fees and UGC-DEB status have been rechecked for the new session. |

## 7. Progress

### Wave 1 (facts): built 30 November 2026 (uncommitted)

- **Recheck:** all 30 programs, with the official pages, prospectuses and the live site read the same day. Report: `FACTS_RECHECK_2026-11-30.md`; evidence: `FACTS_RECHECK_2026-11-30.json`.
- **Prepared data (`src/data/`):**
  - fee corrections, refreshed;
  - fee tables for all 30 programs (MUJ: Indian, NRI and foreign; SMU: Indian and international; Amity: Indian with its semester schedule);
  - eligibility text and checker rules for all 30;
  - open eligibility points and admin fee notices, updated;
  - no SAARC "confirm" note anywhere (Q4).
- **SAARC fees:**
  - a fourth fee group, "Nepal, Bhutan, Bangladesh, Sri Lanka", chosen from those countries' time zones;
  - it shows the SAARC row the admin enters, and otherwise the NRI or international fee;
  - the CMS fee editor has an **Add fee for Nepal, Bhutan, Bangladesh, Sri Lanka** button;
  - reloading a prepared fee table keeps that row;
  - a SAARC row must be in INR;
  - the international hub shows a SAARC column once any is entered.
- **Stage prepared updates** (replaces the MUJ/SMU-only fee batch on the Publishing checklist):
  - one private revision per course, with the fee correction, fee table, eligibility text and checker rules;
  - eligibility is marked verified when the admin confirms the sources, except for the three open points;
  - existing fee tables are updated when they differ;
  - fee tables that don't add up are held for individual review.
- **Claims register:** Amity MSc Data Science is offered by Amity University Rajasthan.
- **Tests:**
  - new `scripts/prepared-updates-batch-smoke.mts` (72 checks plus local staging, rolled back);
  - `eligibility-rules-smoke.mts` updated to 30 rules;
  - fee-notice and editor browser tests updated;
  - the fee switch fits 320 px screens.

### Wave 2 (one-person CMS): plan approved 1 December 2026

Built from Q2 and Q5 to Q10.

1. **One role, one flow (Q5, Q6):**
   - only Admin accounts can sign in; the Editor and Viewer roles and the submit, review, apply and reject steps go;
   - every course, university, article and guide has **Save draft**, **Preview** (the real page with the draft) and **Publish**, plus **Discard draft**;
   - anything waiting in today's review queue becomes a draft, so nothing is lost;
   - History and **Restore** stay for every content type.
2. **One page per course and per university (Q9):**
   - tabs: Overview, Fees, Eligibility, Curriculum, FAQs, Sources, History;
   - every field from "Advanced record settings" becomes a normal field saved as a draft;
   - FAQs and other lists get add, edit, reorder and delete controls;
   - the raw JSON is a read-only "Technical data" panel;
   - the old direct-to-live screen is removed.
3. **Facts with status and buttons (Q2, Q7):**
   - each fee and eligibility block shows its source link, when it was last checked, by whom, and **Verified**, **Needs check** (over 90 days, or never verified) or **Changed at source**;
   - **Check source now** (MUJ and SMU) fetches the official page and shows our value next to what it finds, highlighting differences;
   - Amity's pages block the server, so its blocks offer only **Mark verified** after a check by hand;
   - **Mark verified** records the date, the admin and the source link; it does not publish by itself.
4. **Lists with bulk actions (Q5, Q10):**
   - Courses, Universities, Articles and Guides each get search, filters (status, university, level, Needs check, Draft) and paging;
   - checkboxes with **Publish selected**, **Mark selected verified**, **Unpublish selected** and **Discard drafts**;
   - every bulk action shows what it will change and asks once before doing it.
5. **Fees and eligibility CSV (Q8):**
   - **Export** all courses' fees (every applicant group, including SAARC) and eligibility to one CSV;
   - **Import** shows every difference side by side and saves only the changed courses as drafts, which are then published singly or in bulk;
   - wrong currencies, totals that don't add up and unknown courses are rejected row by row with a plain message;
   - this replaces the prepared JSON files as the way new facts come in, so new facts no longer need a code deploy.
6. **Needs attention home screen:** facts needing a check, facts changed at source, unverified facts, unpublished drafts and leads not sent to the CRM, each linking to a filtered list.
7. **Navigation (Q10):** the grouped 9-link sidebar, a search box over everything, and the UI redesign's look.
8. **Tests:** browser tests for each screen and bulk action at desktop and 390 px, the CSV import's checks, and a role test proving that non-admin accounts are refused.

### Wave 2 (one-person CMS): built 1 December 2026 (uncommitted)

- **Migration `0012_one_person_cms.sql`:**
  - disables Editor and Viewer accounts and signs them out;
  - makes drafts one per record (catalog, articles, guides);
  - turns waiting review items into drafts (the newest per record; the rest stay in History as "Moved to draft" or "Discarded draft");
  - adds the `catalog_fact_check` table.

  It deletes no content.
- **Sign-in:** only active administrators (`admin-auth.ts`).
- **Courses and universities:**
  - one tabbed page per record (`cms-record-editor.tsx`, `catalog-content-editor.tsx`);
  - Save draft, Preview, Publish, Discard and Unpublish;
  - History with Restore;
  - every field is a form field, and the JSON is read-only;
  - a draft is shown merged onto the live record, and saving rebases it (`cms-catalog.ts`);
  - a stale tab can't undo newer live changes.
- **Preview:** Next.js Draft Mode, only with a CMS session (`catalog-preview.ts`).
  - It falls back to "live + this record" when another draft is unfinished.
  - It never touches the visitors' last-good catalog.
  - The banner has "Exit preview".
- **Facts (`cms-facts.ts`):**
  - Verified, Needs check (never verified, changed since, or over 90 days) or Changed at source (Check source found a difference, or the weekly check saw the page change);
  - Check source now compares our amounts, minimum marks or subjects with the official page (`source-fetch.ts`: official HTTPS hosts only, 3 MB, no redirects off those hosts);
  - Mark verified stamps the public "checked on" date (in the draft when the draft changed that block).
- **Lists:**
  - Courses, Universities, Articles and Guides have search, filters and paging, kept in the address;
  - bulk Publish, Mark verified, Check sources, Unpublish and Discard drafts (`cms-bulk.ts`);
  - each item is previewed, then run on its own and checked against the whole catalog.
- **Articles and guides:** Save draft, Preview, Publish and Discard; articles also have Publish later and Unschedule.
- **Fees & eligibility page (`/admin/facts`):**
  - CSV export and import, with a side-by-side preview; changes are saved as drafts (`facts-csv.ts`);
  - Check every source now;
  - load the 30 November prepared updates into drafts;
  - weekly check results.
- **Home and navigation:**
  - Needs attention home (catalog problems, changed at source, needs check, drafts, leads not in the CRM);
  - grouped sidebar with "Search everything" (`/admin/search`);
  - old CMS addresses redirect.
- **Fixed on the way:**
  - the Docker image build would have failed since Wave 1 (`export-catalog` didn't compile `fee-group`);
  - the prepared-updates batch compared JSON text, so after a real publish it would keep offering the same updates (Postgres re-orders keys);
  - Discard right after Save draft left the draft on the server.
- **Tests:**
  - new: `cms-core-smoke.mts` (56 checks, rolled back) and `cms-one-person-ui-smoke.cjs` (browser: draft, preview, publish, verify, history, discard, bulk, search, CSV upload, admin-only, 390 px);
  - rewritten: editor, article, guide, schedule, fee-table, fee-notice, home, shell, evidence, prepared-updates and Wave 2 publishing tests;
  - updated to an admin identity: the read-only CRM, leads, SEO and redirect tests;
  - deleted with the owner's approval: 13 tests of the removed review screens.

### Wave 3 (tools): plan approved 1 December 2026; built the same day (uncommitted, see below)

Built from Q11 and Q12 and the problems in section 2.3.

1. **Leads to the CRM (Q11):**
   - a "Send leads to the CRM" setting on the CRM sync page: Off, when contact details are saved, or after the email code is verified (the default);
   - leads are queued and sent automatically at that moment;
   - failures are retried and shown on Needs attention.
2. **Session label (Q12):** a "Current admission session" setting (2026-27) that replaces the 29 typed labels.
3. **Fixes:**
   - **Email code:** stored before it is emailed, so a code that arrives always works;
   - **Newsletter:** a slow or failed confirmation email gives a plain message, not an error page;
   - **Apply form and recommender:** no raw internal or JSON errors are shown; learners get a plain message and their answers are kept;
   - **Compare:** a database error shows a message instead of silently staying locked;
   - **Sitemap:** adds the eligibility checker and the recognition check once they have published results.
4. **Every tool tested:**
   - a browser test for each of the 11 tools (the eligibility checker has none today), at desktop and 390 px;
   - the logic tests for the recommender, total cost, eligibility rules and the CMS run in CI (CI skips `.mts` tests today).
5. **Live check after deploy:** once you've deployed all three waves, a step-by-step check on the server with the real email, Groq and CRM settings, using your own test details. It is done one step at a time with you.

#### Wave 3 progress (1 December 2026)

- **Leads to the CRM (Q11):**
  - migration `0013`;
  - the setting on the CRM sync page;
  - leads are queued once when the contact details are saved or the email code is verified (`queueAutoCrmPush`, which never blocks the learner's form);
  - the worker retries delivery problems with a growing delay and fails at once when sending can never work;
  - fixed on the way: a successful send was counted twice.
- **Session label (Q12):** the `site.currentSession` setting, edited on Fees & eligibility. It is carried on every catalog snapshot and course, so pages, client tools, comparisons and FAQs all read it. The only "2026-27" left in the code are comments and the citation of the dated 2026-27 UGC-DEB PDF.
- **Fixes:**
  - email codes (learner and admin) are stored before sending and removed if sending fails;
  - email timeouts no longer throw, and newsletter failures give a plain message;
  - the Apply form and recommender show only messages written for learners;
  - the compare page says when the access check fails;
  - IndexNow uses the same rule as the sitemaps for the eligibility and recognition tools (the sitemaps already added them once results are published).
- **Tests:**
  - new `eligibility-checker-ui-smoke.cjs` (17 checks), `crm-auto-push-smoke.cjs` (27, against a fake local CRM) and `site-session-smoke.cjs` (12);
  - CI now runs the `.mts`/`.ts` logic suites; the two that needed a local admin create one inside their rolled-back transaction.
- **Not testable locally:** real email delivery (ZeptoMail), the live Groq recommender and the real CRM. These are in the live check after deploy (item 5).
