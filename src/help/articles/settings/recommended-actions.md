---
title: Suggest the next step to counsellors
summary: Make rules that tell a counsellor what to do next on a lead.
for: Admins
order: 620
screens: /dashboard/settings/automation/recommended-actions
keywords: next best action, suggestion, recommendation, advice, what to do next, priority
related: settings/lead-scoring, my-work/dashboard, marketing/automations, settings/task-playbooks
module: Next-Best Action
---
A recommended action is advice, for example "Call this lead" or "Create a task". The counsellor decides if they do it. You write the rules behind the advice.

## Add a rule

1. Open **Settings**, then **Sales automation**, then **Recommended actions**.
2. Choose **Lead rules** or **Opportunity rules**, and press **Add rule**.
3. Type a **Rule name** and choose the **Action type**.
4. Under **Eligibility conditions**, press **Add condition**. For example: the score is greater than 60.
5. In **Base priority (0-100)**, type how important it is. When more than one rule fits, the more important advice comes first.
6. If a manager must agree first, turn on **Requires manager approval**.
7. Press **Save rule**.
   ![The window for a recommended action](settings-recommended-rule)

For **Add to a list**, choose the **List** by its name. Lists filled by filters aren't offered, because leads can't be added to them by hand.

> Note: a rule for an email, WhatsApp or SMS doesn't send anything. It makes a task that reminds the counsellor to write.

## Don't show too much

On the **Limits** tab you decide how many suggestions a person sees at once, how many they get in a day, and how long the CRM waits before it shows one again. A change here is saved at once.

> Tip: start with three suggestions at once. A long list is ignored.

## Common questions

### Is this the same as an automation?

No. An [automation](marketing/automations) does the work by itself. A recommended action only suggests, and a person decides.

### A counsellor sees no suggestions. Why?

No rule fits their leads, or they have reached the limit of the day. Check the conditions and the **Limits** tab.

### I can't find this page. Why?

Your workspace doesn't have this module. See [your modules](settings/modules).

### Who can change the rules?

Only admins.
