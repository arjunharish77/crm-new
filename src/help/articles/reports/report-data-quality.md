---
title: Data quality and trend reports
summary: The state of the whole business, unusual days, a look ahead, missing data and how automations run.
for: Managers and admins
order: 110
screens: /dashboard/reports/standard/[key]
keywords: business overview, forecast, unusual, anomaly, missing data, duplicates, data quality, automation report, split test
related: reports/read-report, settings/duplicates, marketing/automation-history, settings/fields
---
These reports are for managers. They tell you when something is odd, and how complete your data is.

## The whole picture

### Business overview

**How is everything going?** One line for each figure, sorted by area such as sales and service. For roles that see all records.

### Unusual days

**Is today different from normal?** **Today so far** stands next to **Usual for a day**, taken from the 14 days before. **Result** says whether it is unusual. Few new leads on a weekday may mean a form is broken.

### Next 7 days

**How many leads can we expect?** It draws a straight line through the last 30 days. **Direction** says whether it goes up or down. It is an estimate: it doesn't know about your next campaign or a holiday.

## Your data

### Data quality

**What is missing or wrong in our records?**

- Leads that share an email or phone number
- Leads without an owner, email or phone, or without a field your admin made required
- Records nobody changed for a long time
- Open tasks past their deadline
- Opportunities past the first stage without a value

Press a number to open those records and repair them.

![Data quality](reports-data-quality)

### Data quality over time

**Is it getting better?** The same checks, saved once a day. For roles that see all records.

## Automations

### Automations

**Do our automations work?** **Runs**, **Completed**, **Failed**, **Waiting**, **Skipped**, **Success rate** and **Average time** for each one. Look at the ones with failures first, then open [their history](marketing/automation-history).

### Automation split tests

**Which version works better?** An automation can send people two ways. **People**, **Share**, **Completed** and **Completed share** compare them.

## Common questions

### How do I repair records that share a phone number?

Join them into one. See [Duplicate leads](sales/duplicate-leads).

### Why does Data quality over time start on a certain day?

It has one row for each day it was saved. Earlier days can't be added.
