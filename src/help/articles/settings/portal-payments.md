---
title: Set up payments for portals
summary: Connect your payment gateway, decide who approves refunds, and fill in what stands on receipts and invoices.
for: Admins
order: 657
screens: /dashboard/settings/service/portal-payments
keywords: razorpay, cashfree, payu, stripe, juspay, payment gateway, api key, webhook, refund rule, gstin, tax invoice, receipt number, credit note
related: service/portal-fees, service/portal-payments, service/portal-refunds, service/publish-portal
module: Portals
---
People can pay fees on your [portals](service/portals) through your own account at a payment gateway: Razorpay, Cashfree, PayU, Stripe or Juspay. The money goes straight to you, not through the CRM.

## Connect a gateway

Start with a test account, so that you can try everything without real money.

1. Open **Settings** › **Service desk** › **Portal payments**, and press **Connect a gateway**.
2. Choose the **Gateway**. Under **Account**, choose **Test account**.
3. Fill in the keys. You find them in your account at the gateway.
   ![Connecting a gateway](settings-gateway-connect)
4. Press **Connect**. The CRM checks the keys at once.
5. Open the row's menu and choose **Set up messages**. Copy the address and add it on the gateway's website. Then a payment counts at once.
6. Pay a fee on the test address of a portal, and give it back.
7. When all of it works, connect the **Real account** in the same way. Make one small real payment before you tell people.

The test address of a portal uses the test account. The live address uses the real one.

![Your gateways](settings-portal-payments)

> Important: type the keys only into this window. Never send them by chat or email. The CRM doesn't show them again.

## Who approves refunds

| Choice | What it means |
|---|---|
| **A second person always approves** | Whoever asks can't approve. It starts like this |
| **An admin decides alone** | An admin's own request goes out at once |
| **Up to a limit alone, above it a second person** | You choose the limit in INR |

## Receipts and invoices

Every payment gets a receipt. Fill in your **Legal name**, **Address** and **State**. For GST, add your **GSTIN** too. The state decides whether CGST and SGST or IGST is on the tax invoice.

You can choose the letters in front of each number, for example INV/26-27/00001. The numbers start again on 1 April.

![Refund rule and receipt details](settings-portal-receipts)

## Common questions

### The keys say "Not working"

Check that you copied all of them, and that test keys are not in a real account or the other way round. Then press **Check**.

### No message has arrived yet. Do payments still count?

Yes, a little later. The CRM also asks the gateway by itself.

### Can one portal have its own account?

Yes. Choose it under **Portal** when you connect.

### Who can change this?

Only workspace admins.
