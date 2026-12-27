---
title: Set up the lead statuses
summary: Decide the steps a lead goes through, and which ones count as open or lost.
for: Admins
order: 320
screens: /dashboard/settings/data/lead-statuses
keywords: status, pipeline, stage, lead stage, new enquiry, converted, lost, rename status, colour
related: settings/report-limits, sales/update-lead, settings/opportunity-types, reports/reports
---
A status tells you how far a lead is, for example "New enquiry" or "Counselling scheduled". Everybody uses the same list, so keep it short and clear.

![The lead statuses](settings-lead-statuses)

## Add a status

1. Open **Settings**, then **Data model**, then **Lead statuses**. Press **Add status**.
2. Type the **Name**, for example "Waiting for marksheet".
3. Choose what it **Counts as**.
4. Choose a **Colour**.
5. Save it, then use the arrows to put it in the right place.

## What "Counts as" does

| Counts as | Use it when | What the CRM does |
|---|---|---|
| **Open** | You are still working on the lead | Shows it in call queues and open leads |
| **Converted** | You reached your goal | Counts it as a success |
| **Lost** | The lead is over | Takes it out of the daily work |

> Important: choose this with care. If "Not interested" counts as **Open**, your counsellors keep getting these people in their call queue.

## Take a status away

A status that leads have can't be deleted. Turn off **Can be chosen**. The old leads keep it, and nobody can choose it any more.

## Common questions

### Can I rename a status?

Yes. Press the pencil. Leads, reports and automations with this status keep working.

### How many statuses are good?

Six to eight is enough for most teams. If two statuses lead to the same next step, you need only one of them.

### Status or stage: what is the difference?

A status belongs to the person. A [stage](settings/opportunity-types) belongs to one opportunity, for example the MBA at one university.

### Where do I say why a lead was lost?

Use [call outcomes](settings/call-outcomes) or your own dropdown [field](settings/fields).
