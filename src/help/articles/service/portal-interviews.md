---
title: Let people book an interview
summary: Turn on interviews for a portal, say when people can book, and set the hours of your interviewers.
for: Admins, portal managers and interviewers
order: 152
screens: /dashboard/portals/[id]
keywords: interview, appointment, book a slot, calendar, interviewer, availability, free times, day off, meeting link, google meet, zoom, teams, reminder
related: service/portal-interview-bookings, service/build-portal-pages, service/portal-messages, settings/roles
module: Portals
---
Demo Student 1 opens the portal and chooses a time for an online interview. The CRM offers only the hours that your interviewers have free.

## Turn it on

You need the level **Manage** for Portals.

1. Open the portal, the tab **Settings**, then **Interviews**.
2. Turn on **People can book an interview**.
   ![The settings for interviews](portal-interview-settings)
3. Under **Stages in which people can book**, choose at least one stage. Until then only your team can book.
4. If you like, choose a **Stage once a time is booked**. The record then moves there by itself.
5. Under **Times**, say how long one interview takes, how long the pause after it is, and how far ahead people can book.
6. Under **Changing it**, say how often a person may change it, and until when. With 0 they can't.
7. Under **Messages**, type when reminders go out, for example 24 and 1 hours before, and **What to have ready**.
8. Press **Save**.

A new portal has a place for the interview on its pages already. If yours doesn't, add the block **Interview**. See [Build the pages of a portal](service/build-portal-pages).

## Say who holds them, and when

1. Open the tab **Interviews**, then **Interviewers and times**.
   ![Interviewers with their weekly times](portal-interviewers)
2. Press **Add interviewers** and choose the people. For this you need the level **Manage**.
3. Press **Add times**. Choose **Every week** for fixed hours, or **On certain days** for a few dates.
4. In the menu of the row, press **Change the meeting link** and paste the address of the person's own meeting room, for example from Google Meet, Zoom or Teams.

All times are by the clock of your workspace (**Settings > Workspace profile**), for example India time. The page and the messages name it. Somebody whose device is set to another time zone sees their own time beside it. If several interviewers are free at the same time, the one with the fewest interviews that day gets it.

| In the menu of a row | What it does |
|---|---|
| **Add time off** | No bookings in this time. Interviews that are booked already stay |
| **Pause: no new bookings** | Nobody can book this person until you press **Take bookings again** |
| **Remove** | Only possible when no interviews are ahead |

## Common questions

### Can interviewers set their own hours?

Yes, when their role has access to Portals. People with the level **Manage** can set everybody's.

### Can one person hold interviews for two portals?

Yes. The CRM never books one person twice at the same time, also not across portals.

### People see no free times. Why?

Check that somebody has times, that they aren't paused, and that **Book at least this long ahead** isn't too long.
