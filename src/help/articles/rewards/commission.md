---
title: How is commission worked out?
summary: Who earns commission, when it is written down, which rule counts, and why one may be missing.
for: Admins and partners
order: 60
screens: /dashboard/payouts
module: Payouts
keywords: commission, percentage, flat amount, rule, ledger, earned, no commission, partner earnings
related: settings/commission-rules, rewards/payouts, rewards/partner-payouts, marketing/automations
---
Commission is what a partner earns when one of their opportunities reaches a certain point, for example **Fee paid**.

## An example

- The rule says 8%.
- A partner's student joins for ₹12,50,000.
- The partner earns ₹1,00,000.

A rule can also give a fixed amount instead of a percentage.

## What happens, step by step

1. The opportunity belongs to a partner.
2. An automation runs when it reaches the right stage. It has the step **Calculate partner commission**.
3. The CRM looks for the first commission rule that fits, starting with the highest priority.
4. It writes the amount into the partner's **Commission ledger**.
5. At the end of the period, all entries that were not paid yet become one [payout](rewards/payouts).

## Good to know

- A partner earns commission once for an opportunity, even if it reaches the stage twice.
- The amount uses the opportunity's amount at that moment. Fill in the amount first.
- An entry is never changed. A mistake is corrected with an extra entry, through **Adjust** on the payout.

## Common questions

### Why is there no commission for a won student?

Check these:

- Is the owner of the opportunity an active partner?
- Is there an active rule that fits?
- Does an active automation have the step **Calculate partner commission**?
- Did the opportunity have an amount?

### Does a new rule change old commission?

No. It counts from then on.
