# Rewards: gamification, partner payouts and commission

## What it is

- **Gamification** (GAMIFICATION): points for CRM activity, leaderboards, badges/milestones, redemptions (My points, Leaderboard).
- **Partners and payouts** (PARTNERS, PAYOUTS; Payouts needs Partners): partner profiles and organisations, commission rules, append-only commission ledger, payout cycles, partner invoices (PDF), disputes, queues, holds, redemptions; a Payouts workspace in the main navigation (To approve, On hold, Disputes, Invoices, Redemptions); partner logins (forced password change, admin-set; per-workspace IP-allowlist switch).
- **Commission** calculated once per opportunity and partner; the `calculate_commission`, `award_points` and `evaluate_badges` automation steps.

## How it works

Migrations 0001–0011, 0013, 0034 (partner profile, commission rule, commission ledger, payout cycle, partner invoice, gamification points, badges, advanced settings, redemptions, partner org visibility, enhancements). `CommissionLedger` and `GamificationPointsLedger` are append-only (triggers; in the shared append-only list). Points above "Manager review above" wait in `GamificationPointsReview` (0215); a yes writes the normal ledger row, with the review's id as its own id. Server `commission.ts`, `payouts.ts`, `payout-disputes.ts`, `partner-invoices.ts`, `gamification.ts`, `badges.ts`, `leaderboard.ts`.

## Owner decisions

- Phase A decision 14: commission repeats → once per opportunity and partner.
- Round 1 decision 32 (1 Oct 2026): a Payouts workspace in the main navigation; Settings keeps only the rules.
- Audit (8 Sep 2026, Q3): partner payout/commission must be launch-ready (still true as a differentiator; audit §7.4 lists partner commissions, payouts and invoices with disputes, and gamification, as selling points).
- Gamification PRD `[NEEDS INPUT]` answers (points → money conversion, commission trigger stage) were given in July 2026 during phase 1 build; not re-recorded here (see the archived PRD/prompt).

- 27 Dec 2026: "Levels and Leaderboard settings: make them work. Points above the review limit: send them to a manager to approve, instead of skipping them. Voucher code: show it to the person who redeemed it."
- 27 Dec 2026: what was already typed under "Mark fulfilled" also becomes visible to the person who redeemed, private notes included: "voucher codes are fine".
- 27 Dec 2026, safe readings made while building (the owner can change them): a level counts all `EARNED` points ever, so spending, refunds and changes by hand don't move it; "Scope" and "Include partners" became one choice, and saved settings that contradict each other show staff only; the ranking still takes off points spent in the period, as before; a manager's yes isn't cut by the daily cap and doesn't use it up.

## Done

| Item | Status | Release |
|---|---|---|
| **Points and badges from targets (27 Dec 2026):** points at steps of a target, taken back while its period runs if the number drops, redeemable once the week or month has ended; the leaderboard can rank by the share of a target reached — [reports-analytics](reports-analytics.md#pending) | locally tested | not released |
| **A badge with a time window is given once per window (27 Dec 2026)**, not again at every event inside it. Badges already given stay. `src/lib/server/badges.ts` | locally tested | not released |
| Levels on My points and the leaderboard; the leaderboard settings obeyed on the server (who is ranked, first period, hidden partner names never leave it); one control for who is ranked (27 Dec 2026) | committed 27 Dec 2026 (`964fea9`), not deployed | — |
| Points above the review limit wait in Approvals for an admin or anyone above the person in the reporting line; yes or no with a note, audit log, notifications; `GamificationPointsReview` (0215) (27 Dec 2026) | committed 27 Dec 2026 (`964fea9`), not deployed | — |
| Voucher code shown to the person who redeemed, with a copy button (27 Dec 2026) | committed 27 Dec 2026 (`964fea9`), not deployed | — |
| Gamification + partner payouts (migrations 0001–0011), redemptions, enhancements (0034) | deployed | Jul–Sep 2026 |
| Payouts workspace, payout tabs paged over every cycle | deployed | 5 Oct 2026 |
| Gamification redemption fix; commission once per deal and partner | deployed | `c606f5e` |

## Pending

- MH-17 partner lead registration (G6) with duplicate check, and partner performance (phase C/G) (audit §7.2; round-2 Q12).
- Student referral programme built on points and payouts (audit §7.3).
- Wording/acceptance for partner roles with real accounts (UX-10) (UI review).
- Old checklist (verified 22 Dec 2026): payout risk controls (#23), reconciliation (#24), gamification economy and governance (#25, #252, #253), Partner Portal 2.0 rest (#60–#79, mostly not built; partner self-service payouts #70 done) — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- Points skipped by the review limit before 0215 aren't recovered; the audit log has them as SKIP, reason REQUIRES_MANAGER_REVIEW.
- A badge isn't worked out again when points are approved: they count at the person's next event.
- A refund for a declined reward counts toward that day's daily cap (older behaviour, unchanged).
- Test cleanup on CommissionLedger needs the direct connection with `session_replication_role=replica` (append-only trigger).

## Where the code is

`src/lib/server/{commission,payouts,payout-disputes,partner-invoices,partners,partner-access,partner-change-requests,gamification,badges,gamification-reviews,leaderboard}.ts`, `src/lib/gamification.ts` (what levels and the leaderboard settings mean, used by server and screens), `src/lib/server/approval-inbox.ts` (Points), `src/app/dashboard/{payouts,leaderboard,my-points}/`, `src/components/payouts/`. Migrations 0001–0011, 0013, 0034, 0215. Tests `tests/{gamification*,leaderboard,approval-inbox}.test.ts`; database smoke `scripts/gamification-smoke.ts`.

## Older sources

`02_GAMIFICATION_PAYOUTS_PRD.md`, `04_PHASE1_GAMIFICATION_PAYOUTS_PROMPT.md`, `00_ROADMAP.md`, `phase-a/work-log/reports/FIX-cases-points-report.md`, `LEADSQUARED_GAP_CHECKLIST.md` (Gamification & Payouts, Module 13).
