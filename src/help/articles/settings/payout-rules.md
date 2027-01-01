---
title: Set the rules for payouts
summary: How often partners are paid, tax and invoices, approvals, who sees payouts, and your billing details.
for: Admins
order: 800
screens: /dashboard/settings/rewards/payout-cycles
module: Payouts
keywords: payout cycle, monthly, gst, hsn, invoice number, minimum payout, auto approve, billing identity
related: rewards/payouts, settings/commission-rules, settings/partners, rewards/partner-payouts
---
These rules decide how commission becomes a payment. Set them once, before you pay the first partner. Open Settings › Rewards & payouts › **Payout rules**.

![Payout rules](settings-insights-payout-rules)

## The five parts

| Part | What you decide |
|---|---|
| **Cycle rules** | How often a period starts: monthly, every two weeks or your own number of days |
| **Tax and invoices** | The HSN/SAC code, the GST rate and how invoice numbers look |
| **Approvals and finance controls** | Who has to approve, the lowest amount, and whether an invoice is needed |
| **Who sees payouts** | All active partners, or only the ones you choose |
| **Billing identity** | Your company's name, GSTIN, state and address for the invoices |

1. Go through the five parts.
2. Press **Save changes** at the top.

> Important: Fill in **Billing identity** first. A partner can't make an invoice without it.

## Cycles

- A cycle is made of whole days in the time zone of your workspace.
- A monthly cycle starts on the day of the month that you set. In a month that is too short, it starts on the last day.
- Two cycles never share a day.

## Approvals

- **Manual approval** means an admin approves every payout.
- **Auto below threshold** approves payouts up to the amount in **Auto-approve below** by itself, once the cycle has ended.
- **Minimum payout amount** stops payouts that are too small. Their commission moves to the next cycle.
- **Require invoice before payment** means a payout can be marked as paid only when it has an invoice.
- **Allow partner self-invoice** lets partners make the invoice themselves.

You can also write the reasons people choose from when they hold or adjust a payout.

## Common questions

### Why does the invoice show two taxes or one?

It depends on the states. **Company state** and the partner's state decide between CGST + SGST and IGST.

### Do changes affect payouts that are already approved?

No. Approved payouts keep their amount.
