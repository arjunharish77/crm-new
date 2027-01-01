---
title: Choose how people sign in to a portal
summary: Email or phone codes, who may sign in, how long they stay signed in, and what they agree to.
for: Admins and portal managers
order: 135
screens: /dashboard/portals/[id]
keywords: otp, one-time code, login, password, sms code, whatsapp code, consent, privacy, parent, guardian, children
related: service/portal-settings, service/portal-help-person, settings/sms-setup, settings/whatsapp-setup, settings/email-setup
module: Portals
---
People sign in with a code that the CRM sends them. They choose no password. To change how it works, you need the level **Manage** for Portals.

## Set it up

1. Open the portal, then the tab **Settings**, then **Sign-in**.
2. Under **With**, choose one:
   - **Email**: the code goes to the email address.
   - **Email, and confirm the phone too**: people can also confirm their number with a second code.
   - **Email or phone**: either one is enough.
   ![How people sign in](portal-sign-in)
3. For codes to a phone, choose **WhatsApp** or **SMS** under **Code for the phone goes by**, and choose the template.
4. Choose for how many days a browser stays signed in. It starts with 14.
5. Turn off **Everybody** if only people you know may sign in. Then the CRM lets in people whose email or phone is on a lead already.
6. Press **Save**.

The channel must work first: see [email](settings/email-setup), [WhatsApp](settings/whatsapp-setup) and [SMS](settings/sms-setup). An SMS template needs the blank `{{code}}` where the code should go.

## What people agree to

Open **Privacy** in the same tab.

![What people agree to](portal-privacy)

- **What they agree to**: everybody ticks this before the account is made. The CRM keeps the words and the time.
- **News and offers**: a second box that people may leave empty.
- **Children**: type an age. Whoever is younger needs the agreement of a parent or guardian. With 0, nobody is asked.

> Important: write your own privacy notice on the privacy page. Ask your legal adviser if you are not sure what it must say.

## Common questions

### Somebody doesn't get the code

Ask them to check the address and the spam folder, and to ask for a new code. Only the newest code works, and only in the browser that asked for it. The switches such as **Do not Email** and **Do not SMS** don't stop a code. A blocked number, or an address that refused email before, does: see [Stop messages to a student](messages/do-not-contact).

If nothing helps, an admin can give the person [a link to sign in](service/portal-help-person).

### Somebody typed the wrong code too often

After 5 wrong tries a code ends. They ask for a new one. After 15 wrong codes in a day, nobody can sign in with that email or number until the next day. If it can't wait, an admin can give them [a link to sign in](service/portal-help-person).

### Codes to a number in another country don't go out

Codes by SMS and WhatsApp go only to numbers of your own country, until an admin [adds others](settings/held-contact). Codes by email go everywhere.

### Can I sign somebody out who shouldn't get in any more?

Yes. Open what they sent and press **Block**. They are signed out at once. What they sent stays.

### Does a person get a second account when they use the phone instead?

With **Email or phone**, people should always use the same one. They can add and confirm the other under their profile.
