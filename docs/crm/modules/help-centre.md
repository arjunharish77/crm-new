# Help centre

Public pages that explain every part of the CRM in simple words, with pictures and a search. Address: `/help`. Nobody has to sign in.

Status: **deployed** 28 Dec 2026 (`sha-2a316c8`), including the pages about targets, blocked numbers and the API. See Done and Pending below.

## The rule: a change isn't finished until its help page is

Whenever a screen, a button, a word on the screen or a way of working changes, the same piece of work also:

1. lists the help pages it touches: `npx tsx scripts/help/affected.ts` (compares with the last commit; `--since <commit>` for another start). Since 1 Jan 2027 it also lists pages behind which only server code changed: read those when how something works is different;
2. corrects their text;
3. retakes their pictures (see Pictures);
4. adds a line to [What's new](../../../src/help/articles/start/whats-new.md), under "Latest update", when people using the CRM will notice it (at the next release that heading gets the month, and a new "Latest update" starts);
5. runs `npx vitest run tests/help` (missing pages, broken links, forbidden words).

A new screen needs a page. The test `tests/help-coverage.test.ts` fails when a dashboard page has none, or when a screen outside the dashboard has neither a page nor a reason in its list (since 1 Jan 2027).

## How it works

- **Pages** are files: `src/help/articles/<section>/<slug>.md`. Sections and their order: `src/lib/help/sections.ts`. There is no editing screen; pages are written with the code and go live with a release.
- **Format:** a small, fixed part of Markdown, read by `src/lib/help/parse.ts` while the CRM is built. Anything it doesn't know stops the build. A block of code between two lines of three backticks is for developers' pages only (27 Dec 2026).
- **Speed:** every page is ready-made at build time. Opening one uses no database and no sign-in.
- **Search** runs in the reader's browser (`src/lib/help/search.ts`): titles, headings, keywords and text, other words for the same thing, and one wrong letter.
- **Help button** in the CRM's header opens the help panel (`src/components/help/help-panel.tsx`) beside the screen: the pages about that screen first, the search, and every page in full. A wide window gives the panel a column of its own (1280 px and up); a smaller one lays it on top. Its pages are ready-made too (`/help/panel/<section>/<slug>`). On a phone, Help is in the account menu and opens the help centre.
- **Switch:** Super Admin → Platform settings → "Show the help centre", one for all workspaces, on by default (`PlatformSettings`, migration 0215). Off: no link on the sign-in page, no Help button, no Help in the account menu, and search engines are asked to leave the whole address out. `/help` itself still opens for whoever has the link. When the setting can't be read, help is treated as hidden.
- **How a page looks** (`help-body.tsx`, `src/lib/help/parts.ts`): each `##` part is a card with a mark for what it holds (steps, questions, a table, for admins) and a count. What comes before the first `##` gets a title by itself ("How to do it", "At a glance", "Overview") when it is more than words. Every picture has a frame, a number and its caption. A numbered list straight after a picture with that many red numbers is the key to the picture: it gets the same red numbers and isn't counted as steps. Common questions fold open. "On this page" marks the part being read.
- **Logo:** a workspace's own logo when the reader came from the CRM or from the workspace's own address; otherwise the standard logo.
- **Search engines:** only the version on the main address is listed (canonical address, `/help/sitemap.xml`, `robots.ts`).

## Writing a page

Who reads it: counsellors, managers and workspace admins in India. Many read English as a second language. They want to finish a job, not read about software.

- One page answers one question: "How do I …?" or "What is …?". 150 to 450 words. Longer means two pages.
- Short sentences, everyday words, "you". Say what to press and what happens next.
- Start with one or two sentences that say what the thing is for, with a small example from admissions when it helps.
- Then numbered steps. Each step is one action. Bold the exact words on the screen: **Create lead**. Copy them from the screen, never from memory.
- One or two pictures, placed under the step they belong to. Not one for every step.
- End with `## Common questions` (two to five real questions as `###` headings) when there are any: who can see this, why is a button missing, can I undo it.
- Say who can do it. When a permission or a setting decides, say which one, and link to that page.
- "The CRM", never a product name. No company names, no real names. Names of connected services (WhatsApp, Google, Plivo, Claude) are fine.
- Never write: Unnati, Unnatify, UnnatiVidya, smoke, tenant (say "workspace"), record ids, code names, internal security details, anything about Super Admin screens.
- Example people: Demo Student 1, Demo Counsellor 1. Example numbers: 1234567890, 1234567891. Example emails: `demo.student1@example.com`. Never a key or password, not even a made-up one.
- Say only what the CRM does today. Check every sentence on the screen or in the code. No plans, no "soon".

```
---
title: Add a lead
summary: Put one new person into the CRM.
for: Anyone who can create leads
order: 20
screens: /dashboard/leads
keywords: new lead, enquiry, create lead
related: sales/import-leads, sales/duplicate-leads
module: Applications            (only when a workspace may not have it; the name shown to readers)
---
A lead is one person who asked about your courses.

## Add one lead

1. Open **Leads** in the menu on the left.
2. Press **Create lead**.
   ![The Create lead window](new-lead)
3. Fill in the name and the phone number.

> Tip: a short, useful hint.

## Common questions

### Why can't I see the Create lead button?

Your role decides this. Ask your admin to look at [roles and permissions](settings/roles).
```

`screens` are the CRM addresses the page explains, as in the code: `/dashboard/leads/[id]`. They drive the "help for this screen" list and the coverage test. Links are `section/slug`.

## Pictures

Pictures come from a made-up workspace, "Demo Institute", in the throwaway database `crm_help` on a developer's computer. Nothing in it is real and nothing can be sent from it.

- `npx tsx scripts/help/demo.ts` builds it (`--reset` builds it again). It refuses any other database.
- `npx tsx scripts/help/demo.ts --portals` only adds the portals' examples (`scripts/help/demo-portals-more.ts`: journey, fees, interviews, messages, results) to a workspace that is already there.
- `node scripts/help/shots.cjs [file or picture names]` takes the pictures and writes `public/help/<id>.webp` and `src/help/shots.json`. What each picture shows is written in `scripts/help/shots/<file>.cjs`.
- It refuses a picture in which a real-looking name, a customer's name, a phone number that doesn't start with 123456, or an email outside example.com can be seen, or the product's name typed into a field. The product's own name, logo and web address may be seen where they are part of the CRM.
- Window 1280 × 800, light mode, taken at double size. Show only the part that matters (`clip`), and mark at most three things.
- In a picture's steps, open windows and fill things in, but never save: other pictures use the same workspace.
- The demo workspace's recorded calls are silent files written where `FILE_STORAGE_ROOT` points; start the server with the same value (`addRecordings`, 28 Dec 2026).

## Owner decisions

- 27 Dec 2026: public, without sign-in, for everything except Super Admin screens and internal security details.
- 27 Dec 2026: built before targets. Simple language, English only. Kept up to date with every change to the CRM.
- 27 Dec 2026: no Unnati, Unnatify or UnnatiVidya, and no real names, anywhere in text or pictures; demo names, 1234567890-style numbers, example emails. (Relaxed the same day, next line.)
- 27 Dec 2026, later: "if Unnatify logo is present as part of CRM in logo or url or text or webhooks it's fine. just dont use it for leads or users or any inputs." So pictures may show it where it is part of the CRM. The same day again: logo and branding "ok to show anywhere"; the only rule is that the name isn't used for an opportunity type, a lead or anything typed in. So the header shows the standard logo again when the workspace has none of its own; the text keeps saying "the CRM".
- 27 Dec 2026: pages about modules a workspace doesn't have stay visible, marked "your workspace may not have this".
- 27 Dec 2026, after the first look: a Super Admin switch that hides help "like it never exists", also on the sign-in page and inside the CRM; "public link is fine".
- 27 Dec 2026: Email setup leaves the sidebar, because it is in Settings already.
- 27 Dec 2026: a clearer design, the help panel, links to a step, print or save as PDF, and What's new; everything in one release with the fixes ("do all these in current release, not as two").
- 27 Dec 2026: "need better ui to identify each section or images inside a page. use crm design system but follow proper design principles": the cards, frames and numbers above.
- 27 Dec 2026: released once, after the owner has looked through it on the laptop.

## Done

- 27 Dec 2026, locally tested (results in the [LEDGER](../../LEDGER.md)): the pages, the search, the link on the sign-in page, the demo workspace, the picture tool, the check for affected pages and the tests. Icon and share picture: a neutral "?".
- 27 Dec 2026, second design, locally tested: cards, frames and numbers on every page; "On this page"; links to a step; print or save as PDF; the help panel beside the screen; What's new; the Super Admin switch, tried off and on in a browser (sign-in page, header, account menu, search engines). 159 pages and 209 pictures, all taken again from the final code. The demo workspace no longer has records from later the same day.
- 31 Dec 2026, locally tested: seven pages for lead sources and capture rules (section Connect), nine pictures (`scripts/help/shots/sources.cjs`, made-up sources in `scripts/help/demo-sources.ts`), corrections in ten older pages.
- 31 Dec 2026, locally tested: six pages for first contact (new leads, bookings, my booking page, first calls, booking pages, ad results), pictures in `scripts/help/shots/first-calls.cjs`, made-up data in `scripts/help/demo-first-calls.ts`, additions to ten older pages.
- 1 Jan 2027, deployed the same day (`sha-488722ca`): one new page (held messages and calls), additions to some 20 older pages for release B of the audit, four pictures; made-up data in `scripts/help/demo-held-contact.ts`.
- 1 Jan 2027, locally tested: one new page (sources of leads), additions to some 20 older pages for release C of the audit, two new pictures.

## Pending

- Not seen working, written from the code: API keys, email reports, approval of an app, agent keys. The steps in Claude and ChatGPT are copied from the CRM's own screen; ChatGPT hasn't been tried.
- No picture where the screen shows an example number outside the demo range (+91-9876543210): workspace profile, external push.
- What the writing brought up about the CRM itself: [BACKLOG](../BACKLOG.md).
