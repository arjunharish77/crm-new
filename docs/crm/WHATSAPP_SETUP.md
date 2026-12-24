# Connecting WhatsApp: setup guide

For the person who manages the WhatsApp account and the CRM workspace admin. Meta's page names were checked on 23 Dec 2026; Meta renames screens often. **Not yet tried on a real Meta account** (owner decision W5): correct this guide during the pilot.

Never paste the access token or app secret into chat, email or a document. They go only into the CRM's connect form.

## 1. Switch WhatsApp on (Super Admin)

Platform admin › the workspace › modules: switch on **WhatsApp**. It is off in every workspace until then. Use a test workspace for the pilot.

## 2. In Meta: app, number and account ID

1. Open developers.facebook.com/apps and choose **Create App**. Pick the use case **Connect with customers through WhatsApp**, then your business portfolio.
2. Choose **Start using the API**. This opens **API Setup**.
3. Note the **Messaging account ID**. Older pages call it the WhatsApp Business account ID; the number is the same. It isn't the phone number ID.
4. For the pilot, use the test number Meta creates. It can write only to phones you add under **To**, and each phone confirms with a code. It needs no payment method for templates.
5. For a real number: add it, have its display name approved, and set up a payment method on the Messaging account. Without one, Meta stops paid messages.

A number that is in use in the WhatsApp or WhatsApp Business phone app may have to be moved off it first. Check Meta's current rule before moving a number that customers write to.

## 3. In Meta: a permanent access token

The token on the API Setup page ends within a day, so make one from a system user:

1. Business settings (business.facebook.com/settings) › **System Users** › **Add**.
2. **Assign assets**: the app (Manage app), and the WhatsApp account and Messaging account (full control).
3. **Generate token**: choose the app, the longest expiry offered, and the permissions `whatsapp_business_messaging`, `whatsapp_business_management` and `business_management`.

If Meta gives the token an end date, put a reminder in the calendar. When it ends, sending stops and the CRM shows that the account needs reconnecting.

The **app secret** is in the app under App settings › Basic.

## 4. In the CRM: connect

1. Settings › Messaging & AI › **WhatsApp** › **Connect an account**. Fill in the Messaging account ID, access token and app secret. The CRM checks them with Meta straight away.
2. The CRM shows a **Callback URL** and a **Verify token**. The token is shown once.
3. In Meta, open **Use cases › Customize › Configuration** (in some apps **WhatsApp › Configuration**). Paste both and choose **Verify and save**.
4. Subscribe to the webhook fields `messages`, `message_template_status_update` and `template_category_update`. Replies and the delivered and read marks all come through `messages`.
5. Back in the CRM the account shows **Connected**. If replies don't arrive, check that the Meta app is live: Meta says some webhooks aren't sent in development mode.

## 5. Templates and rules

1. Write templates in Meta's WhatsApp Manager and wait for approval.
2. In the CRM choose **Update from Meta**. Open each template and choose which lead field fills each blank.
3. Choose the default number, and what happens when an unknown number writes: keep it in a list (the start setting) or create a lead.

## 6. Pilot checks

Do these on a real Meta account before any customer is messaged:

| # | Check | Expected |
|---|---|---|
| 1 | Send a template from a test lead | Arrives; Sent, then Delivered, then Read |
| 2 | Reply from the phone | Shows in the chat, the owner gets one notification and a number on the chat button |
| 3 | Free text within 24 hours | Arrives. After 24 hours only templates are offered |
| 4 | Send and receive a photo, a PDF and a voice note | All open or download |
| 5 | Reply STOP, then START | Sending is blocked, then allowed again |
| 6 | Write from a phone that isn't a lead | Follows the unknown-number setting |
| 7 | An automation with **Send WhatsApp Template** on a new test lead | One message, marked as sent by an automation |
| 8 | Write from an account with a WhatsApp username and hidden number, if one is available | The chat appears without a number and can be linked to a lead |
| 9 | Switch the account off in the CRM, then on | Sending stops, then works again |
| 10 | Record a voice message in the chat and send it, from Chrome and from any Safari or iPhone in use | Arrives on the phone as a voice message with a play button (as an audio file from a browser that can't record in WhatsApp's format) |

## Costs

Meta bills the account holder directly. Since 1 October 2026 the first 1,000 free-text replies per number each month are free and the rest are charged; templates are charged by type and country. Check Meta's current price list before a large send.

## Sources

Meta: [get started](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started), [access tokens](https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens), [webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint), [accounts](https://developers.facebook.com/documentation/business-messaging/whatsapp/whatsapp-business-accounts), [about the platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/about-the-platform).
