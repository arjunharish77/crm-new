---
title: Set up opportunity types and stages
summary: Make a pipeline for each kind of sale, with its own stages and fields.
for: Admins
order: 330
screens: /dashboard/settings/data/opportunity-types
keywords: pipeline, stages, deal stage, won, lost, probability, forecast, kanban, board, programme, required fields, lost reasons, days in stage, stage rules
related: sales/opportunities, settings/lead-statuses, settings/catalog, settings/fields
---
An opportunity is one possible sale, such as an MBA admission. A type is a kind of opportunity. Each type has its own stages, because an MBA admission and a short course don't go through the same steps.

![The list of opportunity types](settings-opportunity-types)

## Add a type

1. Open **Settings**, then **Data model**, then **Opportunity types & stages**. Press **Add type**.
2. Type the **Name**.
3. If you use the [product catalog](settings/catalog), choose the **Program**.
4. Save it.

## Set up its stages

1. Press **Stages** in the row of the type.
2. Press **Add stage** and type the **Name**.
3. Choose the **Kind**: **Open**, **Won** or **Lost**.
4. Type the **Likelihood to win (%)**. Forecasts use it.
5. Drag the stages into the right order.
   ![The stages of one type](settings-stages)

Every type needs at least one open, one Won and one Lost stage.

## Decide what a stage asks for

Press the pencil next to a stage. All of these can stay empty.

- **Fields to fill in first.** An opportunity can't be moved here until these are filled in. For example, the amount before **Offer issued**.
- **Should move on within (days).** Opportunities that stay longer are marked in red, and you can filter for them. Only for open stages.
- **Reasons to choose from.** Only for Won and Lost stages, one on each line. People then choose from your list, and the report [Why opportunities are won or lost](reports/report-sales) counts them.

![What one stage asks for](settings-stage-rules)

These count when a person moves an opportunity, also many at once, and when an AI app does it. They don't stop automations, call outcomes, imports or new opportunities. Somebody who can't change a field isn't asked for it.

## Remove a stage

Press the bin. If opportunities are in this stage, the CRM asks where to move them. No automation runs for these moves. A Won or Lost stage that has opportunities can't be removed.

## Common questions

### Can I delete a type?

Only if no opportunity uses it. Its stages and its own fields go too, and you can't undo it. If it is in use, choose **Deactivate**. The old opportunities stay, and nobody can choose the type for new ones.

### Why can't I change the kind of a stage?

There are opportunities in it. Move them first. Otherwise your won and lost figures would change without anybody noticing.

### How do I add a field for one type?

Press **Fields** in the row of the type. Fields for all types are in [Objects & fields](settings/fields).

### How many types do I need?

Only as many as you have different steps. If two courses have the same stages, one type can be enough.
