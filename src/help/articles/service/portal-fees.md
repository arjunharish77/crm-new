---
title: Set up fees and discounts for a portal
summary: Add an application fee or instalments, say when it is due, add GST, and give discounts or vouchers.
for: Admins and portal managers
order: 160
screens: /dashboard/portals/[id]
keywords: application fee, registration fee, token amount, instalments, emi, gst, voucher, coupon, scholarship, discount
related: settings/portal-payments, service/portal-payments, service/portal-refunds, service/portal-form
module: Portals
---
People see their fees on the portal and pay there. To take money online, an admin first connects a gateway: see [Set up payments for portals](settings/portal-payments). You need the level **Manage** for Portals.

![The fees of a portal](portal-fees)

## Add a fee

1. Open the portal, the tab **Payments**, then **Fees**. Press **Add fee**.
2. Type the **Name** and the **Amount**, and choose the **Kind**.
3. If it is only for some programmes, choose them.
4. Choose **When it is due**.
5. Save it.

| When it is due | What it means |
|---|---|
| **Before the form opens** | People choose the programme and pay first. Then the form opens |
| **While they fill in the form, needed to send it in** | They can pay at any time, but not send it in without it |
| **While they fill in the form, not needed** | They can pay, and also send it in without paying |
| **After it is sent in** | It is charged once you have the form |
| **At a stage** | It is charged when the record reaches the stage you choose |

Example: "Application fee", ₹1,000, needed to send it in. "First-year fee", ₹90,000, at the stage "Offer".

## Instalments

Turn on **Pay in instalments** and add 2 to 24 parts, each with a name, an amount and its day. Together they must be the whole amount. If the form opens only after payment, the first part is enough to open it.

![A fee in instalments](portal-fee-new)

## GST

Turn on **GST**, choose the rate and type the SAC. Say whether the amount already includes it. The person then gets a tax invoice as well as a receipt. This works only in INR, and after an admin has filled in your legal name, GSTIN, address and state. Ask your accountant which rate is right for you.

## Discounts and vouchers

Open **Discounts and vouchers**. You choose a percentage or an amount, for which fees, from which day to which day, and how often.

- **Discount** or **Scholarship**: your team gives it, or it is **Given by itself**.
- **Voucher**: the person types a code, such as EARLY10, before paying.

## Common questions

### I changed the amount. Who pays the new one?

Whoever starts after the change. People who already owe the fee keep the old amount.

### Can people send it in without coming back after they pay?

Yes. When only the fee is missing, they press **Send in when paid**. See [Show everything to do on one page](service/portal-journey). A single step can wait for a fee too.

### Can I hold a stage back until a fee is paid?

Yes. Choose the stage under **Needed to reach a stage**. Until it is paid, nobody can move the record there: no person, no change of many records at once and no automation. The CRM names the fee that is missing. You can still undo a move.

### What happens to the fees when I close a submission?

They stop. Nobody can pay them, nobody gets a reminder, and they aren't in the totals of what is still open. Open the submission again and they are back.

### Can I delete a fee?

Only when nobody has owed it yet. Otherwise turn off **In use**. What people owe stays.
