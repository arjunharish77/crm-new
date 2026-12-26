# Marketing

Legacy Marketing campaigns (email, SMS, WhatsApp through the workspace's connectors), journeys (Journey Orchestration), frequency limits, marketing cost/ROI and attribution, and the planned multi-provider messaging Channels. New **email** campaigns run on the Communications engine: see [communications-email.md](communications-email.md).

## What it is

- **Marketing campaigns** (`/dashboard/marketing`, `marketing-communications.ts`, module MARKETING): audiences from lists/views, per-recipient sends, approval when requested, launch continued in the worker in batches ("reach everyone", 0136). Engine flag `LEGACY` (default) vs `COMM_V1`; once `COMMUNICATIONS_EMAIL_CAMPAIGNS` is on, legacy **email** launches are refused and email campaigns use the new engine; SMS/WhatsApp stay legacy.
- **Journeys** (`marketing-journeys.ts`, module JOURNEY_ORCHESTRATION; needs Automations + Marketing): multi-step flows with batched enrolment (`enrollmentPending`), throttle and quiet hours.
- **Frequency limits** (Settings › Messaging & AI › Sending rules › Frequency limits): apply to Marketing campaigns (email, WhatsApp, SMS), journeys and automations; **Communications email campaigns are not counted or limited** (they have their own recipient cap and budget) — wording fixed locally 21 Dec (MF-02). Since 26 Dec 2026 (locally tested, reviewed) both WhatsApp routes count towards one limit: what the limits count for a lead is read in one place, `leadMarketingCounts` (`src/lib/server/marketing-frequency.ts`): the outbox of every channel plus the templates that campaigns and automations sent through the workspace's WhatsApp account. People's own chat messages and a campaign's test sends are not counted. So with a limit of one a day, an email or SMS campaign of the older engine leaves out a lead who got a WhatsApp campaign that day.
- **Cost/ROI and attribution** (`marketing-cost.ts`, `MarketingAttributionTouch`; P3 analytics adds `LAST_ELIGIBLE_COMMUNICATION_CLICK` attribution, 7 days, "attributed, not caused").
- **Channels today:** SMS goes through generic HTTP connectors; WhatsApp through the workspace's own account ([whatsapp.md](whatsapp.md#bulk-campaigns-through-the-workspaces-own-account-w11)) or a generic connector (per-connector webhook tokens since A4-6; SMTP requires TLS).

## Owner decisions

- **23 Dec 2026 (review Q3): one Campaigns entry, under Communications**, listing every campaign; New campaign asks for the channel first (Email = newer engine, WhatsApp/SMS = older engine). Journeys stay under Marketing & automation; existing campaigns are unchanged. Built and released 25 Dec 2026 in `b0b244f` ([review N1](../UI_REVIEW_2026-12-23.md#3-navigation-and-names)).

- Round 2 (4 Oct 2026) channels: WhatsApp via **Meta Cloud API direct and BSPs** (Gupshup, Interakt, WATI, Twilio, Engati, MCube); SMS via MSG91, Gupshup SMS, Twilio SMS, Exotel, Kaleyra, MCube (DLT fields for Indian providers); email providers ZeptoMail, SES, SendGrid, Mailgun, Postmark plus SMTP; two-way replies on the lead now; both email editors per template; custom HTTP kept for any provider. **For email this is superseded by the Communications decision to use SES only on the new path (spec D02/D03, P2 Q12).** WhatsApp is Communications P4/P5; SMS is not in the Communications scope.
- Round 1 "reach everyone" (3 Oct 2026): audiences read in batches, campaign launch continues in the worker, journey enrolment batched, call campaigns batched (0136); template approval an off-by-default workspace switch.
- Phase A: **19** unsubscribe on campaigns, journeys and automation emails; **20** "Send message" only to the record's own address, approval extended to typed messages; **22** suspended workspaces hold campaigns; N1 journeys published by admins or Marketing = Full.
- P3-05 (14 Dec 2026): legacy campaigns (incl. SMS/WhatsApp) **skip approval unless a review is requested**; the author/submitter can't approve or reject. P3-10: approval rules apply to new email campaigns only (SMS/WhatsApp rules arrive with P4–P5). P3-Q14: no default frequency limit.
- MF-02 (21 Dec 2026): "Fix the wording" (above).

- **25 and 26 Dec 2026, WhatsApp campaigns:** both WhatsApp routes count towards the frequency limits, on every channel ("A"); a campaign can send a test to one lead the person may open, ten in 24 hours, also before approval; account campaigns don't count against the monthly message allowance; after Meta's limit a person presses Resume.

## Done

| Item | Status | Release |
|---|---|---|
| **WhatsApp campaigns through the workspace's own account (W11), with a test send, every template type and one frequency limit for both routes (25–26 Dec 2026):** [whatsapp.md](whatsapp.md#bulk-campaigns-through-the-workspaces-own-account-w11). `scripts/whatsapp-campaign-smoke.ts` (144 checks) | deployed 27 Dec 2026 (`sha-9b80988`); not tried on the real Meta | — |
| **Email template and campaign drafts from an AI app (27 Dec 2026):** drafts only, a person publishes or launches; [mcp.md, version 2](mcp.md#version-2-27-dec-2026). `scripts/mcp-drafts-cleanup-smoke.ts` (196 checks) | locally tested | not released |
| Marketing communications (0021), journeys (0036), report rollups, campaign launch state (0136) | deployed | Aug–Oct 2026 |
| Phase A A4: nodemailer SMTP with TLS, unsubscribe, provider webhook tokens (0158), campaign per-recipient unique step (0159), quiet hours, suspension cut-offs (0160) | deployed | `c606f5e` |
| B16/B17 campaign save scope/atomicity, system-originated messages | deployed | `c606f5e` |
| P3-05 legacy approval change; legacy email launch refused when the new engine is on | deployed | `sha-7eafaae` |
| MF-02 wording | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |

## Pending

- Found 27 Dec 2026, not changed: saving a campaign doesn't check that its author can open the chosen view or list; where approval isn't required, a template that is still a draft can be sent.
- **Messaging Channels (round-2 wave 5, phases 1–3):** connector framework (registry, OAuth, encrypted credentials, per-install webhooks, sync engine v2) then provider adapters for WhatsApp BSPs/Meta, SMS (with DLT template/entity/header ids), replies and conversations inbox, sandbox sink (H3), outbound safety (S4), throughput (B2) — planned; WhatsApp part now Communications P4/P5 (round-2 plan §4, §8; audit MH-1, MH-2).
- MH-1 WhatsApp Business API two-way (template sync, send from lead/automations/journeys/campaigns, replies on timeline, 24-hour window, STOP opt-outs, receipts) (phase C). Built except sending from **journeys** through the workspace's own account: see [whatsapp](whatsapp.md).
- MH-2 SMS with DLT ids (MSG91/Gupshup/Kaleyra) (phase C).
- BE-6 a big campaign delays everyone's messages on the legacy path (≈ 50 messages/min platform-wide, first come first served); BE-14 large journeys never finish enrolling (fixed by batching? verify); BE-37 hot monthly message counter (audit §4.1, phase C/F).
- Phase A messaging minors (unverified): M-1 five unparseable stored phones stop an SMS/WhatsApp campaign for good; M-7 marketing exclusion windows compare against the UTC date — fixed by MF-01 (workspace time zone; production accepted (`05c5c97`, 22 Dec), 21 Dec); messaging I-7, I-8 "not done by design" (FIX-B).
- Legacy MarketingPreference topic semantics still need mapping to Communications purposes (B06 parity) (UI review).
- Return on spend measured to enrolment with "applied/enrolled" sent back to Google and Meta; publisher quality scorecard; student referral programme on points/payouts; per-rep email sequences (audit §7.3).
- UI: Marketing campaigns list search, actions, raw values (R2-U7) — superseded for email by WP-3O; legacy page remains.
- Old checklist (verified 22 Dec 2026): Module 8 had no unticked items; campaign centre and preflight done (#243, #247); influenced-opportunity analytics (#248), localisation/spam score (#246), WhatsApp/SMS depth (#244 = MH-1/MH-2) left — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md).

## Known issues / risks

- Two campaign engines coexist (legacy for SMS/WhatsApp, new for email); users may look in the wrong place (Marketing vs Communications).
- Fixed locally, 25 Dec 2026: a campaign whose launcher has left (account switched off, removed or gone) was skipped for ever or kept sending with their access, and five of them stopped every launch in the CRM. It is now paused and the admins are told; whoever resumes it carries it on. A journey at risk tells its creator once a week instead of every minute.

## Where the code is

`src/lib/server/{marketing-communications,marketing-journeys,marketing-cost,marketing-campaign-http,communications}.ts`, `src/app/dashboard/marketing/`, `src/app/dashboard/settings/messaging/frequency-limits/`, `src/components/marketing/`. Migrations 0021, 0036, 0136, 0158–0160, 0186.

## Older sources

`UI_UX_ROUND_2_PLAN.md` §3–§4 (Channels design), `phase-a/a4-messaging.md`, `final-review/messaging-phone.md`, `07_REPORTING_DASHBOARDS_PRD.md`, `communications-p3/LEDGER.md` (P3-05, P3-10), `ui-work-2026-12-16/PIECE-3-UI-AUDIT.md` (MF-01/02), `00_ROADMAP.md` phase 4.
