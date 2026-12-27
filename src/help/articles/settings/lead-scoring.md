---
title: Give leads a score
summary: Add points for good signs, so counsellors call the best leads first.
for: Admins
order: 610
screens: /dashboard/settings/automation/lead-scoring
keywords: score, points, hot lead, priority, rank, ranking, scoring model, predictive
related: settings/recommended-actions, sales/find-leads, settings/assignment-rules
---
A score is a number from 0 to 100. It tells your team which lead to call first. You decide what is worth points: for example +20 for a referral, and minus 40 for a lead that is not interested.

![The scoring rules](settings-lead-scoring)

## Add a rule

1. Open **Settings**, then **Sales automation**, then **Lead scoring**. Press **Add rule**.
2. Type a **Rule name**.
3. Under **Condition**, choose the **Field**, the **Operator** and the **Value**. For example: **Lead source**, **Equals**, Referral.
4. In **Score change**, type the points. Use a minus sign to take points away.
5. Press **Add rule**.
   ![The Add scoring rule window](settings-score-rule)
6. Press **Recompute all**, so your old leads get the new score too. This runs in the background.

## How the score is made

Every rule that fits adds its points. A referral (+20) with a phone number (+10) and an email (+5) has 35 points. The score never goes below 0 or above 100.

## The learned score

If you see the tab **Model settings**, the CRM can also learn. It compares a lead with leads that you won or lost before. When it is turned off, or not sure enough, your rules are used. It needs many finished leads, so start with rules.

## Common questions

### How many rules do I need?

Five to eight are enough. Start with the source and the status.

### Does a high score do something by itself?

No, it is only a number. People can sort and filter by it, and you can use it in an [automation](marketing/build-automation).

### I archived a rule. Can I get it back?

Yes, for 30 days, under **Archived rules**.

### Why did the scores of old leads not change?

Press **Recompute all**. With many leads, wait a few minutes.
