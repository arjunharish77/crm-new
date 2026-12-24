# WhatsApp in Communications: design for the first release

Status: **approved by the owner 22 Dec 2026** (including running in the CRM app and worker, and migration 0209). Steps 1–5 and the setup guide are implemented locally and locally tested (23 Dec 2026); see [modules/whatsapp.md](modules/whatsapp.md). Spec: P4/P5, D16–D22, sections 12–14 of the archived Communications specification. Provider facts below were read from Meta's and Engati's own documentation on 22 Dec 2026 and must be rechecked at release.

## Owner decisions (22 Dec 2026)

| # | Decision |
|---|---|
| W1 | Providers first: Meta Cloud API directly **and** Engati |
| W2 | Templates + two-way replies on the lead + a chat button at the bottom right of every page: unread count, notifications, templates, free text, number selection, file upload, 24-hour timer. Our own design. Team inbox and bulk campaigns come later |
| W3 | Chat access is the same as the lead's. Only the lead's owner gets the count and notification; workspace admins when the lead has no owner |
| W4 | Unknown numbers: an admin chooses per workspace between a list and creating a lead. Starts on the list |
| W5 | No test accounts yet: build against stand-ins, with a setup guide. Not live until proven on a real account |
| W6 | Templates are written in Meta or Engati. The CRM syncs or registers them, maps blanks to lead fields and previews them. **Changed 23 Dec 2026 ("option for both"):** a Meta template can also be written in the CRM, with a phone preview, and sent to Meta for review from there; templates made in Meta keep syncing in |
| W7 | **Partner logins (24 Dec 2026, "option to turn it off or on"):** each workspace's admin decides, in Settings › WhatsApp › Chat rules. Off by default. When on, a partner login chats only with its own leads, from the workspace's number; it never sees chats from unknown numbers, other leads' chats or the settings |
| W8 | **Unread after a lead is reassigned (24 Dec 2026, "A"):** the read state is handed over. What the old owner had read stays read for the new owner; a message nobody had read stays unread. A database rule on the lead does it, so every way of changing an owner agrees |

## Provider facts that shape the design

- **A customer's phone number can be missing.** People can use a WhatsApp username; Meta then sends only a business-scoped user ID unless there was contact in the last 30 days or they are in the business's contact book. Chats are therefore keyed by our number plus that ID, with the phone number as a second key. A chat with no phone number can't be matched to a lead automatically; the user links it, or asks the customer to share their number.
- **Replies are no longer all free.** Since 1 October 2026 Meta includes 1,000 free-text replies per business number per month and charges for the rest, and it charges for utility templates inside the 24-hour window too. Without a payment method on file, replies stop when the free ones are used. The customer pays Meta directly; the CRM records the `pricing` data Meta returns and shows the month's count.
- **Free text only within 24 hours** of the customer's last message. The server enforces it; the timer is only a display.
- **Engati documents no webhooks** for replies, delivery or read status, and no template list. It documents sending one template, history lookup per user, a broadcast call that can carry text inside the time limit, and starting a flow. So for now Engati is **template sending only**: status stops at "Accepted", never "Delivered" or "Read". Two-way chat on Engati waits until Engati confirms an API for it on a real account.
- Graph API version pinned at v26.0 (29 July 2026).

## What people see

1. **Chat button**, bottom right on every CRM page, for users with WhatsApp access in a workspace where it's on. A bubble shows unread chats. The incoming-call popup uses the same corner, so it opens above the button.
2. **Chat window.** A list (Mine, Unread, Unknown numbers, search), then a conversation: sent, delivered, read and failed marks, files, the time left to reply, the number used (chosen for a new chat, fixed once it starts), a text box, a template picker with preview, and file upload. After 24 hours the text box closes and offers templates.
3. **Lead page.** A WhatsApp button opens the same window on that lead. Messages show on the timeline, one entry per conversation per day so a long chat doesn't bury other activity.
4. **Settings › Messaging & AI › WhatsApp** (admins): connections, numbers and which is the default, templates and field matching, unknown-number rule, connection health.
5. **Automations:** a "Send WhatsApp template" step on the new connections. Today's generic WhatsApp connector keeps working unchanged.

## How it works

- **Where it runs: the CRM app and worker, not the separate email service.** That service holds only Amazon keys by design and never sees workspace credentials; WhatsApp needs each workspace's own token. The app receives webhooks, the worker sends and processes. No new container. This differs from spec D01; approved 22 Dec 2026.
- **Receiving:** `/api/communications/webhooks/whatsapp/<connection id>`. The raw body's signature is checked with the app secret before parsing, the event is stored, then answered at once; the worker processes it. Repeats are ignored by Meta's message ID. Numbers that don't belong to the connection are refused.
- **Sending:** the message is stored first and shown as sending. The worker checks Do not WhatsApp, a STOP from the customer, the 24-hour window, template status and whether the connection is active again, then sends once (the sender's access was checked when the message was stored; there is no separate consent rule for marketing templates). If the answer is lost, it is marked "not confirmed" and never re-sent automatically.
- **Live updates** use the existing notification stream.
- **Files:** images, PDF, Office documents, audio and video within WhatsApp's limits, in private storage behind the lead's permissions. The CRM has no malware scanner, so received files are checked by content type, shown in the page only when they really are a photo, audio or video, and otherwise downloaded as attachments.
- **Privacy:** tokens and app secrets sealed with the existing keyring; message text never in logs or notifications ("New WhatsApp message from <lead name>"). Masked phone numbers stay masked in the chat. Export, erasure and merge include chats.

## Data (migration 0209, approved)

`WhatsAppSettings`, `WhatsAppConnection`, `WhatsAppNumber`, `WhatsAppTemplate`, `WhatsAppConversation`, `WhatsAppMessage`, `WhatsAppConversationRead` (unread per user), `WhatsAppWebhookEvent`. All per workspace, with the usual row security and foreign keys. Existing tables aren't changed, so a rollback leaves them unused. New module key `COMMUNICATIONS_WHATSAPP`, off by default and switched on per workspace by the Super Admin.

## Build order

1. Data, permissions, Meta connection, webhooks and template sync, against a stand-in of Meta's API.
2. Sending and receiving, the 24-hour rule, unknown numbers, lead timeline.
3. Chat button and window, notifications, lead page.
4. Files. 5. Automation step. 6. Engati template sending. 7. Setup guide and a pilot on Meta's free test number, then a real one.

One release after step 5; Engati follows when an account exists. Each step has unit tests, real-database checks in both security modes, and browser checks. Must be proven on a real Meta account before go-live: signature, delivery and read status, window edge, files, a customer without a phone number, token expiry.

## Not in this release

Team inbox with assignment, bulk campaigns, chatbots, Meta's one-click sign-up (needs Meta's approval of Unnatify as a provider), calls over WhatsApp.
