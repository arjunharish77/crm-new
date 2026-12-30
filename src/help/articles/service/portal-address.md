---
title: Give a portal its web address
summary: Connect an address of your own, such as apply.yourcompany.com, with two DNS records.
for: Admins, with whoever looks after your website
order: 130
screens: /dashboard/portals/[id]
keywords: domain, subdomain, dns, cname, txt, url, link, custom domain, https, not connected
related: service/publish-portal, service/new-portal, service/portal-settings
module: Portals
---
A portal opens under an address that belongs to you. You need two: one for testing and one for everybody. Both are part of a domain you own, for example:

- `apply-test.yourcompany.com` for staging
- `apply.yourcompany.com` for live

Your main website stays as it is.

## Connect an address

1. Open the portal and the tab **Web addresses**.
2. Under **Live** or **Staging**, press **Add address** and type it.
3. The CRM shows two DNS records, each with a **Type**, a **Name** and a **Value**. Copy them.
   ![Addresses and their DNS records](portal-addresses)
4. Add both records where your domain is managed. If somebody else looks after your website, send them the two records.
5. Come back and press **Check now**. When it says **Connected**, open the address.

New records can take a few hours to work. The CRM keeps checking.

> Note: a live address can only be added or removed by a workspace admin. For a test address, the level **Manage** is enough.

## Several addresses

A portal can have up to five live addresses and one for staging. Visitors of the others are sent on to the main one. To change it, an admin chooses **Make it the main one** on an address that is connected.

## Common questions

### It still says "Waiting for the two DNS records"

Compare each record letter by letter. Some companies add your domain to the name by themselves, so it is there twice. Then wait a few hours and press **Check now** again.

### It worked, and now it says the DNS records are gone

Somebody removed or changed them. The address works for about one more day. Add the records again, then press **Check now**.

### I can't add an address at all

Own addresses may not be switched on for your CRM. Ask your CRM provider. Until then, show the portal with a **Preview link**.

### Can I use yourcompany.com itself?

No. Use a part in front of it, such as "apply". Your website stays at the main address.
