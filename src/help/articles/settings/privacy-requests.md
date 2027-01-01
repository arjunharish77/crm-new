---
title: Answer a data privacy request
summary: Give a person a copy of their data, or delete it for good.
for: Admins
order: 240
screens: /dashboard/settings/security/privacy-requests
keywords: portal account, uploaded files, GDPR, DPDP, delete my data, right to be forgotten, erase, copy of data, personal data, data request
related: settings/recycle-bin, settings/merge-duplicates, messages/do-not-contact, settings/audit-log
---
A student can ask you: "What do you know about me?" or "Please delete my data." You answer both here.

## Before you start

Make sure that the request really comes from this person. Ask which email they gave you.

One request covers every lead with that email, together with its opportunities. Leads that were merged into it, and leads in the recycle bin, are covered too. You see the leads before anything happens.

## Give a copy

1. Open **Settings**, then **Security & compliance**, then **Data privacy requests**. Press **New request**.
2. Type the **Contact email**.
3. Choose **Export their data** and press **Find leads**.
   ![The New privacy request window](settings-privacy-request)
4. Check the leads in the list, and press the button that exports them.
5. When it is ready, press **Download** in the list. Send the file in a safe way.

You get one file for all these leads. It holds each lead, its opportunities, activities, tasks, notes and messages. If the person used one of your [portals](service/portals), their account, answers, questions, fees and receipts are in it too, with a list of the files they uploaded. If they agreed to something after opening [a link from an admin](service/portal-help-person), or your team filled in the form, the file says so.

## Delete the data

1. Press **New request** and type the **Contact email**.
2. Choose **Delete their data (can't be undone)** and press **Find leads**.
3. Read the list: the lead, when it was created, its owner and its number of opportunities. All of them will be deleted.
   ![The leads that will be deleted](settings-privacy-found)
4. Press the red button. Type the email again to confirm.
5. Read the status in the list. There is one line for each lead.

If somebody adds or changes a lead with this email while you read, nothing is deleted. The window shows the new list, and you decide again.

**What stays.** These keep what they hold about the person. Remove it yourself if you must:

- applications, cases and internal tickets
- call records with their recordings, and talks with a voice bot
- files of reports and exports that were made before
- the history of merges and of changes
- what was sent to or came from your other systems

**From your portals**, the account, the answers, the questions and the uploaded files go, also the copies of those files on an application. The person is signed out and can't get in any more. Payments and receipts stay, because tax law asks for them. The name on a receipt stays too, but the email and phone number go.

> Important: this can't be undone. The lead doesn't go to the recycle bin. If you only want to stop messages, use [do not contact](messages/do-not-contact).

## Common questions

### The status is not "Completed". What does that mean?

Something could not be deleted. This happens, for example, when a commission belongs to the opportunity, because payment records must stay. The rest is deleted.

### The CRM doesn't find the person. Why?

It searches by the email of the lead. Capitals and spaces around the email make no difference. If the lead has only a phone number, add the email to the lead first.

### The person also asked not to get messages. Is that kept?

Yes, if [do not contact](messages/do-not-contact) was on for the lead. Everything else goes, but the email and the phone number stay on the list of people you don't contact. If somebody adds or imports the person again, the CRM still sends nothing and doesn't call.

If it was off, nothing is kept. So when a student says "delete my data and never write to me again", turn on the switches first, and then delete.

> Note: the block belongs to the email and the number. If a brother or sister uses the same number, it stops for them too.

### The person comes back and wants messages again. What do I do?

- **Email:** an admin lifts the address in the **Suppression list**. See [Email setup](settings/email-setup).
- **Calls:** an admin lifts the number in the **Do-not-call list**, under **Compliance & queues**. See [Phone system](settings/phone-system).
- **SMS:** an admin lifts the number under **Blocked numbers**. See [Set up SMS](settings/sms-setup).
- **WhatsApp:** the student writes START to you, or an admin lifts the number under **Blocked numbers**. See [Connect your WhatsApp number](settings/whatsapp-setup).

### Does the person get a message from the CRM?

No. Answer them yourself.
