---
title: API reference for developers
summary: Every address of the API, what to send, what comes back, and how to read only what changed.
for: Developers, with a key from an admin
order: 41
screens: /dashboard/settings/security/api-keys
module: API access
keywords: api, developer, openapi, postman, rest, json, endpoint, curl, sync, integration, swagger, zapier, make
related: connect/api-keys, connect/webhooks, connect/lead-capture
---
With the API, your own program can find, read and add leads and opportunities. Ask an admin for a key first. See [Create a key for the API](connect/api-keys).

## Your first request

Use the web address your team opens the CRM with. Send the key with every request: its Key ID, a full stop, and its secret. In the examples, `$CRM_KEY` stands for these three together.

```
curl -H "Authorization: Bearer $CRM_KEY" \
  "https://crm.example.com/api/v1/leads?limit=5"
```

Send and read everything as JSON. The window that shows a new key has this example with your own address and key in it.

> Important: Call the API from your server only. A key inside a web page or a phone app can be read by anybody.

## All addresses

| Address | What it does | The key needs |
|---|---|---|
| `GET /api/v1/leads` | Lists or finds leads | Leads: Read only |
| `POST /api/v1/leads` | Adds a lead | Leads: Read & create |
| `GET /api/v1/opportunities` | Lists opportunities | Opportunities: Read only |
| `POST /api/v1/opportunities` | Adds an opportunity to a lead | Opportunities: Read & create |
| `GET /api/v1/opportunity-types` | Lists opportunity types and their stages | Opportunities: Read only |
| `POST /api/v1/leads-with-opportunity` | Adds a lead and its opportunity together, both or none | Read & create for both |

The same list for programs is at `/api/v1/openapi.json`. Postman and most other API tools can import it. It opens without a key.

## Find and list records

Add these to the address of a list. You can use more than one at a time.

| Name | What it does |
|---|---|
| `page` | Which page, from 1 |
| `limit` | Records on a page: 25 unless you say so, 1000 at most |
| `email` | Leads only. The lead with this email address. Capital letters don't matter |
| `phone` | Leads only. The lead with this phone number, with its country code. Write the plus sign as `%2B` |
| `leadId` | Opportunities only. The opportunities of this lead |
| `updatedSince` | Only records added or changed since this date or time, the oldest change first |

The answer has the records in `data`. `meta` has the `total`, the `page`, the `last_page` and the `limit`. The newest records come first, unless you use `updatedSince`.

For example: is this student already a lead?

```
GET /api/v1/leads?email=demo.student1@example.com
```

```
{
  "data": [
    {
      "id": "LEAD_ID",
      "name": "Demo Student 1",
      "email": "demo.student1@example.com",
      "phone": "+911234567890",
      "status": "NEW",
      "customFields": { "preferred_city": "Pune" },
      "customFieldLabels": { "preferred_city": "Preferred city" }
    }
  ],
  "meta": { "total": 1, "page": 1, "last_page": 1, "limit": 25 }
}
```

## Read only what changed

1. Write down the time just before you start.
2. Ask for `updatedSince` with the time of your last visit, for example `updatedSince=2026-12-27T10:30:00Z`. Read every page.
3. Keep the time from step 1 for the next visit.

A record can come twice when it changes while you read. Match records by their `id`. To hear about a change at once, use [webhooks](connect/webhooks).

## Add a lead

```
curl -X POST "https://crm.example.com/api/v1/leads" \
  -H "Authorization: Bearer $CRM_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: enquiry-1001" \
  -d '{"name": "Demo Student 1", "phone": "+911234567890", "source": "Website"}'
```

| Field | What to send |
|---|---|
| `name` | Must be there. Up to 200 characters |
| `email` | One email address |
| `phone` | With the country code. Without one, the CRM uses the country of your workspace |
| `company`, `source` | Text, up to 500 characters each |
| `status` | One of your workspace's lead statuses, as it is written on the screen |
| `customFields` | Your own fields. See below |
| `doNotEmail`, `doNotCall`, `doNotSms`, `doNotWhatsapp` | `true` when the person doesn't want this |

Your workspace's rules for duplicates and for [who gets new leads](settings/assignment-rules) work here too.

### When a value can't be kept

A wrong email doesn't stop the lead. The lead is added without it, and the answer has `warnings`:

```
"warnings": [
  { "field": "email", "message": "The email isn't a valid address, so it was left out. …" }
]
```

A `name`, `company` or `source` that is too long is shortened, also with a warning. What you sent is on the lead's timeline. Show the warnings to somebody: a wrong email often means a fault in your form.

### When the person is a lead already

No second lead is added. The lead is updated by your workspace's [capture rules](connect/capture-rules), and `capture` in the answer says what happened.

| Number | `capture.result` | What it means |
|---|---|---|
| `201` | `CREATED` | A new lead |
| `200` | `UPDATED` | The lead was there and was updated |
| `200` | `EXISTS` | The lead was there and nothing changed |

An admin can choose to answer "Lead already exists" every time, also as the error `409`. A key that may only add gets just the `id` of a lead that was there. Opportunities work the same way.

## Add an opportunity

| Field | What to send |
|---|---|
| `title` | Must be there. Up to 250 characters |
| `leadId` | Must be there. The `id` of the lead |
| `opportunityTypeId` | Must be there. An `id` from `/api/v1/opportunity-types` |
| `stageId` | The `id` of a stage of that type. Without it, the first stage |
| `amount` | A number, 0 or more |
| `expectedCloseDate` | A date such as `2027-06-30`. `30/06/2027` works too: the day comes first |
| `priority` | `LOW`, `MEDIUM`, `HIGH` or `URGENT` |
| `customFields` | Your own fields. See below |

To add both at once, send `lead` and `opportunity` to `/api/v1/leads-with-opportunity`. Leave out `leadId`. Here an `Idempotency-Key` must be there.

```
{
  "lead": { "name": "Demo Student 1", "email": "demo.student1@example.com" },
  "opportunity": { "title": "MBA 2027", "opportunityTypeId": "TYPE_ID" }
}
```

## Your own fields

`customFields` holds the fields your workspace added. Each has a short name for the API. To see the names, fill in the fields on one lead and read that lead: `customFieldLabels` says which name belongs to which field.

Write a date as `2027-01-05`. `05/01/2027` is read with the day first, so it is 5 January. Any other way of writing it gets the answer `400` with the name of the field.

> Note: A name the CRM doesn't know is left out without an error. Read the record once after your first test.

## Never add the same record twice

A request can fail on its way back, after the record was added. Send an `Idempotency-Key` header: your own text for that enquiry, up to 200 characters without spaces. When you send the same request again with the same text, you get the first record back.

## When something goes wrong

The answer has a `message` that says what is wrong.

| Number | What it means |
|---|---|
| `400` | Something in the request isn't right |
| `401` | The key is missing, wrong or expired |
| `403` | The key may not do this, was revoked, or isn't allowed from this address |
| `409` | It exists already and your workspace answers that with an error, or the `Idempotency-Key` was used before with other data |
| `413` | The request is too large. One record may be up to 256 KB |
| `429` | Too many requests. Wait a minute and try again |
| `500` | A fault on our side. Try again later with the same `Idempotency-Key` |

## Common questions

### Our website sends signed messages without a key. Is that the same?

No, that is [lead capture](connect/lead-capture). One message can have up to 256 KB there too. Its answers to the same message sent twice are on that page.

### Can the API change or delete a record?

No. It can read and add. People change and delete records in the CRM.

### Can a key read only some people's records?

No. It reads every record of the kinds it was allowed.
