# WhatsApp

Two-way WhatsApp chat with leads through a workspace's own WhatsApp Business account (spec phases P4/P5). Design and owner decisions W1–W6: [../WHATSAPP_DESIGN.md](../WHATSAPP_DESIGN.md). How to connect an account: [../WHATSAPP_SETUP.md](../WHATSAPP_SETUP.md).

**Status (23 Dec 2026): Meta part implemented locally and locally tested, not committed. Only a stand-in of Meta has been used; nothing is proven on a real Meta account yet (W5).** Off in every workspace until a Super Admin switches the module `COMMUNICATIONS_WHATSAPP` on.

## What it does

- **Settings › Messaging & AI › WhatsApp** (workspace admins): connect Meta accounts, choose the default number, read templates from Meta and choose which lead field fills each blank, unknown-number rule, connection health. **New template** (built 23 Dec 2026, not released): write a template in the CRM (name, kind, language, heading, message with blanks, footer, up to three buttons) beside a phone preview, say which lead field fills each blank and give Meta an example for each, then "Send to Meta for review". Meta's refusal is shown in its own words. The template is kept like a synced one and its state follows Meta. A picture, video or file at the top is still made in Meta's WhatsApp Manager. Code: `template-builder-dialog.tsx`, `createTemplate` in `src/lib/server/whatsapp/templates.ts`, `metaCreateTemplate`, `draftProblems` and `metaTemplateRequest` in `src/lib/whatsapp/templates.ts`, `tests/whatsapp-template-draft.test.ts`. No migration.
- **Chat button** at the bottom right of every CRM page, with an unread count, and a **WhatsApp** button on the lead. The chat has templates with a preview, free text within 24 hours, the time left to reply, a choice of number for a new chat, files (picked, pasted or dropped) and sent, delivered, read and failed marks. The button and the chat follow the workspace's colour theme.
- **Chat list**: workspace admins open on **All** (every chat in the workspace) with Unread, Mine and Not leads yet beside it; everyone else opens on **Mine**. Search by lead name or number. With several WhatsApp numbers each row says which one it is on, and chats that share a name also show the customer's number (never a hidden one).
- **Voice messages**: with the message box empty, the microphone records up to 3 minutes; the recording can be listened to, deleted or sent. It goes to Meta as a voice message (Ogg, Opus, one channel). A browser that records another format sends it as an ordinary audio file.
- **Automation step "Send WhatsApp Template"** for leads, opportunities and lead tasks. Sends between 9 am and 9 pm workspace time unless that switch is off; at night the run waits for 9 am.

## Rules

- Chat access is the lead's: `read` to see, `write` to send. Only the lead's owner is notified (workspace admins when there is no owner). Chats without a lead show to admins and users who see all leads.
- A customer is known by Meta's user ID, phone number, or both. A number two leads share is never guessed; the chat stays unlinked.
- STOP adds a suppression (`STOP reply`) and START lifts only that. The lead's Do not WhatsApp flag isn't changed by either.
- The lead's timeline gets one WhatsApp activity per chat per day, without message text. Notifications have no message text either.
- A message is sent once. If Meta's answer is lost it is marked not confirmed and never repeated automatically. A message that waited over 24 hours is closed as too late.
- An automation message that can't be sent (Do not WhatsApp, STOP, no phone, an empty blank) is the step's result, and the run carries on.
- "Unread" counts from when the message reached the CRM, because WhatsApp's own times are whole seconds.
- **Unread follows the lead to its new owner** (owner, 24 Dec 2026: "A"; review r2 F6). When a lead's owner changes, the new owner starts from what the old owner had read, so only messages nobody has dealt with show as unread. For a lead that had no owner, or whose owner was switched off, the newest read mark of anyone counts, because the admins were answering. A newer mark is never moved back. Done by a database rule on the lead (`whatsapp_read_follows_owner` in migration 0209), so single changes, bulk changes, imports and assignment rules all behave the same.
- Received files go to private storage and are shown in the page only when their content matches a known photo, audio or video type. Everything else is a download. Limits: photos 5 MB, audio and video 16 MB, documents 25 MB. There is no malware scan.
- The access token, app secret and verify token are sealed; no screen or API returns them. Webhook payloads are cleared once processed; failed ones are kept 7 days.
- The workspace emergency stop and an inactive workspace pause WhatsApp. Email reputation holds don't.

Added by the release review of 24 Dec 2026 (all with tests; `scripts/whatsapp-smoke.ts` has 205 checks):
- **Partner logins: a switch per workspace, off by default** (owner, 24 Dec 2026: "option to turn it off or on"). Settings › Messaging & AI › WhatsApp › Chat rules › "Let partner logins chat with their own leads". Off: no chats, no sending, no chat button. On: a partner login reads and sends in the chats of its own leads only, from the workspace's number; never the chats from unknown numbers, another person's lead, or the settings (stored as `WhatsAppSettings.partnerAccess`, a column added to the not-yet-released migration 0209; checked in `requireWhatsApp`).
- The WhatsApp switch is read before the emergency stop: a workspace without WhatsApp cannot start connecting during a stop.
- STOP and START also work when the customer taps them as a template button.
- A chat whose lead was deleted counts as "not a lead yet": admins see it again, and the customer's next message links it to the one live lead with that number or, in create-lead mode, makes a lead. Create-lead mode makes no lead when live leads already have the number.
- The lead's WhatsApp button opens the chat for the lead's **current** number.
- Received files: at most 200 files or 300 MB per chat in 24 hours, and never past the workspace's storage limit; a file over either is not downloaded and the chat says why. It is not tried again by itself.
- A person can send at most 120 messages or files a minute.
- Each item of a webhook batch is applied on its own; a failing item is retried alone (8 tries). An event for another connected account of the same workspace is applied to that account; any other is skipped. Failed and skipped events of the last 7 days show on the connection's health line in Settings.
- After Meta refuses the access token, waiting messages fail at once for 10 minutes; they are not each sent to Meta.
- Carousel and limited-time-offer templates are not offered for sending. Where lead names are hidden for a person, names are also removed from message text and previews.
- The chat's daily line on the lead's timeline is no one's activity in the reports (it was credited to the lead's owner).

- Every CRM notification in the corner has an x on its top right, and notifications, the incoming-call card, the chat window and the chat button don't cover each other.

## Pending

- Owner: release, then a pilot on Meta's free test number with the checks in the setup guide.
- **Engati template sending** (build step 6): waits for an Engati account to test against. Engati documents no webhooks, so its status would stop at Accepted.
- Later: team inbox with assignment, bulk campaigns.

## Known risks

- Meta split WhatsApp accounts from Messaging accounts in 2026. The old account ID and its calls stay valid and now mean the Messaging account. If one token reaches **several** Messaging accounts on the same number, Meta wants `messaging_account_id` on each send; the CRM doesn't send it yet. Give the token access to one Messaging account only, and check this in the pilot.
- Meta says some webhooks aren't sent while its app is in development mode.
- When an owner is switched off and their leads are not reassigned, their chats pass to the admins and count as unread for each admin who has not opened them, even ones the old owner had read. Reassigning the leads avoids it (the read marks then follow, see Rules). Open.
- A received file is read into memory whole when someone opens it (up to 100 MB for one file); the shared file storage has no streamed read yet (review r2 F9). Open.
- Received-file downloads run inside the 5-second events job in the realtime queue; several large files at once could delay email jobs (review r6 F8). Moving them needs a separate job. Open.
- Meta's dashboard "Test" button sends a sample event with a sample account id; it shows on the health line for 7 days as an event for an account that isn't connected. Expected.
- **Pilot list** (what cannot be proven without the real Meta, in the order to try): signature on a real event with non-Latin text; `appsecret_proof` with every call type; media download from Meta's link; a voice note as `audio/ogg`; a template written in the CRM (phone button with +, example shapes, re-categorising); status order and the own-id echo; the 24-hour edge after a reaction; error 131030 on the test number; a customer with a username and no number; which webhook fields arrive in development mode; that `v26.0` is accepted; an identical body on Meta's retry. Details in the review notes kept outside the repo (review r2, section 3).
- `next.config.ts` now lets request bodies up to 31 MB through the proxy (Caddy's limit stays 30 MB). It was needed for documents, and it also lifts a hidden limit on large case attachments.

## Where the code is

`src/lib/whatsapp/`, `src/lib/server/whatsapp/`, `src/components/whatsapp/`, `src/app/api/communications/whatsapp/`, `src/app/api/communications/webhooks/whatsapp/[connectionId]/`, `src/app/dashboard/settings/messaging/whatsapp/`, worker jobs in `src/lib/server/job-registry.ts`, step in `src/lib/repositories/automations-postgres.ts`. Migration `0209_whatsapp_foundation.sql` (eight new tables; no existing table changed). Tests: `tests/whatsapp-*.test.ts` and `scripts/whatsapp-smoke.ts` (real database; CI runs it with the other smokes).
