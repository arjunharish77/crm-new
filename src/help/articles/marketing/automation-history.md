---
title: Check what an automation did
summary: See every run of an automation, each step it took, and why a run failed.
for: Managers and admins
order: 60
screens: /dashboard/automations-v2/[id]
keywords: run history, execution log, failed automation, not working, didn't run, error, debug, troubleshoot
related: marketing/build-automation, marketing/automations, messages/do-not-contact
module: Automations
---
Look here when a student didn't get the email or the task that you expected.

1. Open **Automations** and choose the automation.
2. Open **History** on the left.
3. Find the run by its time. It shows the steps it took, and the reason if something went wrong.

Under each step you read what it did: the branch it took, when a wait ends, or why it did nothing. A step does nothing when, for example, its playbook was deleted, its app isn't installed any more, the lead has no email address, an application may not enter a stage yet, or its program doesn't have the field. The steps after it still run.

A message or call can say **Waiting for a person's confirm**. An AI app's change started the automation, so somebody decides first in [AI requests](my-work/ai-requests). The other steps don't wait. **Declined** means that person said no, or nobody decided in time. A confirmed message has its own line in the history and doesn't count as another run.

## What the statuses mean

| Status | Meaning |
|---|---|
| **Completed** | It went through all its steps. A step marked with a grey minus did nothing; read why |
| **Running** | It is working now |
| **Waiting** | It is in a wait step and goes on later |
| **Queued (rate limit)** | Many things happened at once; it is in line |
| **Failed** | A step didn't work; read the reason |
| **Skipped** | It had already run as often as you allow for this record |
| **Not run** | The automation was switched off before it could run |

## It never ran at all

Check these one by one:

1. Is the switch at the top **On**?
2. Did you press **Publish** after your last change?
3. Is it the right **Trigger**? **New lead** doesn't run when an old lead changes.
4. Does an **Exit condition** fit the student?
5. Did the student already reach **Max runs per record**?

## Common questions

### Can I try it without sending anything?

Yes. Press **Test** and choose a student. You see each step, and nothing changes.

### It ran, but the student got no message

Read the message step in the run: it says why nothing was sent.
The student may have a [do-not-contact switch](messages/do-not-contact) on, or no email address or phone number. A [sending limit](settings/sending-limits) can also hold a message back.

### Can I run it again for one student?

Press **Enroll** and choose the student. It runs the version that is live now.
