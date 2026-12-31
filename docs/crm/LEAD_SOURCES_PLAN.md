# Lead sources and capture rules: plan and owner decisions

Status: **approved by the owner 31 Dec 2026 ("yes, approved. start building as one release"), locally tested.** One migration, 0230, approved for production by the owner on 31 Dec 2026; the deploy needs its own yes. What was built and every choice made on the way: [LEDGER](../LEDGER.md), entry of 31 Dec 2026. Module docs: [integrations-api](modules/integrations-api.md), [core-records](modules/core-records.md). Covers part of MH-3.

## The owner's answers (31 Dec 2026)

| # | Question | Answer |
|---|---|---|
| 1 | Sources first | Meta and Google ads; agencies and others |
| 2 | How agencies send | Excel or CSV files, and their own system. (Google Sheet was chosen here and taken out in 11) |
| 3 | Connecting Facebook and Instagram | Each workspace's own Meta app and token first; a "Connect with Facebook" button later, once Meta approves the CRM's app |
| 4 | What a capture makes | A lead, or a lead and an opportunity, set per source. For a duplicate, a system activity "Lead capture" with the fields that were passed; the same for opportunities, "Opportunity capture". A setting per field for what happens to existing values: update if empty, overwrite, do not update. It applies wherever a lead or opportunity is pushed, except the add forms inside the CRM |
| 5 | When the activity is made | Every capture, the first one too |
| 6 | Also follows the rules | Student portals; WhatsApp and calls; AI apps and other apps. **Not** file imports by staff |
| 7 | Where the field rules are | One set for the workspace (leads, and each opportunity type); a source may differ for some fields |
| 8 | Same opportunity or a new one | Duplicate rules that can be set for each opportunity type |
| 9 | Connections that exist today | Switch everything at release, with a setting for the answer sent back, such as "lead updated" or "lead already exists" |
| 10 | Agency files | Both: the agency on its own upload page, and staff on the import screen with the agency's columns saved. Both follow the capture rules |
| 11 | Google Sheet | Not wanted, removed |
| 12 | Two agencies send the same person | The first keeps the credit; every later one is kept and shown |
| 13 | What an agency sees | The status of each lead it sent, with a setting for what is shown |
| 14 | Cost per lead and enrolment | Yes, with spend read from Meta and Google |

## How it will work

**One way in.** Every push goes through one capture step: find the person, make or update the lead, make or update the opportunity, add the capture activities, count the source, answer. All in one transaction, so nothing is half saved. The same message sent twice counts once.

It covers the API (leads, opportunities, both together, and apps), the incoming webhook, forms, the website, Meta, Google, agencies, portals, WhatsApp, calls and voice bots, AI apps and marketplace apps. The add windows inside the CRM and ordinary imports by staff stay as they are.

**Capture settings** (new page under Settings)
- *Field rules:* a table with a rule per field, custom fields included: update if empty, overwrite, do not update. One tab for leads and one per opportunity type.
- *Duplicates of leads:* the workspace's duplicate rules; without any, phone or email.
- *Duplicates of opportunities, per type:* fields that must match (such as the course), whether won or lost ones count, how many days back, and what to do on a match: update, update and reopen in a chosen stage, or make a new one.
- *Answer to the sender:* "updated", "already exists" (as success or as an error), set for the workspace and per connection.

**Sources** (new page): name, kind, on or off, lead only or lead and opportunity (which type and stage), column or field matching, own field rules, who gets the lead (the usual assignment rules, a team or a person), last lead received, faults. Each has a test button and a log.
- *Meta:* page, forms and token; matching per form; missed leads are fetched again.
- *Google Ads:* an address and a key for the lead form. Test leads are marked and not counted.
- *Agency system:* own address and key per agency, with field matching.
- *Agency files:* Excel and CSV, matched once.

**Agency page.** Sign-in by an emailed link. It shows only that agency's uploads and leads, and only the fields the admin chose. The page uses none of the CRM's staff access.

**Reports:** per source: received, new, repeated, refused, opportunities, enrolments, spend, cost per lead, per opportunity and per enrolment. The existing "Lead Source ROI" gets real spend.

## Assumptions told to the owner with the plan

- Rules at the start: "update if empty" for every field; owner, status and stage "do not update".
- **A public form can't overwrite a phone number or email of an existing lead, whatever the rule says.** Anyone can fill in a form, and those two are also used to sign in to portals. (Built stricter after the review of 31 Dec 2026: it can't add a missing one either, and the same holds for the forms of Meta and Google. Confirmed by the owner on 31 Dec 2026.)
- A form's own setting for duplicates stays for that form; "always create" keeps making a new lead.
- The lead's owner is told when the person comes in again. When the owner is no longer active, the lead is shared out again.
- "Do not contact" marks and consent are never loosened by a capture.
- The values in a capture activity follow the field permissions: a hidden phone number is hidden there too. They go with a privacy delete.
- When an agency sends a person who was in the CRM already, it sees "already with us", not that person's status.
- Lead and opportunity rows an agency sends wrongly are listed with the reason, never dropped without a word.
- Spend can also be typed in, so reports work before Google and Meta give access, and for agencies with a fixed price per lead.

## Needed from the owner, each when its step comes

- The deploy (migration 0230 was approved for production on 31 Dec 2026).
- A Meta app with a page and lead form of the owner's to test with. Meta's documents tie access to people with a role on the app; that a business's own page needs no review has to be proven there.
- Google: a manager account, and an approved developer token for reading spend. Receiving leads needs neither.
- For each agency system: a sample of what it sends.

## Order of work

1. The capture step, field rules, opportunity duplicate rules, the two activities, answers. Then every existing way in is moved to it, one by one, with its old checks still passing.
2. Sources page, agency systems, Google lead forms.
3. Meta lead forms.
4. Agency files and the agency page.
5. Costs and reports, spend read from Meta and Google. A provider whose access isn't approved yet stays switched off and doesn't hold up the rest.
6. Help pages, screens checked in a browser, independent review, complete run.

## Facts checked (31 Dec 2026, providers' own documents)

- Google Ads posts each lead to an address with a key; no sign-in or API access. The same lead can come twice (`lead_id`); it tries again only after a 5xx answer. Leads can be downloaded from Google for 60 days.
- Meta sends only ids (`leadgen_id`, page, form, ad); the lead is then read with `leads_retrieval`. People without a role on the app need Advanced Access, which needs business verification and may need app review.
- Not confirmed yet: how long Meta keeps leads, how system-user tokens work with lead forms, and whether the app has to be live.
