# Support inbox: plan and owner decisions

Status: **planned**. The owner approved this plan on 29 Dec 2026 and said: "I approve this, but wait. dont build now. note down everything". **Nothing is built. Don't start until the owner says so.** Module doc: [service-desk](modules/service-desk.md).

**Later the same day:** [Internal Tickets](INTERNAL_TICKETS_PLAN.md), a separate module for staff, is built first. "Ticket" is then the word for staff, so emails to students say **"case number"**; its look, such as [SUP-1042], stays.

## What the owner asked for (28 Dec 2026)

- A lead writes to, say, support@test.com. An acknowledgement with a ticket number goes back from the same address.
- The sender is matched to a lead. Otherwise the case goes to a queue, which shares it out by availability, in turn or another method, among chosen users, teams or sales groups.
- The person who gets it can assign it to someone else and tag it to a lead.
- Replies go from support@test.com as "Re:" in the same conversation, and every message is available in the CRM.
- The reply window works like a normal email editor: formatting, attached files and so on.

## Owner decisions (28–29 Dec 2026)

| # | Question | Decision |
|---|---|---|
| 0 | Known lead: who gets the case? | A setting per address: the queue or the lead's owner. |
| 0a | Does "lead's owner" always mean the owner? | Yes, for a new case from a known lead, even if the owner is away or someone else helped last. The queue gets it only without a usable owner: unknown sender, a lead with no owner, an owner whose account is off, or several matching leads with different owners. A reply stays with whoever has the open case. |
| 1 | Where are the mailboxes? | One Google, one Microsoft, one Zoho. Unnati Vidya's support mailbox is **Zoho**. |
| 2 | Nobody available | A switch per address, "Assign only to available people". On: the case waits in the queue. Off: the next person gets it. Starts on. It applies to the queue only. |
| 3 | Reply to a closed case | Within 7 days (the number can be changed) the case reopens and goes back to its owner. Later, a new case linked to the old one. |
| 4 | An earlier student asks something new | The person who helped last, if available and still in that team; otherwise shared out as normal. Queue only. |
| 5 | Ticket number | **In the subject.** The acknowledgement shows the student's own email below our text, so they see it even if the mail app starts a second conversation. |
| 6 | Its look | A short code per address, one number series per workspace: [SUP-1042], [FEE-1043]. The code stays when the case moves. |
| 7 | Sender isn't a lead | A setting per address: case only (start) with a "Create lead" button, or also create a lead (source "Support email", normal assignment rules; never for spam, bounces or automatic replies). |
| 8 | Remember an address after tagging a lead | Ask each time (tick box). The lead's own email doesn't change; a remembered address can be removed. |
| 9 | Who can reassign | A "Reassign cases" permission in roles, on at the start for everyone who handles cases; only for cases the person can open. |
| 10 | Name the student sees | A setting per address: person and team ("Priya from Support", the start) or team only. Acknowledgements use the team name. |
| 11 | When deadlines count | A setting per address: working hours only, with holidays (start), or day and night. Cases added by hand follow one workspace setting, day and night until changed. Cases from before the change keep their deadlines. |
| 12 | Email credits | Replies by the team use credits; acknowledgements don't. Receiving uses none. |
| 13 | Sending files | Later, in release 2, once there is a virus scanner. Everything else first. |
| 14 | First workspace after the demo | Unnati Vidya. |

## How it will work

1. The mailbox stays where it is and **auto-forwards** to a private CRM address, one per support address. Amazon SES receives it (Mumbai can receive; up to 40 MB a message).
2. The original is stored first, so nothing is lost if the CRM is down. It is then checked for spam, viruses, bounces and automatic replies.
3. A reply joins its case. Otherwise a new case opens, the sender is matched to a lead, the case is given to someone and that person is notified.
4. The acknowledgement goes out from the support address. It has the hidden thread headers, the ticket number in the subject and the original quoted below.
5. The case page shows the whole conversation, with "Reply" and "Internal note" kept apart. It also shows on the lead, only to people who may see it.

**Settings on each address:** ticket code, acknowledgement text, signature; known leads to the owner or the queue; share among users, teams or sales groups; method (take turns, fewest open cases, bigger share for some, by skill); only available people; unknown sender; name shown; deadlines; days in which a reply reopens a case.

## Order of work

- **Release 1:** receiving, acknowledgement, threading, the settings above, formatted replies with CC and ready-made answers, tagging a lead, the reassign permission, alerts for a new case and a reply, a warning when two people are replying, and the priority numbers fixed.
- **Release 2:** virus scanner, sending files, merging duplicate cases.
- **Later:** signing in with Google or Microsoft, AI-drafted replies.

## Assumptions told to the owner with the plan

- Suspicious mail goes to a "Held" list for admins and queue members, deleted after 30 days.
- Received files over the size limit or of an unsafe type are skipped, with a note on the case.
- The existing approval rules for emails also apply to case replies.
- An unsubscribed student still gets answers to their own questions, but no marketing.
- WhatsApp chats don't become cases for now.

## Safety and problems to solve

- **Matching:** by the hidden message ids first, then ticket number **plus** a sender who is already part of the case. A ticket number alone is never enough, as it can be guessed.
- **Quoting:** when the sender can't be verified (SPF, DKIM, DMARC), the acknowledgement goes without the original text. Otherwise the address could be used to send spam to others. Forwarding can break SPF, so test what each provider passes on.
- **Loops:** never answer automatic replies, bounces or newsletters, and limit acknowledgements per sender.
- **Message ids:** SES replaces our own Message-ID, so the id it gives must be stored for matching. Setting In-Reply-To and References looks allowed; confirm with a test.
- **Forwarding:** Google and Zoho usually ask to confirm the address, so that email must be shown in the setup. Microsoft usually blocks forwarding outside until an admin allows it. Test all three; Zoho first.
- **Content:** clean the HTML, block remote pictures, fold quoted text, and keep the hidden-field rules.
- **Scanner (release 2):** a scanner on our own server needs memory measured first; it may need a bigger server. **Decided by the owner (29 Dec 2026): AWS GuardDuty Malware Protection for S3 instead, built together with the support inbox.**
  - Works alone, without the rest of GuardDuty; scans each new object in the app-files bucket (whole bucket or up to 5 prefixes), inside the same region. Files from before it is switched on need an on-demand scan.
  - Price in Mumbai (AWS price list of 16 Dec 2026): $0.1125 per GB and $0.271 per 1,000 files; the first 1 GB and 1,000 files each month are free. Small extra S3 and EventBridge charges.
  - The result is a tag on the object, `GuardDutyMalwareScanStatus`: NO_THREATS_FOUND, THREATS_FOUND, UNSUPPORTED (for example a password-protected file), ACCESS_DENIED, FAILED. It doesn't delete or quarantine by itself.
  - The scan runs **after** the upload and AWS states no scan time, so the CRM must hold a file as "Checking" and allow opening or sending only after a clean result. `scanFileForThreats` (`src/lib/storage/file-storage.ts`) is a check before storing and can't be used as it is.
  - To build: the status per file, a worker job that reads the result, the "Checking" and "Blocked" states on every screen with files, an alert, and a rule for files that can't be scanned. Needs the owner's approval for the AWS change and the cost. Test with the harmless EICAR test file.

## What the code does today (read 28–29 Dec 2026)

- Inbound email needs a signed JSON call to `/api/integrations/inbound/case-messages/[tenantId]`; the CRM reads no mailbox. A reply is joined by sender + subject (`normalizeThreadKey` in `case-inbound-postgres.ts`), never by case number.
- **Fault:** the acknowledgement, macro emails and automation emails put the case number in the subject, so a reply to them opens a new case.
- **Gap:** no built-in notification for a new case or a requester's reply; only an automation can do it.
- **Gap:** an inbound address's queue, type and acknowledgement macro exist in the database but can't be chosen on screen.
- **Fault:** the priority screen says level 1 is the most urgent, but the defaults are Low = 1 to Urgent = 4 and late cases go to the manager from level 3.
- **Gap:** a case can't be tagged to a lead after it is made.
- "Email this answer" goes from the normal sender, only to the lead's address.
- Sending attachments is switched off until a scanner exists (`ATTACHMENTS_DISABLED`).
- **To reuse:** the sharing methods of `distribution-engine.ts` (users and sales groups; teams are new), `agent-limits.ts`, the Tiptap editor and the reassign step with its history.

## Needed from the owner, each asked for separately

- The word to start building.
- Approval for the migration (next number 0223), the AWS receiving setup and each deploy.
- One DNS record for the forwarding address.
- Forwarding switched on in the mailbox (Zoho first).

This replaces decision D05, "outbound only; no mailbox sync" ([communications-email](modules/communications-email.md)), for support addresses.

## Before going live

Build it switched off. Test on the demo workspace with Gmail, Outlook and Zoho, then one Unnati Vidya address with a few staff for some days, then the rest. Other workspaces stay as they are until it is turned on for them.
