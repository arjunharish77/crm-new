# Service desk

## What it is

Cases (Module 11, `SERVICE_DESK`): cases linked to leads/opportunities, queues, assignment, SLA policies with pause/resume, macros, internal comments, inbound email case capture with auto-acknowledgement, CSAT surveys (`/case-survey`), a knowledge base, and case steps in automations (create, assign, update, close, reopen, escalate, add to queue, comment, apply macro, pause/resume SLA). Contextual "Create case" from lead and opportunity menus.

## How it works

- Repositories `cases-postgres.ts`, `case-macros-postgres.ts`, `case-survey-postgres.ts`, `case-inbound-postgres.ts`, `knowledge-base-postgres.ts`; UI `/dashboard/cases`.
- System-originated messages (survey, inbound case + auto-ack, worker fallbacks) act as the system actor and never write the fake "system" user into User FK columns (B17; inbound case capture was broken in production before).
- Case visibility follows lead scope; Cases list works for non-admins (phase A extra fixes).

## Owner decisions

No service-desk-specific owner rulings recorded beyond the general ones: Communications P3-Q4 approvals, phase A decision 22 (suspension holds messages), and the case requester phone following the E.164 standard (A9).

## Done

| Item | Status | Release |
|---|---|---|
| Service desk cases (0038), macros, surveys, inbound capture, knowledge base | deployed | Sep 2026 |
| Case lead visibility, Cases list for non-admins, SLA pause/resume fix | deployed | `c606f5e` |
| B17 inbound case capture, survey marker atomic, worker fallback via system actor | deployed | `c606f5e` |

## Pending

- UI-15: case list without the common sorting/selection/mobile-card contract and URL filter restoration; case detail keeps its own header/assignment history pattern (UX-54, UX-55, R2-U15) (UI review).
- B10 CSAT response/comment review screen and B11 knowledge feedback summary in the author UI — acceptance targets (parity, UI review).
- H4 change-history tab on cases (and applications, tasks) (round-2 §7.7).
- Case steps other than `escalate_case` run on their own connections outside the automation run's transaction; `escalate_case` followed by another case step can self-wait (FIX-A parked).
- `caseRequesterPhone`'s bare catch swallows DB errors inside a transaction (messaging M-15, unverified).
- Search by case number (UX-13) (UI-07).
- Public help centre (G11) — later.
- Old checklist Module 19 Quality Management and Supervisor Coaching (19 items; verified 22 Dec 2026: module not built, needs an owner go-ahead) — see [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md).

## Known issues / risks

None recorded beyond the pending items.

## Where the code is

`src/lib/repositories/{cases,case-macros,case-survey,case-inbound,knowledge-base,task-sla-policies}-postgres.ts`, `src/app/dashboard/cases/`, `src/app/case-survey/`, `src/components/cases/`. Migration 0038.

## Older sources

`phase-a/work-log/reports/FIX-cases-points-report.md`, `FIX-A-report.md`, `communications-phase-0/B16_B17_COMMUNICATION_PRODUCERS_CONTRACT.md`, `UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md`, `LEADSQUARED_GAP_CHECKLIST.md` (Module 11).
