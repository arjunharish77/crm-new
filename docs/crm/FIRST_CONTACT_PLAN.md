# Faster first contact: plan and owner decisions

Status: **built, reviewed and locally tested 31 Dec 2026, not committed** (approved by the owner the same day: "yes, approved. start building as one release"). How it works now: [first-contact.md](modules/first-contact.md). Migrations on production, the deploy, real calls and messages, and anything paid each need their own yes. Modules: [telephony](modules/telephony.md), [automations](modules/automations.md), [voice-bot](modules/voice-bot.md).

## What it is for

A new lead is called within a minute by somebody who is ready, nobody is forgotten when the student doesn't answer, students can book a talk themselves, and staff hear about it when the CRM isn't open.

## What was there before (read in the code, 31 Dec 2026)

- Automations send WhatsApp, SMS and email to a new lead at once. Assignment rules share leads out by working hours and limits (`agent-limits.ts`). A lead stays with its owner when nobody calls.
- Click-to-call rings the agent, then the student (`telephony-click-to-call.ts`, Plivo and the custom connector). Call campaigns hand out the next person only on "Get next call".
- The voice bot has a queue every 15 seconds with "new enquiries" as a priority, and can call on a new enquiry. It works through Plivo only.
- Status Online, On break, Offline is changed by hand only.
- Notifications show in the CRM only (`notifications.ts`, one place for all). The CRM can already be put on a phone's home screen.
- First response time is measured, with a limit per workspace (starts at 2 working hours).
- Booking exists only for interviews in portals (`portals/interviews.ts`).

## Owner decisions (31 Dec 2026)

| # | Question | Decision |
|---|---|---|
| 1 | How does the first call start? | All three, chosen per rule: the agent accepts and the call starts; the phone rings by itself; the voice bot calls first |
| 2 | Who owns the lead when a colleague takes the call? | Setting per rule: whoever takes the call (start), or the first owner keeps it |
| 3 | A lead at night | Setting per rule: a message at once or not, which one, with or without the booking link. The call comes first thing next working time |
| 4 | Who is asked next? | Setting per rule: one by one and then everyone (start), one by one only, or everyone at once |
| 5 | The student doesn't answer | A list of tries plus a "we tried to call you" message; ends when the student answers, replies or books |
| 6 | Automatic dialler in call campaigns | Per campaign: the next call starts by itself after a pause, or the student's details open and the agent presses Call. One student per agent, never several at once |
| 7 | What can be booked | A phone call or an online meeting. No visits for now |
| 8 | Whose free times | A personal link per agent and a shared one per team. A known student sees their owner's times, others the team's |
| 9 | Booking by somebody unknown | Yes, after a code by email, SMS or WhatsApp. They become a lead under the capture rules |
| 10 | Alerts outside the CRM | Phone and browser alerts only. No email, daily summary or WhatsApp to staff |
| 11 | Tell Meta and Google which leads did well | Yes, in this release |
| 12 | Whose results are sent | Leads from their own ads; others only after an admin switches it on and confirms that the students agreed |
| 13 | Somebody who is already a lead comes in again | Setting per rule: new leads only, or repeat leads too (start) |
| 14 | Opportunities too | Yes, each rule is for leads or for one opportunity type. Lead and opportunity made together: one call |
| 15 | Missed calls | A start that a rule can use. An unknown number can become a lead first, if the rule says so |
| 16 | Who is free | Online, in working hours, under the limits, not on a call. The CRM sets somebody to Away when they stop using it, and back when they return |
| 17 | After the voice bot | Setting per rule: connect to a free agent during the call, else offer the lead with the bot's notes and send the booking link; or always pass on afterwards |

## How it will work

**First call rules** (Settings › Calling › First call). Each rule says: what starts it (new lead, repeat lead, new opportunity, missed call), for whom (source, fields, opportunity type), how the call starts, who is asked and in which order, the countdown, who owns the lead, tries when nobody answers, and what happens after hours. The first rule that fits counts. A test shows what a rule would do with an existing lead, without calling anybody.

**The offer.** A window in the CRM, and an alert on the phone, with the countdown, the student's name, course and source, and Accept or Not now. Accept starts the call at once. Two people can't take the same lead.

**New leads list** in the Call center: who waits, how long, whose turn it is, which try comes next. Managers see their team's and can give a lead to somebody.

**Booking pages.** Workspace logo and colours, times in the student's time zone, confirmation with a calendar file, reminders, and a link to move or cancel. A booked call is offered to the agent at that time, ready to start.

**Ad results** (on the lead source's page). An admin picks the stages that count, such as Qualified and Enrolled. Each result is sent once, and a list shows what was sent and what was refused.

**Reports.** First call: time until somebody accepted, until the student was reached, offers missed per agent, tries needed, bookings kept and missed.

## Assumptions (approved with the plan unless the owner says otherwise)

- Everything is off until an admin makes a rule, a booking page or a dialler campaign. Nothing changes for existing workspaces by itself.
- Start values: countdown 60 seconds; three people one by one, then everyone; the team's manager is told after 10 minutes without a call; tries after 5 minutes, 1 hour, the same evening and the next morning; the dialler waits 10 seconds; Away after 10 minutes. All can be changed.
- Calling hours, blocked numbers, "do not contact" and lost leads always count. No rule can go around them.
- Leads typed in by staff and staff file imports don't start a first call. A rule can include leads typed in by staff.
- One first call at a time per student, whatever started it. Where the voice bot's own "call new enquiries" is on as well, the rule goes first and the student isn't called twice.
- A colleague who only makes the first call sees what somebody in a call campaign sees: the name, the number unless it is hidden from them, and the outcome form, not the whole record.
- Alerts on a phone's lock screen say "New lead to call" without a name. An admin can allow the name.
- Messages to students need a template chosen by the admin, count as normal messages, and follow the unsubscribe and sending rules.
- Booking uses the working hours in Agent capacity, plus days off. Other appointments in a Google or Microsoft calendar aren't known until calendar sync is built.
- Online meetings use the agent's own fixed link.
- AI apps can read the waiting list and the bookings, not take or start calls.

## Limits known now

- **Phone rings by itself, with a custom dialler (MCUBE):** the CRM knows that an agent didn't pick up only if the dialler reports it; otherwise it goes on after the countdown. To be tried with a real call.
- **The voice bot needs a Plivo number,** its phone test is still open, and each call costs money. The bot's daily limit and monthly cap stay.
- **iPhone alerts** work only after the CRM is added to the home screen. Phones can hold alerts back in saving or silent mode, so the window in the CRM stays the main way.
- **Meta and Google** can't be tried without real accounts. Their current rules for sending results will be read again while building.

## Safety

- Booking pages are open to everybody: codes, limits per address and per number, no hint whether somebody is already a lead, links that can't be guessed and end.
- Every offer, acceptance, change of owner and result sent is in the record's history.
- Rights and hidden fields hold in the offer, the list, the reports, alerts and AI apps.
- Ad results: never for people who asked not to be contacted or were erased; for the ads' own leads only the ad's lead number where possible; phone and email only scrambled (hashed), as Meta and Google ask.
- The alert keys are made by the CRM and stored sealed; no new secret in the settings files.

## Order of work (one release)

1. Migrations from 0231 (test databases only), the rules and the engine with countdowns that survive a restart.
2. The offer window, the list, Away, phone and browser alerts.
3. All ways of calling, tries, messages, after hours, missed calls.
4. The dialler in call campaigns.
5. The voice bot as first caller.
6. Booking pages.
7. Ad results.
8. Reports, AI apps, help pages with pictures, two reviews, the complete run.

## Needs its own yes later

The migrations on production, the deploy, any real call, message or ad result for a test, and anything paid.
