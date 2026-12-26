# Connecting WhatsApp: setup guide

For the person who manages the WhatsApp account and the CRM workspace admin. Meta's page names were checked on 23 Dec 2026; Meta renames screens often. **Sections 1 to 5 were followed on a real Meta account on 25 Dec 2026** (the owner's business account, Meta's test number, the Demo Tenant of the live CRM) and matched: the label is "Messaging account ID", a system-user token can be made with no end date, the webhook verified at the first try, and all three webhook fields are offered. The pilot checks of section 6 were completed by the owner the same day, except 6 (a phone that isn't a lead: needs a second phone) and 8 (an account with a hidden number: none available).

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

The **App ID** is the number at the top of the app's page in Meta for Developers (also under App settings › Basic). It isn't secret. The CRM needs it only to write templates with a picture, video or file on top: Meta takes the sample file for its review under this id. Use the id of the same app the access token was made for.

## 4. In the CRM: connect

1. Settings › Messaging & AI › **WhatsApp** › **Connect an account**. Fill in the Messaging account ID, access token and app secret, and the App ID if you will write templates with a picture, video or file here. The CRM checks the account, token and app secret with Meta straight away; the App ID is first used when such a template is sent for review. For an account that is already connected: its menu › **Edit name or keys** › App ID. (The App ID box comes with the next release.)
2. The CRM shows a **Callback URL** and a **Verify token**. The token is shown once.
3. In Meta, open **Use cases › Customize › Configuration** (in some apps **WhatsApp › Configuration**). Paste both and choose **Verify and save**.
4. Subscribe to the webhook fields `messages`, `message_template_status_update` and `template_category_update`. Replies and the delivered and read marks all come through `messages`.
5. Back in the CRM the account shows **Connected**. If replies don't arrive, check that the Meta app is live: Meta says some webhooks aren't sent in development mode.

## 5. Templates and rules

1. Write templates in Meta's WhatsApp Manager, or in the CRM with **New template** (text, a picture, a video or a file on top; the other types only in Meta), and wait for approval.
2. In the CRM choose **Update from Meta**. Open each template and set what fills each blank, what to send when that field is empty, and whether users may change the value. A template marked "Needs set-up" can't be sent until every blank has a default or may be changed. Templates marked "Old set-up" let users change every value until you save them once.
3. If you have several numbers or teams: under Accounts and numbers, "Teams" limits who starts chats from a number and "Templates" limits what is sent from it.
4. Choose the default number, and what happens when an unknown number writes: keep it in a list (the start setting) or create a lead.

## 6. Pilot checks

Do these on a real Meta account before any customer is messaged:

| # | Check | Expected |
|---|---|---|
| 1 | Send a template from a test lead | Arrives; Sent, then Delivered, then Read. **Passed 25 Dec 2026** (Hello world; it took a few minutes to arrive the first time) |
| 2 | Reply from the phone | Shows in the chat, the owner gets one notification and a number on the chat button. **Reply shown: passed 25 Dec 2026.** The number goes to the lead's owner only, and not while that chat is open (owner's choice, 25 Dec 2026); still to see once as the owner with the chat closed **Seen as the owner with the chat closed: completed by the owner, 25 Dec 2026.** |
| 3 | Free text within 24 hours | Arrives. After 24 hours only templates are offered. **Free text: passed 25 Dec 2026**; the 24-hour end not waited for |
| 4 | Send and receive a photo, a PDF and a voice note | All open or download. **Photo and PDF received from the phone: passed 25 Dec 2026**; sending them from the CRM and a voice note still to try **Owner, 25 Dec 2026 (evening): also sent from the CRM and a voice note both ways, completed.** |
| 5 | Reply STOP, then START | Sending is blocked, then allowed again **Completed by the owner, 25 Dec 2026.** |
| 6 | Write from a phone that isn't a lead | Follows the unknown-number setting |
| 7 | An automation with **Send WhatsApp Template** on a new test lead | One message, marked as sent by an automation **Completed by the owner, 25 Dec 2026.** |
| 8 | Write from an account with a WhatsApp username and hidden number, if one is available | The chat appears without a number and can be linked to a lead |
| 9 | Switch the account off in the CRM, then on | Sending stops, then works again **Completed by the owner, 25 Dec 2026.** |
| 10 | Record a voice message in the chat and send it, from Chrome and from any Safari or iPhone in use | Arrives on the phone as a voice message with a play button (as an audio file from a browser that can't record in WhatsApp's format) **Completed by the owner, 25 Dec 2026 (from the browser they use).** |

## 7. To prove on Meta's test number before customers get it

Built and checked against a stand-in of Meta, never sent on the real Meta (26 Dec 2026). Do each once on the test number after the release. Write the date beside what passes, and note Meta's exact words for what doesn't.

**Sending each template type** (from a test lead's chat, unless said otherwise)

| # | What to send | Expected |
|---|---|---|
| 1 | Picture on top, with a default JPG; then the same template again | Arrives with the picture. The second one goes out without a new upload |
| 2 | Video on top (MP4) | Arrives and plays |
| 3 | File on top (PDF) | Arrives with its file name |
| 4 | Place on top | The pin, the name and the address show |
| 5 | Coupon code | The "Copy offer code" button copies the code |
| 6 | Limited-time offer | The countdown matches the end you chose. Also one offer without an end time, if you use one |
| 7 | A form button, with **each** form you will use | The form opens; when it is completed the chat says "Submitted a form". A form whose first screen expects data may not open: don't use it |
| 8 | Cards to swipe, two or more | Each card has its picture, text and buttons, and the link opens |
| 9 | A login code, from an automation (it is never offered in the chat) | The code shows in the message and "Copy code" copies it. The CRM says only "Login code sent" |
| 10 | A voice-call button | Arrives; the button starts a call |

**Writing a template in the CRM with a sample file** (New template; the App ID must be saved first)

| # | Check | Expected |
|---|---|---|
| 11 | Picture: a JPG sample | Meta accepts it, WhatsApp Manager shows the template with the picture, and once approved it arrives with it |
| 12 | Video: an MP4 of several MB | Accepted; once approved it arrives and plays |
| 13 | File: a PDF | Accepted; once approved it arrives with its name |
| 14 | One try with a wrong App ID | The message is about the App ID, and nothing is saved. Then put the right one back |

**A bulk campaign**

| # | Check | Expected |
|---|---|---|
| 15 | "Send a test to one of my leads" before launch | One message, marked as a test; the campaign's results don't count it |
| 16 | A campaign to a few of your own phones at 1 message a minute. **Pause** after the first message, wait two minutes, then **Resume** | Nothing arrives while it is paused; after Resume the rest arrive, each phone once. Results match the phones |

**For whoever maintains the CRM, while doing the above:** which error Meta gives for an expired or foreign upload id (the CRM uploads again only after Meta's own refusal); that a system user's token may upload under the App ID; that a login-code template read back with a button of type OTP is sent the same way; that button positions sent as numbers (coupon, offer, cards) and as text (links, forms) are both accepted, and a card's quick-reply button without a payload; that the form token "unused" is accepted; which code a number at its sending limit answers with, and whether it comes with the send or in a later status.

## Costs

Meta bills the account holder directly. Since 1 October 2026 the first 1,000 free-text replies per number each month are free and the rest are charged; templates are charged by type and country. Check Meta's current price list before a large send.

## Sources

Meta: [get started](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started), [access tokens](https://developers.facebook.com/documentation/business-messaging/whatsapp/access-tokens), [webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint), [accounts](https://developers.facebook.com/documentation/business-messaging/whatsapp/whatsapp-business-accounts), [about the platform](https://developers.facebook.com/documentation/business-messaging/whatsapp/about-the-platform).
