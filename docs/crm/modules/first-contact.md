# First contact: first calls, booking pages, alerts, dialler, ad results

Status: **deployed 31 Dec 2026 (`sha-6778466e`).** Not yet accepted by the owner. Migrations 0231–0235 are applied. Decisions and assumptions: [FIRST_CONTACT_PLAN](../FIRST_CONTACT_PLAN.md). Part of the Telephony module, except ad results (lead sources) and alerts (everybody). Everything is off until an admin makes a rule, a booking page or a dialler campaign.

## First calls

A rule says who calls a lead that just came in. One open first call per lead (`FirstCall_open`), whatever started it.

- **Starts** (`first-call/start.ts`): a new lead, a lead that comes in again, a missed call, a lead typed in by staff. A booked call needs no rule. File imports never start one. A rule is for leads or for one opportunity type; the first rule that fits counts. The settings of the rule are copied into the call, so a change counts for the next lead.
- **The engine** (`engine.ts`): `changeCalls(tenantId, (tx, later) => …)` is the only way to change a first call: a lock per workspace, and what goes outside (dialling, messages, alerts) runs after the commit. The job `firstCalls.advance` runs every 5 seconds, five workspaces side by side. Countdowns live in the database, so a restart loses none.
- **Who is asked** (`people.ts`): Online, inside working hours, under the limits of Agent capacity, using the CRM (`lastSeenAt`, about once a minute), not on a call. The one who called last goes first, then the owner, then who waited longest. Never partners.
- **How:** a person accepts and the call starts; the phone rings by itself; the voice bot calls first. The bot has 10 minutes to begin, else people are asked. A bot call that failed uses no try.
- **Tries:** each counts from the call before it, inside the hours of the rule. It ends when the student answers, writes back or books. The same end told twice by the phone system uses one try.
- **By hand:** without a phone system that starts calls, people dial themselves and press "We spoke" or "No answer".
- **Rights** (`access.ts`): the list shows leads the person can open, and calls they were asked for. Someone who only makes the call sees the name, the number unless hidden from them, and the outcome form. Owners may stop; managers, team leads and admins may also give.
- **Recycle bin:** a lead that is restored brings its first calls back ended, so nobody is called because of a restore.
- **Kept** 400 days after the end.

Screens: Call center › New leads, the offer window (`providers/first-call-gate.tsx`, in every tab), a line on the lead and opportunity page, Settings › Calling › First calls. Report: First calls (`reports/more/first-calls.ts`), for managers.
- After a form entry or portal enquiry that nobody proved with a code, a first call counts against the workspace's 200 calls a day, and its messages against the 500 messages. Above that they wait for an admin ([automations](automations.md#done)). Deployed 1 Jan 2027, `sha-488722ca` (release B of the audit).

## Alerts on a phone or computer

Web push made by the CRM itself (`src/lib/server/push/`); the keys are created on first use and stored sealed (`PushKey`). A person switches it on per device under My account › Notifications: new leads to call, bookings, other notifications. Other notifications come with their heading only. At most 10 devices each; 20 failures remove a device, signing out too. An iPhone needs the CRM on its home screen.

## Booking pages

One page per team or person (`/book/<address>`), phone calls and online meetings with the person's own link. Free times come from Agent capacity, less days off, bookings and portal interviews. A visitor proves an email or number with a code; a link sent from the CRM needs none (`/book/manage/<token>` to move or cancel). A known lead sees the owner's times, others the team's.

- **Limits** (`booking/limits.ts`): codes by SMS and WhatsApp 60 an hour and 300 a day per workspace, only to numbers of its own country; email 2,000 and 5,000. Strangers: 5 bookings a day per connection, 30 an hour and 200 a day per page, 3 coming per person.
- The answer is the same for a blocked address and for somebody who is a lead already.
- A booked phone call becomes a first call at its time, without a rule: three minutes for the person who was booked, then their team.
- Codes of booking pages go through the shared engine for visitors' codes since 1 Jan 2027 (release B of the audit; deployed the same day, `sha-488722ca`): 15 wrong codes a day per address and page, and the same limits for codes by SMS and WhatsApp ([security-secrets](security-secrets.md#done)).

## Calls that go on by themselves in campaigns

`CallCampaign.dialler`: MANUAL (Get next call), AUTO (the next call starts after a pause), PREVIEW (the next person opens, the agent presses Call). One person per agent, never several at once. The page asks and the server decides each step. Leaving the page ends the run, and so do 15 minutes of waiting, a computer that slept, and three failed starts in a row. Somebody whose first call is on is passed over.

## Results for Meta and Google

Tab Results of a lead source (`capture/results*.ts`). Statuses, stages and "won" are read from `RecordHistory`; the unique key lets a result go out once. Meta: Conversions API. Google: Data Manager API v1, because uploads of click conversions are closed for new users since 15 Jun 2026. The refresh token needs the Data Manager right, so **existing Google connections need a new token**. The ad's own number (its click id, kept by portals and lead sources for this purpose only; owner, 1 Jan 2027: "Keep it for ad results") goes alone where there is one, else scrambled email and phone. Everybody marked do not contact, withdrawn or erased is left out.

## Data

0231 first calls (4 tables, an index on `TelephonyCallLog`), 0232 alerts, 0233 dialler (2 columns on `CallCampaign`), 0234 booking (5 tables), 0235 ad results (2 tables). **0233 must be applied before the new version starts:** every read of a campaign uses its columns.

## Checks

`tests/first-call-*`, `booking-*`, `campaign-dialler`, `ad-results`; on test databases `first-call-smoke`, `first-call-access-smoke`, `booking-smoke`, `ad-results-smoke`, `campaign-dialler-smoke`, `push-alerts-smoke`. Two reviews by a second reader on 31 Dec 2026; every must-fix and should-fix point is fixed.

## Not tried yet

- A real call through Plivo and through a custom dialler. With a custom dialler the CRM knows that an agent didn't pick up only if the dialler says so; otherwise it goes on after the countdown.
- A real alert on an Android phone and an iPhone.
- Real messages after a missed first call, real codes by SMS and WhatsApp.
- A real result to Meta and to Google.

## Limits

- Since release A of January 2027 (deployed 1 Jan 2027, `sha-a0400668`): a lead an AI app added starts its first call only after a person confirms it, unless the workspace allows it ([mcp.md](mcp.md)); with the day's bot minutes used up, or a number the bot may not call, a first call goes straight to people.
- Accepting changes the owner before the agent picks up the phone.
- A server restart exactly between accepting and dialling leaves the call as "On the call" until it ends without a result after 60 minutes.
- Calendars of Google and Microsoft aren't read. No visits.
- Free times are kept for 20 seconds, so a change of hours shows on the public page a moment later.
- Somebody who fills a page's hourly limit keeps other strangers out until the hour is over. Students with a link from the CRM aren't held up.
- The code window of portal sign-in still answers differently for a blocked address (booking doesn't).

## Owner decisions

31 Dec 2026: 17 decisions in [FIRST_CONTACT_PLAN](../FIRST_CONTACT_PLAN.md). Built and approved as one release.

## Pending

- One real call with each phone system, a test alert, and a test result (each needs its own yes).
- Idea: calendar sync, so that other appointments aren't offered.
