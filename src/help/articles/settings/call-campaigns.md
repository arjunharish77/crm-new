---
title: Set up a call campaign
summary: Give a team, or a voice bot, a list of people to call one after another.
for: Admins
order: 430
screens: /dashboard/settings/calling/campaigns
keywords: auto dialler, power dialler, preview dialler, pause between calls, calling campaign, outbound, call list, bulk calls, dialler, audience, attempts, retry, activate
related: calls/my-call-campaigns, settings/call-campaign-results, sales/lists, calls/voice-bots
module: Telephony
---
Use a call campaign when many people need a call, for example everyone who filled in a form at a fair. Your team takes one call after another, and nobody is called twice by two people.

## Create it

1. Put the people in a [list](sales/lists), or make a [view](sales/views) that finds them.
2. Open **Settings**, then **Calling**, then **Call campaigns**. Press **Add campaign**.
3. Type a name. In **Audience source**, choose **List** or **Saved view**, then the one you made.
   ![The Add call campaign window](settings-call-campaign-new)
4. In **Dialled by**, choose **People (from the Call center)** or **A voice bot**.
5. In **How calls start**, choose what your team does between two calls. See below.
6. Choose the **Assigned team**. With **Any team**, everyone who can make calls can work on it.
7. Choose a **Call script** if you like. Your team sees it when they call from this campaign.
8. Set **Max attempts** and **Retry delay (minutes)**. A person who got no outcome is offered again after this time.
9. Press **Save**.

## How calls start

| Choice | What your team does |
|---|---|
| **One at a time, with Get next call** | They ask for each person themselves |
| **The next call starts by itself** | They press **Start calling** once. After each outcome and a short pause, the next call starts |
| **The next person opens, the agent presses Call** | The next student's details open, and the agent calls when ready |

You set the pause in seconds. Every agent talks to one person at a time, so no student hears silence. The second choice needs a phone system that starts calls. Without one, the next person's details open instead.

## Start it

1. Press **Add audience**. The CRM puts the people from the list in the campaign.
2. Press **Activate**. The campaign now shows in the Call center of the team.

![The list of call campaigns](settings-call-campaigns)

**Pause** stops it for a while. Press the progress, for example "4 of 14 completed", to see the [results](settings/call-campaign-results).

## Common questions

### I added people to the list later. Are they called?

Press **Add audience** again. Only the new people are added.

### Can I choose another list for a campaign that is running?

Yes. Press the pencil, change the **Audience source** or the list, and press **Save**. The people in the campaign change at once:

- People already called stay, with their result.
- People not called yet leave if they aren't in the new audience.
- New people join.

The message after saving says how many joined and left. If the new audience has nobody in it, nothing is changed.

### Why can't I change the module?

The campaign already has people in it. Make a new campaign for the other module.

### Can I change who dials?

Yes, but pause the campaign first.

### Why can't my team see the campaign?

It must be active, dialled by people, and belong to their team or to any team.
