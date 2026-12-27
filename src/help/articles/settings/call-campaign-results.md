---
title: See the results of a call campaign
summary: How many people were called, how often, and what they said.
for: Admins
order: 440
screens: /dashboard/settings/calling/campaigns/[id]/analytics
keywords: campaign results, analytics, reached, attempts, progress, outcomes
related: settings/call-campaigns, reports/reports
module: Telephony
---
1. Open **Settings**, then **Calling**, then **Call campaigns**.
2. Press the progress of a campaign, for example "4 of 14 completed".

![The results of a call campaign](settings-call-campaign-results)

## What the numbers mean

- **People in the campaign**: everyone you added.
- **Reached**: how many of them answered a call and talked, in percent. A call nobody answered doesn't count, also when somebody saved an outcome for it.
- **Average attempts**: how often a person was tried.
- **Do not call**: people the CRM didn't offer, because they opted out or are on the do-not-call list.

**By status** shows where each person is now:

| Status | Meaning |
|---|---|
| **Pending** | Not called yet |
| **Queued** | Somebody took this person, or they wait for the next attempt |
| **Completed** | An outcome was saved |
| **Callback scheduled** | The person asked for a call at a certain time |
| **Exhausted** | The most attempts are used |
| **Do not call** | Blocked |

**Outcomes** counts what your team chose for these people since the campaign was made.

## Common questions

### Why is Reached 0% when my team saved outcomes?

Reached looks at the calls in the CRM, not at the outcomes. A call made outside the CRM isn't counted. If you use your own dialler, it must tell the CRM that a call was answered and how long it was. See [Connect your phone system](settings/phone-system).

### Can I take the numbers out?

Yes. Press **Download (CSV)** under a table.
