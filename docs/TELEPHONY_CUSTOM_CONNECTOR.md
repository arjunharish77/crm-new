# Custom (HTTP) phone connector setup

This guide is for a workspace admin who wants click-to-call and call history from a dialler other than Plivo, such as MCube, Exotel or any provider with an HTTP API. There is no provider-specific code: you tell the CRM which web address to call and what to send, and you tell the provider where to report each call. If you use Plivo, read [PLIVO_CONNECTOR_SETUP.md](PLIVO_CONNECTOR_SETUP.md) instead.

> **About the screen.** Open **Settings > Integrations > Phone system**. At the top is the **Provider** card, where you pick **Plivo** or **Custom (HTTP) connector** and turn the phone system on with the **Enabled** switch. Below it are the tabs **Numbers & agents**, **Call updates** (custom connector only), **Agent panel & popup**, **Teams**, **Compliance & queues** and **Test**. On a phone-sized screen the tabs become a **Phone system section** list. One **Save phone system** button under the tabs saves every tab at once, and **Recent Call Logs** is at the bottom of the page.
>
> This guide writes what you see on the screen in **bold**. The saved setting behind it is in `code`, for anyone who reads or saves the settings through the API (`GET` and `POST /api/integrations/telephony`).

> **Never put a real API key, token or secret in a ticket, chat or this document.** The examples below use placeholders such as `YOUR_API_KEY`.

## 1. What the custom connector does

- **Click-to-call.** A rep clicks the phone button on a lead or opportunity. The CRM saves a call-log row, then sends one HTTP request to your dialler's click-to-call API. The dialler rings the rep first and then connects the customer (the usual order for MCube and Exotel).
- **Call updates back to the CRM.** The dialler reports ringing, answered, completed, missed and so on to a secret web address the CRM gives you. The CRM updates the call log, the lead's call activity, and shows a popup to the right person for incoming calls.
- **Outcome push (optional).** When a rep saves a call outcome, the CRM can send it to the dialler. See section 7.
- **Agent panel (optional).** The dialler's web softphone, shown inside the CRM. See section 8.

Each workspace uses **either** Plivo **or** the custom connector, never both. Choosing the custom connector is `provider: "custom"`. A workspace saved long ago with another provider name (for example `exotel`) is read as the custom connector, with that word kept as its display name (`customProviderName`).

## 2. Before you start

Collect these from your dialler's account documentation or support team. Field names differ from account to account, so **do not copy the worked example in section 11 blindly: confirm each item with your provider.**

1. **Click-to-call API:** the full web address (it must start with `https://`), the method (GET or POST), how it is authenticated (a key in the query string, or a header such as `Authorization`), and the field names it expects: the agent's number or id, the customer's number, and optionally a reference id.
2. **What a good answer looks like:** a word that appears in the reply when the call was accepted (for example `success` or `succ`), and where in the reply the dialler puts its own call id (for example `callid`).
3. **Call-update (hang-up) callback:** where in the provider's panel you paste a web address that it calls when a call ends or changes, which method and content type it uses (JSON, form or plain query string), and the **field names** it sends (call id, status, duration, recording link, and so on). Ask the provider for a sample payload.
4. **Number format:** whether the dialler wants numbers as `+919876543210`, `919876543210` or the 10-digit national number `9876543210`.
5. **Your numbers:** the inbound number(s), the caller ID shown to customers, and each rep's phone or the dialler's agent id / extension for them.

In the CRM, the **Telephony** module must be enabled for the workspace (Platform Admin), and you need integrations admin access.

## 3. Set it up

Open **Settings > Integrations > Phone system** and choose **Custom (HTTP) connector**. Fill in the Provider card and the tabs, then press **Save phone system**. Nothing is saved until you press it, and switching tabs keeps what you typed.

### Provider card

With **Custom (HTTP) connector** chosen, the Provider card holds the connector's name and two requests: **Click-to-call request** (below) and **After the call: send the outcome** (section 7).

| On the screen | Setting | What to enter |
|---|---|---|
| **Custom (HTTP) connector** | `provider` = `custom` | Pick it in the Provider card. |
| **Name** | `customProviderName` | A display name such as `MCube`. It appears on the incoming-call popup ("Open in MCube"). |
| **Enabled** | `isActive` | Turn on when you are ready. Turning it on requires the Request URL. |
| **Request URL** | `clickToCallUrl` | The dialler's click-to-call address. Must start with `https://`. Merge fields are allowed (section 4). |
| **Method** | `clickToCallMethod` | `GET` or `POST`. |
| **Request type** | `clickToCallRequestType` | How the fields travel: **JSON body** (`JSON`), **Form fields** (`FORM`) or **Query string** (`QUERY`, added to the web address). **A GET request must use Query string**, so the screen locks it when you pick GET. |
| **Headers** (**Add header**) | `clickToCallHeaders` | Request headers as name/value rows, for example `Authorization`. Values are stored encrypted and are **write-only**: once saved, a value never leaves the server again, not even to an admin. The row shows `••••••••`; **Replace** lets you type a new value and **Keep saved** undoes that. Renaming a saved header keeps its value. See "Saved header values are write-only" below for how the API handles them. |
| **Body or fields** | `clickToCallTemplate` | The fields to send. For JSON body, a JSON body. For Form fields or Query string, a JSON object of field names and values, or `name=value&name2=value2` text. Open **Phone tokens** under the box and press **Insert** to add a merge field where the cursor is. |
| **API key** | `connectorApiKey` | Your dialler's API key. Use it as `{{connector.apiKey}}` in the address, the fields or a header. It is stored encrypted and never shown again; the screen only says "Saved. Leave blank to keep it." Reps never see it. |
| **Success word** | `clickToCallResponseKeyword` | A word that must appear in the dialler's reply for the call to count as placed. Default `success`. Case does not matter. Blank means any HTTP success counts. |
| **Provider call id path** | `clickToCallResponseCallIdPath` | Where the dialler's own call id sits in its reply, for example `callid` or `data.call_id`. Works for JSON replies and for `a=b&c=d` text. |

A new connector starts with this in **Body or fields**: `{"agent":"{{agent.phone.national}}","customer":"{{lead.phone.national}}","callId":"{{call.id}}"}`. Change the field names to the ones your dialler expects. If you empty the box completely, the CRM sends `{"phoneNumber":"{{lead.phone}}","leadId":"{{lead.id}}","agentId":"{{agent.userId}}","callId":"{{call.id}}"}`.

### Saved header values are write-only

This applies to the click-to-call **Headers** and the outcome request's **Headers** (section 7).

- `GET /api/integrations/telephony` returns each saved header as `{"key":"Authorization","value":"********","configured":true}`. A header saved with an empty value comes back as `{"key":"X-Empty","value":"","configured":false}`. The real value is never in the answer, and neither is its encrypted form.
- To **keep** a saved value, send the row back with `"value":"********"`, exactly as `GET` returned it. Add `"savedKey":"<the name it was saved under>"` if you renamed the header. The server puts the stored value back in place of the marker. Sending the `GET` answer straight back never loses a value.
- To **change** a value, send the new value. To **remove** a header, leave its row out.
- If a kept row has no saved value behind it, the save is refused: "A saved header value is no longer there (the settings may have been changed elsewhere). Reload the page, then type that header's value again." This can happen when someone else changed the headers in the meantime. Nothing is changed. If the saved value can't be decrypted, the message is "A saved header value can't be read any more. Press Replace on that header and type its value again."
- **A kept value only goes to the server it was saved for.** If you change the **Request URL** of a request to another server (a different scheme, host or port; a different path on the same server is fine), its saved header values can't be kept. The save is refused with "The request now goes to a different server, so saved header values can't be kept. Press Replace on each saved header and type its value again." The same applies to the outcome request's URL and headers.
- **The same rule covers the API key.** If a request whose server changed uses `{{connector.apiKey}}` (in its URL, fields or headers), the saved key can't be kept either: "...so the saved API key can't be kept. Type the API key again." This stops anyone who can edit the settings from pointing a request at their own server and receiving the stored values on the next test call.
- **The Test tab follows the same rule.** **Preview** leaves out stored header values and the stored key for a request whose server changed, and it says so.
- `********` is reserved, so you can't use it as a real header value.

None of these are ever in the `GET` answer either:

- **The signing secret** (section 5): the answer has `webhookSecret: {"configured": true, "lastChangedAt": "<ISO time>"}` and `previousWebhookSecret: {"configured": true, "expiresAt": "<ISO time>"}`.
- **The API key**: the answer has `hasConnectorApiKey`.
- **The token in the call-update and routing lookup URLs** (section 5): `callUpdateUrl` and `routingLookupUrl` end in `/********`, plus `callUpdateToken: {"configured": true}`.

### Numbers & agents

| On the screen | Setting | What it is |
|---|---|---|
| **Inbound number** | `inboundNumber` | The number customers call. |
| **Caller ID (outbound)** | `outboundCallerId` | The caller ID customers see. Falls back to the inbound number. |
| **Default agent phone** | `defaultAgentNumber` | The agent number used when a rep has no phone of their own. |
| **Customer phone format** | `phoneFormat` | The format for `{{lead.phone}}`-style tokens written without a suffix. Default `DASHED` (`+91-9876543210`). Most diallers want an explicit suffix instead (section 4). Custom connector only. |
| **Agent phone format** | `agentPhoneFormat` | The same for `{{agent.phone}}`. Default `E164`. Custom connector only. |
| **Agents** table (**Add agent**, **Remove**) | `userAgentMappings` | One row per rep with **User**, **Agent phone** (`phoneNumber`) and **Agent id or extension** (`agentId`). The phone feeds `{{agent.phone}}`; the agent id feeds `{{agent.id}}` and `{{agent.extension}}`, and is also how a call update that carries only an agent id is matched to a rep. A rep without a row uses their profile phone, then the default agent phone. |

All numbers you type here are saved in international form (E.164, `+919876543210`) for the custom connector too. You can type `98765 43210` or `09876543210`; the CRM converts them using the workspace's default phone country (Settings > Workspace). See [PHONE_NUMBER_STANDARD.md](PHONE_NUMBER_STANDARD.md).

### Checks when you save

Some problems are caught on the screen before anything is sent. The tab shows the message next to the field, and **Save phone system** lists it beside the button and does not save. On the screen, messages about the agent panel, the popup or teams start with where to look, for example "Teams, row 2: ...". Everything else is checked by the CRM when you save, and the message appears in the same place. Nothing is saved until every problem is fixed.

| You see | Why |
|---|---|
| "Web addresses must start with https://." | The click-to-call, panel or popup address is not `https://`. |
| "That web address points to a private or internal network, which isn't allowed." | The host resolves to a private or internal address. This protects the CRM's network. |
| "The request body isn't valid JSON. Check quotes and commas; tokens can stay as they are." | The JSON template is broken once sample values are filled in. |
| "Form and query fields must be a JSON object of names and values, or name=value pairs joined with &." | A `FORM` or `QUERY` template has another shape. |
| "A GET request sends its fields in the web address. Set Request type to Query, or use POST." | `GET` with `JSON` or `FORM`. |
| "A header name can use letters, digits and - only." | A bad header name. |
| "Enter the click-to-call URL before turning the custom connector on." | **Enabled** is on but the Request URL is empty. |
| "Choose Plivo or Custom (HTTP) connector before turning the phone system on." | No provider chosen. |
| "Agent row 2: choose a user." | An agent row has a phone or agent id but no user. |
| "Agent rows 3 and 4 use the same user." | Each rep can have only one row. |
| "The host part of the address can't contain {{tokens}} or a login. Put them after the host." | A merge field or a user name in the host part of the agent panel address (section 8). |
| "<field> isn't a valid phone number. Use a 10-digit number or the full number with its country code." | An inbound number, caller ID, agent phone or team number can't be read. |
| "An agent row names a user who isn't in this workspace." | A deleted or foreign user in the Agents table. |
| "Each team needs its own numbers; the same number is on two teams." | See section 9. |
| "Panel width and height must be whole pixels from 240 to 1600." | See section 8. |

## 4. Merge fields

You can put these in the click-to-call URL, headers and template. Write `{{token}}`. Spaces inside the braces are fine (`{{ lead.phone.national }}`). An unknown token becomes empty. Add a fallback with a pipe: `{{lead.email|none@example.com}}` uses the fallback when the value is empty. The older `@` shortcuts (`@leadPhone`, `@AgentNumberWithoutCC`, ...) still work; the table lists the main ones.

| Token | Value | Example |
|---|---|---|
| `{{lead.id}}` | CRM lead id (filled even when the call starts from an opportunity) | `3f2a9c1e-...` |
| `{{lead.name}}`, `{{lead.email}}`, `{{lead.status}}` | Lead fields | `Asha Rao` |
| `{{owner.name}}` | The lead's owner | `Meera` |
| `{{agent.userId}}` | CRM user id of the rep | `8c1d2b7a-...` |
| `{{agent.id}}`, `{{agent.extension}}` | The rep's agent id (same value for both) from the Agents table | `201` |
| `{{agent.name}}`, `{{agent.email}}` | The rep | `Ravi` |
| `{{opportunity.id}}`, `{{opportunity.title}}`, `{{opportunity.stage}}`, `{{opportunity.amount}}` | When the call starts from an opportunity | `MBA Jan` |
| `{{lead.<key>}}`, `{{opportunity.<key>}}` | Any custom field, by its key | `{{lead.city}}` |
| `{{call.id}}` | The CRM call-log id. The row is written before the request, so the dialler can echo it back | `7d9e4a20-...` |
| `{{callbackUrl}}` | This workspace's secret call-update URL (section 5) | `https://crm.example.com/api/integrations/telephony/webhook/u/...` |
| `{{tenantId}}` | The workspace id | |
| `{{connector.apiKey}}` | The saved API key | |

### The seven phone formats

Every phone token comes in seven formats. `{{lead.phone}}` alone uses the context default (`phoneFormat`).

| Token suffix | Example (`+919876543210`) |
|---|---|
| `.e164` | `+919876543210` |
| `.dashed` | `+91-9876543210` |
| `.digits` | `919876543210` |
| `.national` | `9876543210` |
| `.countryCode` | `+91` |
| `.countryCodeDigits` | `91` |
| `.nationalDial` | `09876543210` |

These exist for `{{lead.phone}}`, `{{agent.phone}}`, `{{owner.phone}}`, `{{callerId}}` (the team-aware caller ID: the rep's team number if team numbers are on, else the workspace caller ID; it uses the workspace display format when written without a suffix), and for lead and opportunity **custom phone fields**: `{{lead.<key>.national}}`. Most Indian diallers want `{{lead.phone.national}}` and `{{agent.phone.national}}`.

Shortcuts: `@leadPhone` = `{{lead.phone}}`, `@agentPhone` = `{{agent.phone}}`, `@AgentNumberWithoutCC` = `{{agent.phone.national}}`, `@phoneE164`, `@phoneDigits`, `@phoneNational` and so on = `{{lead.phone.<format>}}`, `@CallId` = `{{call.id}}`, `@CallbackUrl` = `{{callbackUrl}}`, `@CallerId` and `@CallerIdWithoutCC`.

### Escaping is automatic

You never escape values yourself. In the **URL** and **form** fields a value is URL-encoded (`+` becomes `%2B`); in a **JSON** body it is JSON-escaped; in **headers** control characters and line breaks are removed; in **query** fields the value is encoded once when the request is built.

### Keeping the key out of sight

Use `{{connector.apiKey}}` rather than pasting the key into the body text. In the Test tab the key is replaced by `••••••`: in **Preview** and in the request shown after **Place a test call**. This covers every form the request carries it in: as typed, URL-encoded, form-encoded and JSON-escaped. The call-update token inside `{{callbackUrl}}` is hidden the same way. Both also show every header value as `••••••`, so you see which headers go out but never their values. Saved header values are never sent to the browser at all (section 3). Reps never see the request, the address or the dialler's raw reply: their button only gets success or failure and the call-log id.

## 5. Call updates

### The secret URL

Each workspace has its own call-update address:

```
https://<your CRM host>/api/integrations/telephony/webhook/u/<setting id>/<long secret token>
```

It is shown in the **Call updates** tab under **Call-update URL** once you have saved the custom connector. The token in the address is the password: **keep it secret**. Paste the address into the dialler's hang-up callback setting (for MCube, the "On Hangup" setting of the group, or the `refurl` field of the request itself).

- **Stored sealed.** The token is stored encrypted, like the other secrets.
- **Never in the page.** The page shows it masked: `.../webhook/u/<setting id>/********`. The settings API returns it masked the same way, as `callUpdateUrl` with `callUpdateToken: {"configured": true}`.
- **Reveal** shows the real address, after you confirm. It uses `POST /api/integrations/telephony/call-update-token/reveal`, which answers `{"callUpdateUrl":"...","routingLookupUrl":"..."}` and covers both URLs, since they share one token.
  - **Who can use it:** workspace admins, platform admins and roles with Integrations set to Full. The Telephony module must be on.
  - **Limit:** 5 reveals a minute per person (`429` after that). The answer is never cached.
  - **Audit log:** each reveal writes a `REVEAL` row. It records the field name and the reason, never the token. If that row can't be written, nothing is shown.
  - The shown address disappears again when you press hide, switch to another phone-system tab, or switch to another browser tab.
- **In templates** the address is `{{callbackUrl}}`. The CRM fills in the real address only in the request it sends to your dialler. In **Preview** and in the **Place a test call** result, the token is shown as `••••••`.

If it leaks, press **Get a new URL** in the same block (the API is `POST /api/integrations/telephony/call-update-token/rotate`).

- The old address stops working **immediately**.
- The new addresses are shown **once**, with "Copy the new URLs now and paste them into your dialler. You won't see them again here". Paste them into the dialler straight away. Afterwards only **Reveal** shows them.
- The change is written to the audit log: an `UPDATE` row, plus a `REVEAL` row with reason `rotate` for the one-time display.
- Each person can do this 5 times a minute.
- Only workspace admins (and roles with Integrations set to Full) can do this.

The address accepts:

- **JSON** (`Content-Type: application/json`),
- **form** (`application/x-www-form-urlencoded`), or
- **GET** with the fields in the query string (some diallers can only do this).

Query-string fields are read in all three cases and sit under body fields. The body is limited to 64 KB (413 above that), and 600 requests a minute per workspace (429 above that). A good update answers `200` with `{"ok":true,"callLogId":"..."}`. **Every refusal is the same `404`**: wrong or rotated token, connector switched off, Plivo selected instead, or the Telephony module disabled. A body that is neither JSON, a form nor a query returns `400`.

### Field names

In the **Call updates** tab, **Field names** tells the CRM which of the dialler's field names carries each piece of information (`callUpdateFieldMap`: CRM field to the dialler's field name). Each row is a CRM field and the name your dialler uses for it. **Reset to the standard names** puts every default back. A name may be a dotted path into nested JSON (`call.status`). Names match without regard to case, `_` or `-`, so `Call_ID`, `callid` and `call-id` are the same.

| On the screen (setting) | Default dialler field name | What the CRM does with it |
|---|---|---|
| **CRM call id (echoed back)** (`crmCallId`) | `crmCallId` | The CRM call id you sent as `{{call.id}}` and the dialler echoes back (for example as `refid`). Must be a valid id; anything else is ignored. |
| **Provider call id** (`providerCallId`) | `callId` | The dialler's own call id. |
| **Direction** (`direction`) | `direction` | `in`, `inbound`, `incoming`, `ib` mean inbound; `out`, `outbound`, `outgoing`, `ob`, `click2call` mean outbound. |
| **From number** (`from`) | `from` | Caller's number (saved as E.164). |
| **To number** (`to`) | `to` | Dialled number (saved as E.164). |
| **Status** (`status`) | `status` | See Status words below. |
| **Duration (seconds or HH:MM:SS)** (`duration`) | `duration` | Seconds (`45`) or clock time (`00:00:45`, `1:02:03`). |
| **Recording URL** (`recordingUrl`) | `recordingUrl` | A web link (`http://` or `https://`). |
| **Agent id / extension** (`agentId`) | `agentId` | The rep's agent id or extension from the Agents table. |
| **Started at** (`startedAt`) | `startedAt` | A time: a UNIX timestamp (10 or 13 digits), an ISO time with a zone, or `2026-12-08 14:30:00` / `08-12-2026 14:30:00` (read in the workspace time zone). |
| **Ended at** (`endedAt`) | `endedAt` | The same formats. |

### Status words

In the **Call updates** tab, **Status words** turns the dialler's status words into CRM call statuses (`callStatusMappings`). Each row is a dialler word and the CRM status it means; **Add status** adds a row and **Reset to the standard list** puts back the defaults below. The dialler's word is compared without regard to case to your list, then to the CRM's own words. The CRM statuses are `dialing`, `ringing`, `answered`, `completed`, `no-answer`, `missed`, `busy`, `failed` and `voicemail`.

Defaults, used when you have not changed anything:

| Dialler word | CRM status |
|---|---|
| `answer`, `answered`, `completed` | completed |
| `noanswer`, `no answer`, `no-answer` | no-answer |
| `busy` | busy |
| `failed` | failed |
| `cancel`, `missed` | missed |
| `ringing` | ringing |
| `initiated` | dialing |
| `in-progress` | answered |
| `voicemail` | voicemail |

Add a row for every other word your dialler sends (for example `CONNECTED`, `AGENT_NOANSWER`, `CUSTOMER_BUSY`). An update whose status word is not mapped is **not lost**: the call row keeps its current status (or a sensible one for a new row: `completed` if the update has an end time or duration, otherwise `ringing`), and the raw word is saved on the call so you can see what to add: **Recent Call Logs** shows "Unmapped status: <word>" under that call's status. The Test tab's **Try a call update** shows it too, with a button that adds the word to Status words for you (section 10).

A call's first final outcome is kept: a late "ringing" never turns a completed call back into a ringing one.

### How an update finds its call

In order:

1. The echoed **CRM call id** (`crmCallId`), when the update carries one.
2. The **provider call id** (`providerCallId`): the CRM saved this when the click-to-call reply contained it (fill in **Provider call id path**), or from an earlier update.
3. Otherwise a new call row is created.

So to avoid a duplicate row, do at least one of these: echo `{{call.id}}` back to the CRM (for example send it as `refid` and map `refid` to `crmCallId`), **or** set the call-id path so the CRM can read the dialler's id from the click-to-call reply.

### Incoming calls

A new call with direction inbound is matched to a lead by the caller's number: one clear match is linked; several or none are not guessed. Who sees the popup, first rule that finds anyone:

1. The rep the update names through the agent id (Agents table).
2. The team that owns the dialled number (section 9), preferring the lead's owner when that owner is in the team.
3. The matched lead's owner.
4. The members of the default call-queue team (`defaultCallQueueTeamId`).
5. The workspace admins.

The popup's own settings are in the **Agent panel & popup** tab (section 8).

### Inbound routing lookup (sticky agent)

Your dialler can ask the CRM which agent should take an incoming call, before it rings anyone. The address is in the **Call updates** tab under **Inbound routing lookup URL**:

```
https://<your CRM host>/api/integrations/telephony/routing/u/<setting id>/<long secret token>?caller=9876543210
```

It uses the same secret token as the call-update URL, so **Get a new URL** changes both and **Reveal** shows both. The page shows it masked (`.../routing/u/<setting id>/********`), the same way as the call-update URL. It accepts GET or POST, with the fields in the query string, a JSON body or a form. The caller's number may be sent as `caller`, `callerNumber`, `phoneNumber`, `phone`, `from`, or under the name you gave **From number** in Field names, in any format (`9876543210`, `+91-9876543210`, `919876543210`).

**The rule.** If the caller's number belongs to a lead, the answer is that lead's owner. Nothing else is considered: not whether the owner is online, on a break or already on a call (the dialler handles a busy or unanswered agent itself). If no lead has the number, the answer is "not found" and the dialler routes the call as it normally would. Several leads with the number are routed only when they share one owner.

The owner's phone is their **Agent phone** in the Agents table, else their profile phone. The workspace's **Default agent phone** is never used here, because it would send the caller to someone else.

| Answer (`200`) | When |
|---|---|
| `{"found":true,"routedBy":"lead-owner","agentPhone":"9876543210","agentPhoneE164":"+919876543210","agentPhoneDigits":"919876543210","agentId":"201","agentName":"Ravi","leadId":"..."}` | The lead's owner. `agentId` is their Agents-table agent id (empty if none); `agentPhone` is empty if they have only an agent id. |
| `{"found":false,"reason":"LEAD_NOT_FOUND"}` | No lead has this number |
| `{"found":false,"reason":"NO_OWNER"}` | The lead has no owner |
| `{"found":false,"reason":"MULTIPLE_OWNERS"}` | Leads with this number have different owners |
| `{"found":false,"reason":"OWNER_INACTIVE"}` | The owner is deactivated or deleted |
| `{"found":false,"reason":"OWNER_HAS_NO_PHONE"}` | The owner has no agent phone, profile phone or agent id |

Add `&format=text` for a plain-text answer that is only the owner's 10-digit number (an empty body when not found). A missing or unreadable caller number answers `400`; refusals are the same `404` as the call-update URL; the limit is 600 lookups a minute and a 16 KB body. **A lookup records nothing.** The call still appears in the CRM only through call updates, so the dialler should send the inbound `ringing` event with the agent id it rang.

```bash
curl -sS 'https://crm.example.com/api/integrations/telephony/routing/u/SETTING_ID/YOUR_TOKEN?caller=9876543210'
```

### The signed JSON alternative

If your system can compute a signature (for example your own server relaying events), use the signed endpoint instead of the secret URL: `POST /api/integrations/telephony/webhook`. In the **Call updates** tab, open **Signed JSON endpoint (advanced)**. It holds the **Webhook signing secret** and a ready-made signed sample. The secret is never part of the page when it loads (see "Seeing the signing secret" below). The body is JSON in the CRM's own field names, so your Field names do not apply:

| Body field | Meaning |
|---|---|
| `tenantId` (required) | Your workspace id |
| `provider` | A label, such as `mcube`. Not `plivo`. |
| `callId` | The dialler's call id |
| `crmCallId` | The CRM call id you were given, if any |
| `direction` | `INBOUND` or `OUTBOUND` |
| `fromNumber`, `toNumber` | Numbers |
| `status` | A CRM status (`completed`, `no-answer`, ...) or a word from your Status words |
| `duration` | Seconds |
| `recordingUrl`, `startedAt`, `endedAt` | As above |
| `agentId` | Agent id or extension from the Agents table |
| `leadId`, `opportunityId` | Link the call to a record |
| `metadata` | A free JSON object saved with the call |

Send two headers: `x-webhook-timestamp` (UNIX seconds; must be within 5 minutes of now) and `x-webhook-signature` (hex HMAC-SHA256 of `<timestamp>.<raw body>` with your workspace's signing secret). Header names are not case-sensitive, so `X-Webhook-Timestamp` works too. Bad signatures all return `403`.

#### Seeing the signing secret

The settings page never loads the signing secret. It shows only `••••••••` and when the secret last changed (**Last changed ...**).

- **Create secret** makes the first one, and **Rotate secret** replaces it. Both use `POST /api/integrations/telephony/webhook-secret/rotate`, after you confirm. Save the phone system once before creating the first secret.
  - The answer is the only time the new secret is shown without asking: `{"webhookSecret":"<new secret>","hasPreviousSecret":true,"previousWebhookSecretExpiresAt":"<ISO time>","webhookSecretChangedAt":"<ISO time>"}`.
  - The screen shows the secret once, with a copy button and the note "Copy this secret now and paste it into your provider. You won't see it again here."
  - After a rotation, the previous secret keeps working for 24 hours.
  - Each person can create or rotate 5 times a minute (`429` "Too many rotations" after that).
- **Reveal** shows the current secret again, after you confirm. It uses `POST /api/integrations/telephony/webhook-secret/reveal`, which answers `{"webhookSecret":"<secret>","lastChangedAt":"<ISO time>"}`.
  - **Who can use it:** workspace admins, platform admins and roles with Integrations set to Full, the same people who can open these settings. The Telephony module must be on.
  - **Limit:** each person can reveal it **5 times a minute**. After that the answer is `429` with "Too many reveals. Wait a minute and try again."
  - **No secret yet:** the answer is `404` ("No signing secret has been created yet").
  - **Secret can't be read:** the answer is `409`. Rotate to make a new one.
- **Audit log:** every reveal, and every one-time display after create or rotate, writes a `REVEAL` row (entity `TELEPHONY_WEBHOOK_SECRET`). The row records who saw it, the field name (`webhookSecret`) and why (`reveal` or `rotate`), never the value. If that row can't be written, the secret isn't shown. A rotation also writes its own `UPDATE` row.
- **Hiding it again:** a shown secret disappears when you press the hide (eye) button, close **Signed JSON endpoint (advanced)**, switch to another tab of the phone system, or switch to another browser tab.

Set `WEBHOOK_SECRET` to your workspace's signing secret first (`export WEBHOOK_SECRET=...`); never paste the real secret into the command history of a shared machine.

```bash
BODY='{"tenantId":"YOUR_TENANT_ID","callId":"MC-1001","direction":"INBOUND","fromNumber":"9876543210","status":"ANSWER","duration":95}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -sS -X POST 'https://crm.example.com/api/integrations/telephony/webhook' \
  -H 'content-type: application/json' \
  -H "x-webhook-timestamp: $TS" \
  -H "x-webhook-signature: $SIG" \
  --data "$BODY"
```

The answer is `{"id":"<call log id>","status":"completed","deduped":false}` (the default Status words turn `ANSWER` into `completed`).

## 6. Samples

The **Samples** block in the **Call updates** tab shows these with copy buttons. They use your workspace's own address and your **saved** field names. After changing Field names, save to see the new names in the samples.

The private token is **never** in a sample: the address ends in `YOUR_TOKEN`. To use a sample from a terminal, press **Reveal** on the call-update URL and put the token (its last part) in place of `YOUR_TOKEN`. The signed sample reads the signing secret from `$WEBHOOK_SECRET`.

The ones below use placeholders and the default field names. Replace `SETTING_ID` and `YOUR_TOKEN` with your own.

All samples describe one made-up call: CRM call id `7d9e4a20-1111-4222-8333-444455556666`, dialler call id `MC-1001`, a 95-second outbound call from `9876543210` to `8045000000`, answered by agent `201`.

**Secret URL, JSON** (default field names):

```bash
curl -sS -X POST 'https://crm.example.com/api/integrations/telephony/webhook/u/SETTING_ID/YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  --data '{"crmCallId":"7d9e4a20-1111-4222-8333-444455556666","callId":"MC-1001","direction":"outbound","from":"9876543210","to":"8045000000","status":"ANSWER","duration":"95","recordingUrl":"https://recordings.example.com/MC-1001.mp3","agentId":"201","startedAt":"2026-12-08 14:05:00","endedAt":"2026-12-08 14:06:35"}'
```

If one of your field names has a dot in it (for example `call.status`), the JSON sample nests it (`{"call":{"status":"ANSWER"}}`).

**Secret URL, form:**

```bash
curl -sS -X POST 'https://crm.example.com/api/integrations/telephony/webhook/u/SETTING_ID/YOUR_TOKEN' \
  --data-urlencode 'crmCallId=7d9e4a20-1111-4222-8333-444455556666' \
  --data-urlencode 'callId=MC-1001' \
  --data-urlencode 'direction=outbound' \
  --data-urlencode 'from=9876543210' \
  --data-urlencode 'to=8045000000' \
  --data-urlencode 'status=ANSWER' \
  --data-urlencode 'duration=95' \
  --data-urlencode 'recordingUrl=https://recordings.example.com/MC-1001.mp3' \
  --data-urlencode 'agentId=201' \
  --data-urlencode 'startedAt=2026-12-08 14:05:00' \
  --data-urlencode 'endedAt=2026-12-08 14:06:35'
```

**Secret URL, GET** (query fields only):

```bash
curl -sS 'https://crm.example.com/api/integrations/telephony/webhook/u/SETTING_ID/YOUR_TOKEN?crmCallId=7d9e4a20-1111-4222-8333-444455556666&callId=MC-1001&direction=outbound&from=9876543210&to=8045000000&status=ANSWER&duration=95&recordingUrl=https%3A%2F%2Frecordings.example.com%2FMC-1001.mp3&agentId=201&startedAt=2026-12-08+14%3A05%3A00&endedAt=2026-12-08+14%3A06%3A35'
```

The form and GET samples are left out when one of your field names has a dot in it, because a dot means "inside JSON" and form and query fields are flat.

**Signed JSON** (advanced). This one always uses the CRM's own field names, whatever your Field names say. The sample on the screen never contains the secret: it reads `$WEBHOOK_SECRET`. Set `WEBHOOK_SECRET` to your workspace's signing secret first (get it with **Reveal**, section 5): `export WEBHOOK_SECRET=...`; never paste the real secret into the command history of a shared machine.

```bash
BODY='{"tenantId":"YOUR_TENANT_ID","callId":"MC-1001","direction":"INBOUND","fromNumber":"9876543210","status":"ANSWER","duration":95}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -sS -X POST 'https://crm.example.com/api/integrations/telephony/webhook' \
  -H 'content-type: application/json' \
  -H "x-webhook-timestamp: $TS" \
  -H "x-webhook-signature: $SIG" \
  --data "$BODY"
```

Header names are not case-sensitive, so `X-Webhook-Timestamp` and `x-webhook-timestamp` are the same header.

If you changed Field names, use your own names in place of `crmCallId`, `callId`, `status` and so on (the screen does this for you).

## 7. Outcome push

**What it does.** When a rep saves the outcome of a call (for example "Interested" or "Call back later"), the CRM can send that outcome to your dialler, so the dialler's own records match. This is optional and off by default.

**When it is sent.** Only when all of these are true:

- the workspace uses the custom connector and it is switched on (**Enabled**);
- **Send the outcome** is on and has a Request URL;
- the outcome is saved against a call (not just against a lead), and that call was not made through Plivo.

The CRM checks this when the outcome is saved and checks again just before sending. If you switch the push off in between, nothing is sent. Sending happens in the background, so saving an outcome is never slowed down or blocked by the dialler.

**How to turn it on.** In the Provider card, find **After the call: send the outcome** and turn on **Send the outcome**. Its own request fields then appear; they do not share the click-to-call settings:

| On the screen | Setting | What to enter |
|---|---|---|
| **Send the outcome** | `callDispositionEnabled` | On to send outcomes. |
| **Request URL** | `callDispositionUrl` | The dialler's address. Must be `https://` and public. Merge fields are allowed. |
| **Method** | `callDispositionMethod` | `POST` (default) or `GET`. A GET request must use Query string. |
| **Request type** | `callDispositionRequestType` | **JSON body**, **Form fields** or **Query string**, as for click-to-call. |
| **Headers** | `callDispositionHeaders` | Header name/value rows, for example `Authorization`. Values are stored encrypted and are write-only once saved, the same as the click-to-call headers (section 3). |
| **Body or fields** | `callDispositionTemplate` | The fields to send, written the same way as the click-to-call body (section 3). **Phone tokens** lists the outcome's own merge fields too. |

The same save-time checks as click-to-call apply (section 3). The saved API key (`{{connector.apiKey}}`) can be used here too.

**What is sent.** **Body or fields** starts with this JSON body, and the CRM sends the same thing if you empty the box:

```
{"callId":"{{call.providerId}}","disposition":"{{disposition.name}}","notes":"{{disposition.notes}}","reference":"{{call.id}}"}
```

- `callId`: the dialler's own call id (empty if the CRM never learned it).
- `disposition`: the outcome's name, as the rep picked it.
- `notes`: the rep's notes.
- `reference`: the CRM call-log id.

You can write your own template using all the merge fields from section 4, plus these extra ones:

| Token | Value |
|---|---|
| `{{disposition.id}}`, `{{disposition.name}}`, `{{disposition.notes}}` | The outcome's id, name and the rep's notes |
| `{{disposition.nextAction}}`, `{{disposition.callbackAt}}` | The next step, and the callback time as an ISO time (empty if none) |
| `{{disposition.interestLevel}}`, `{{disposition.reasonLost}}` | As entered by the rep (empty if none) |
| `{{call.providerId}}` | The dialler's call id |
| `{{call.status}}`, `{{call.direction}}`, `{{call.duration}}` | The call's status, direction and seconds |

In this request `{{agent.*}}` is the rep who saved the outcome, and `{{lead.phone}}` is the customer's number on that call.

**Headers and sign-in.** The CRM sets only `Content-Type` itself (`application/json` for `JSON`, `application/x-www-form-urlencoded` for `FORM`; `QUERY` sends none). Everything else, including your dialler's key, comes from the outcome request's **Headers** or `{{connector.apiKey}}` in its body. There is no CRM signature on this request. The address is checked every time it is used, and a private or internal address is refused.

**Retries and final failure.**

- Any reply with a `2xx` status counts as delivered. Anything else (including a redirect), a timeout (15 seconds) or a network error is retried.
- There are 5 tries in all, spaced 1, 5, 30 and 120 minutes apart.
- A refused address (private or internal) and a missing outcome fail at once, with no retry.
- After the last try fails, the push is marked failed and the CRM stops. It does not send an alert, and it does not change the outcome the rep saved.
- If the push can't be queued at all (for example the database refused it), the call shows **Outcome not sent** at once (`metadata.dispositionPush.reason` is `ENQUEUE_FAILED`) and the server logs `TELEPHONY_DISPOSITION_ENQUEUE_FAILED`. The outcome the rep saved is kept.
- A queued push is cancelled, and nothing is sent, if by the time it is due the outcome push is switched off, the connector is switched off or changed, or the Telephony module has been disabled for the workspace. A cancelled push shows no badge.
- Only the first 2 KB of the dialler's reply is read, and 500 characters of it are kept.

**Where you see the result.** In **Recent Call Logs** at the bottom of the Phone system page, a call whose outcome was pushed shows a badge under its status: **Sending outcome** (queued or waiting for a retry), **Outcome sent** or **Outcome not sent** (all tries failed, or it could not be queued). Behind the badge the call keeps the state, the number of tries, the last HTTP status and the time (`metadata.dispositionPush`). Every try is also recorded in the background delivery log with its time, result and how long it took.

**Sample request.** With the default template and a `JSON` request, the dialler receives:

```
POST https://dialler.example.com/api/call-outcome
Content-Type: application/json
Authorization: YOUR_API_KEY

{"callId":"MC-1001","disposition":"Interested","notes":"Wants the fee structure by email","reference":"7d9e4a20-1111-4222-8333-444455556666"}
```

(`Authorization` is only there if you added it as a header.) Use **Preview** on the Test tab (section 10) to see the exact request built from your own settings.

## 8. Agent panel and popup

### Agent panel

The agent panel is the dialler's web softphone, shown inside the CRM so reps do not have to switch tabs. Reps see a "Phone" button at the bottom left of the CRM. It opens a card with the softphone in it, and can be minimised without losing the call.

**Settings** (in the **Agent panel & popup** tab, under **Agent panel**).

| On the screen | Setting | What it is |
|---|---|---|
| **Show a phone panel to agents** | (follows `agentPanelUrl`) | The panel is on whenever a Panel URL is saved. With the switch off, the Panel URL is saved empty; turning it back on during the same visit brings the address back. Press **Save phone system** to keep either. With the switch on, the Panel URL is required: **Save phone system** says "Agent panel: enter the Panel URL, or turn the panel off." |
| **Panel URL** | `agentPanelUrl` | The softphone's address. Must be `https://`. |
| **Title** | `agentPanelTitle` | The card's title. Up to 60 characters, default "Phone". |
| **Width (px)**, **Height (px)** | `agentPanelWidth`, `agentPanelHeight` | Size in whole pixels, from 240 to 1600. Defaults 420 by 620. On a small screen the card shrinks to fit. |
| **Permissions**: **Microphone**, **Play sound automatically (autoplay)** | `agentPanelPermissions` | Both are on by default. |
| **Teams** tab, **Panel URL (optional)** | `teamTelephony[].agentPanelUrl` | Optional address for one team (section 9). A rep's team address is used instead of the workspace one, and works on its own: that team's reps get the panel even with the workspace switch off. Title, size and permissions come from this tab. |

Through the API you can also send `agentPanelEnabled` (`true` or `false`) to switch the panel without removing its address; `false` turns every panel off, team panels included. Without it, a rep's panel is on when their team or the workspace has an address. The screen never sends `agentPanelEnabled`, so saving from the screen removes a value set through the API.

**Merge fields in the address.** `{{agent.id}}`, `{{agent.extension}}` (the agent id from the Agents table), `{{agent.name}}`, `{{agent.email}}` and the phone formats of `{{agent.phone}}` (for example `{{agent.phone.national}}`) are filled in for the signed-in rep and URL-encoded. A field with no value becomes empty. Example: `https://softphone.example.com/agent?ext={{agent.extension}}`.

**Where the address comes from.** Only from the saved workspace (or team) setting. The page that holds the panel reads nothing from the browser address, so nobody can point it at another site. The CRM never sends the panel address to the browser except inside the panel's own page.

**Safety rules.**

- The address must start with `https://`. A save is refused otherwise (section 3).
- It must not point to a private or internal network. This is checked when you save and again every time a rep opens the panel.
- Merge fields can only be used after the host name. A field in the host part, or a user name and password in the address (`https://user:pw@...`), switches the panel off for that rep.
- If an address fails any rule, the panel simply does not show; reps see "Phone panel isn't set up".
- The softphone runs in a locked-down frame (scripts, forms and pop-ups only) and is told nothing about the CRM page it is in.

**Permissions.** The panel can use the microphone and play sound without a click ("autoplay") only if the matching permission is on, and only for the softphone's own site. Camera and location are always off. The browser still asks each rep once to allow the microphone for the CRM address.

**What the provider must allow.** The softphone's site must allow being shown inside another site. If it sends `X-Frame-Options: DENY` or a `frame-ancestors` rule that leaves out your CRM host, the panel stays blank. Ask the provider to allow your CRM host. (Section 12 has more.)

**Production note.** The panel's page uses its own security headers, and the CRM's front web server (Caddy) must be told not to override them. This is already in the deployment files, but it only takes effect after Caddy is redeployed or reloaded. **Until that is done, the panel will not load in production**, because Caddy replaces the headers and blocks the frame.

### Popup

When a call comes in, the CRM shows an "Incoming call" popup. Who gets it is decided by the order in section 5: the rep named by the dialler's agent id; then the team that owns the dialled number; then the matched lead's owner; then the members of the default call-queue team (**Default call queue team** in **Compliance & queues**); and last the workspace admins. So the usual case is the caller's lead owner, and when there is no owner, the queue team.

Settings (in the **Agent panel & popup** tab, under **Incoming call popup**):

| On the screen | Setting | What it does |
|---|---|---|
| **Show a popup for incoming calls** | `enableAgentPopup` | On by default. Off: incoming calls still ring and are logged, but nobody sees a popup. |
| **Agents can't close the popup; it closes when the call ends** | `hideAgentPopupClose` | Hides the close button. |
| **Add a button that opens the caller in another system** | `useExternalAgentPopupUrl` | Adds an "Open in <provider name>" link to the popup. |
| **Address to open** | `agentPopupUrl` | The link's address. Must be `https://`, and may contain `{{phone}}` (the caller's number), `{{call.id}}` and `{{lead.id}}`. Each value is URL-encoded, and a link that is not `https://` after filling in is not shown. |

**Caller lookup address.** The same tab shows the **Caller lookup address** with a **Copy** button, for a dialler or your own screen that wants the caller details. A signed-in CRM user can call:

```
GET /api/integrations/telephony/agent-popup?phoneNumber=9876543210
```

- It needs a signed-in session (it is not a webhook), the Telephony module, and `phoneNumber` (otherwise `400`). `fromNumber` and `toNumber` are not read by this route.
- The number is matched to one lead in the workspace by its digits.
- The answer is JSON: `lead` (the matched lead, with fields hidden according to the user's permissions, or `null`), `opportunities` (that lead's opportunities) and `recentCalls` (up to the last 20 calls with that number).

```bash
curl -sS 'https://crm.example.com/api/integrations/telephony/agent-popup?phoneNumber=9876543210' \
  -H 'Cookie: YOUR_SESSION_COOKIE'
```

```json
{"lead":{"id":"3f2a9c1e-...","name":"Asha Rao","phone":"+919876543210","status":"New","ownerId":"8c1d2b7a-..."},"opportunities":[],"recentCalls":[]}
```

## 9. Teams

In the **Teams** tab, turn on **Give teams their own numbers** (`enableTeamAssignment`). Then add one row per team with **Add team** (`teamTelephony`):

| On the screen | Setting | Meaning |
|---|---|---|
| **Team** | `teamId` | The team (Settings > Teams). Each team can have one row. |
| **Caller ID** | `callerId` | The caller ID used when that team's reps place a call. A rep's primary team is used first, then their other teams by name. Available to your template as `{{callerId}}` and its formats. |
| **Incoming number** | `inboundNumber` | The number that belongs to the team. A call to it pops up for that team first (section 5). |
| **Panel URL (optional)** | `agentPanelUrl` | Optional panel address for the team (section 8). |

Numbers are saved in E.164. Two teams cannot share a number, and a team's incoming number cannot be the workspace inbound number (a team caller ID may equal the workspace number). The screen compares numbers by their last 10 digits and says "Each team needs its own numbers; the same number is on two teams." With **Give teams their own numbers** off, the workspace numbers are always used, but rows you added earlier are kept and still checked when you save. With Plivo, assign every team number to the same Plivo Application.

## 10. Test tab

The **Test** tab has three tools. Only workspace admins can use them. If you have unsaved changes, a note at the top says which tools use them.

### Preview the request

Type a phone number (and, if you like, a lead id) and press **Preview**. The CRM builds the exact request it would send to your dialler, using the settings **on the screen, even if you have not saved them**, and shows it: method, address, headers and body, with a **Copy** button. Nothing is sent, nothing is dialled and no call is logged.

- Secrets stay hidden. **Header values are always shown as `••••••`**, so you see which headers go out but never their values, and the API key is hidden the same way. A saved header you did not replace is previewed with its saved value, which stays on the server. The preview never shows a value and never includes the signing secret.
- **Check before saving** lists anything that would stop a save (the same checks as section 3), and any merge field that has no value. "Not filled in" under the request lists those merge fields too.
- With **Send the outcome** on, a second block shows the outcome request, built with a sample outcome.
- With Plivo, you see the number the call comes from, the agent phone that rings first and the customer number it then connects.

### Place a test call

This **really dials**. Type the number to call (and optionally a lead id) and press **Place test call**.

- It uses your **saved** settings. While you have unsaved changes the button is disabled, with the reason "Save your changes first. A test call uses your saved settings."
- You must confirm first: "This will really dial <number> using your saved settings and ring the agent's phone first. Continue?" Press **Dial now** to go ahead.
- The usual checks apply. A number on the do-not-call list, a contact who opted out, or a call inside quiet hours is blocked, and the result says which one; nothing is dialled.
- Each admin can place **5 test calls a minute**. After that you see "Too many test calls. You can place 5 a minute; wait a minute and try again."
- The result shows whether the provider accepted the call, the provider's answer and the request that was sent, with header values and the API key shown as `••••••`. The call is logged like any other call and marked as a test in its details; reload the page to see it in **Recent Call Logs**.
- Every test call is written to the audit log, whether it dialled, was blocked or failed. Only the last four digits of the number are kept there.

### Try a call update

Custom connector only. This checks how the CRM would read a call update from your dialler, without recording anything.

1. Pick a **Sample payload** (the same samples as section 6) or paste the payload your dialler sends into **Payload**.
2. Choose the **Payload format**: **JSON**, **Form (key=value)** or **Query string**.
3. Press **Check this payload**.

It uses the **Field names** and **Status words** on the screen, even if unsaved. The answer says whether the update would match an existing call (and how), the resulting CRM status, and every field it read. **It is read-only: no call is created or changed.**

If the status word is not in your Status words, an **Unmapped status** box appears. Choose what it means in **Treat it as** and press **Add a mapping for <word>**. That adds a row to Status words on the Call updates tab; press **Save phone system** to keep it.

## 11. Example: an MCube/Exotel-style dialler

> **This is an example to adapt, not a ready-made setting.** It is built from what MCube's public integration guides and CRM-partner guides show (checked 2026-12-08). MCube does not publish the hang-up callback fields, so the field names in the Call updates part are guesses to be replaced. **Confirm every URL, field name, key location and status word with MCube (or your own provider) before you rely on it.** Exotel and other diallers have similar but different names.

### Option A: GET with the key in the query (MCube VMC style)

| On the screen | Value |
|---|---|
| Provider / **Name** | **Custom (HTTP) connector** / `MCube` |
| **Request URL** | `https://mcube.vmc.in/api/outboundcall` |
| **Method** / **Request type** | `GET` / **Query string** |
| **Body or fields** | see below |
| **Success word** | `success` |
| **Provider call id path** | `callid` |
| **API key** | your MCube key (placeholder `YOUR_API_KEY`) |

```json
{"apikey":"{{connector.apiKey}}","exenumber":"{{agent.phone.national}}","custnumber":"{{lead.phone.national}}","url":"1","refid":"{{call.id}}"}
```

The CRM calls `https://mcube.vmc.in/api/outboundcall?apikey=...&exenumber=9876543210&custnumber=9123456780&url=1&refid=<crm call id>`. MCube rings the agent number first, then the customer. A reply that contains `success` and a `callid` is accepted; the `callid` is saved as the provider call id.

### Option B: POST with a header (MCube cloud style)

| On the screen | Value |
|---|---|
| **Request URL** | `https://api.mcube.com/Restmcube-api/outbound-calls` |
| **Method** / **Request type** | `POST` / **JSON body** |
| **Headers** | `HTTP_AUTHORIZATION` = `YOUR_API_KEY` (or `{{connector.apiKey}}`) |
| **Success word** | `succ` |
| **Provider call id path** | the field in MCube's reply that holds the call id (confirm with MCube) |

```json
{"exenumber":"{{agent.phone.national}}","custnumber":"{{lead.phone.national}}","refurl":"{{callbackUrl}}","refid":"{{call.id}}"}
```

Here `refurl` hands MCube the workspace's secret call-update address with each call, so you do not need to register it elsewhere.

### Call updates for either option

1. If you did not use `refurl`, copy the **Call-update URL** from the Call updates tab and paste it into the dialler's hang-up setting.
2. Ask MCube for a sample hang-up payload. In **Field names**, enter its names: `refid` for **CRM call id (echoed back)**, `callid` for **Provider call id**, its status field for **Status**, and the others (from, to, duration, recording, agent id) as they appear. For example, if the payload sends `refid`, `callid`, `callstatus`, `callduration` and `filename`, the saved setting (`callUpdateFieldMap`) reads:

```json
{"crmCallId":"refid","providerCallId":"callid","status":"callstatus","duration":"callduration","recordingUrl":"filename"}
```

3. In **Status words**, press **Add status** for each word it sends that is not in the default list (section 5), for example `CONNECTED` as completed and `AGENTNOANSWER` as no-answer. You can check a sample first with **Try a call update** in the Test tab (section 10).
4. Press **Save phone system**, then use **Place a test call** in the Test tab. Check that the call's row shows the right status and, if recorded, a recording link. If the status stays `dialing`, see the troubleshooting table.

## 12. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The call is logged twice | The dialler's update could not be matched to the first row. Echo `{{call.id}}` back (and enter its name for **CRM call id (echoed back)** in Field names) or fill in **Provider call id path** so the CRM can store the dialler's call id. |
| The call status stays "dialing" | The dialler's status word isn't in Status words. **Recent Call Logs** shows "Unmapped status: <word>" under the call. Add that word in **Status words**, or paste the payload into **Try a call update** on the Test tab and press **Add a mapping for <word>**, then save. Also check that the dialler is calling the secret URL at all. |
| 404 on the call-update URL | The token was rotated (paste the new URL), the connector is switched off, Plivo is selected instead, or the Telephony module is disabled for the workspace. All refusals look the same on purpose. |
| Routing lookup says `found:false` for a known caller | Check the `reason`: the lead has no owner, its owner is inactive or has no phone (add one in the Agents table), or leads with that number have different owners. A 404 has the same causes as on the call-update URL. |
| 400 on the call-update URL | The body is not JSON, a form or a query string. Check the dialler's content type. |
| 413 or 429 | A body over 64 KB, or more than 600 updates a minute. |
| Click-to-call says it failed but the dialler rang | The reply did not contain the **Success word**. Compare the dialler's real reply (shown by **Place a test call**) with the word. |
| Saving says the address is private or internal | The address resolves inside a private network. Use the dialler's public address. |
| Agent panel is blank | The provider forbids being shown inside another site (`X-Frame-Options` or `frame-ancestors` on their side). Ask the provider to allow your CRM host, or use the popup's "Open in" link. |
| Microphone blocked in the panel | The browser's site permission for microphone is off for the CRM address. Allow it in the browser's site settings. |
| Test call is blocked | The number is on the do-not-call list or opted out, or the call is inside quiet hours (**Compliance & queues**). The same checks run before every call. |
| "Too many test calls" | Each admin can place 5 test calls a minute. Wait a minute. |
| "Place test call" is greyed out | You have unsaved changes (a test call uses saved settings) or no number is entered. Save first. |
| Saving says "A saved header value is no longer there" | Someone changed the headers after you opened the page, or an API client sent `********` for a header that has no saved value. Reload the page, then type that header's value again. |
| Saving says "The request now goes to a different server" | You changed a Request URL to another server while keeping saved header values or the saved API key. Press **Replace** on each saved header and type the value again (and type the API key again if the request uses `{{connector.apiKey}}`), then save. |
| I need the call-update URL again | Press **Reveal** next to it in the **Call updates** tab. You need admin access, and the reveal is written to the audit log. Or use **Get a new URL** and paste the new one into the dialler. |
| I need the signing secret again | Open **Signed JSON endpoint (advanced)** and press **Reveal**. You need admin access, and the reveal is written to the audit log. Or rotate it and paste the new one into your provider. |
| **Outcome not sent** on a call | All 5 tries to send the outcome failed, or it could not be queued (the server log has `TELEPHONY_DISPOSITION_ENQUEUE_FAILED`). Check the outcome request's Request URL and Headers, and use **Preview** on the Test tab to see the request. Later outcomes are still sent. |
| Calls show the wrong caller ID | Team numbers: check **Give teams their own numbers** in the Teams tab, and that the rep belongs to a team with a row there. |
| Incoming popup goes to the wrong person | See the order in section 5. Add the rep's agent id to the Agents table (Numbers & agents) so the dialler's agent id can be matched. |
