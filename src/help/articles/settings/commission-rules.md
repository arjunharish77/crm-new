---
title: Set up commission rules
summary: Decide how much a partner earns: a percentage or a fixed amount, for all partners or only some.
for: Admins
order: 810
screens: /dashboard/settings/rewards/commission-rules
module: Payouts
keywords: commission rule, percentage, flat amount, priority, partner rate, product rate
related: rewards/commission, settings/payout-rules, settings/partners, marketing/build-automation
---
A commission rule says what a partner earns for a won student. For example: 8% for everyone, and 10% for one partner. Open Settings › Rewards & payouts › **Commission rules**.

![Commission rules](settings-insights-commission)

## Add a rule

1. Press **Add rule**.
   ![The Add commission rule window](settings-insights-commission-new)
2. Type a **Name**.
3. Choose a **Partner** or a **Product**, or leave them on any.
4. Choose the **Type**: **Percentage** or **Flat amount**, and type how much.
5. Type a **Priority**. The rule with the highest number is tried first.
6. Under **Eligibility conditions**, add conditions if the rule is only for some opportunities.
7. Press **Save**.

## Which rule counts

Only one rule counts: the first that fits, from the highest priority down. So give the special rule a higher number than the general one. With "10% for one partner" at 10 and "8% for everyone" at 0, that partner gets 10%.

## Make it run

Rules do nothing on their own. An automation has to call them:

1. Make an automation that starts when an opportunity reaches the stage where commission is earned.
2. Add the step **Calculate partner commission**.
3. Turn the automation on. See [Build an automation](marketing/build-automation).

## Common questions

### Can I stop a rule for a while?

Yes. Edit it and switch off **Active**.

### What happens when I archive a rule?

It isn't used any more. It moves to **Archived rules**, and commission that was already earned stays.
