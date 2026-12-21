# Rewards: gamification, partner payouts and commission

## What it is

- **Gamification** (GAMIFICATION): points for CRM activity, leaderboards, badges/milestones, redemptions (My points, Leaderboard).
- **Partners and payouts** (PARTNERS, PAYOUTS; Payouts needs Partners): partner profiles and organisations, commission rules, append-only commission ledger, payout cycles, partner invoices (PDF), disputes, queues, holds, redemptions; a Payouts workspace in the main navigation (To approve, On hold, Disputes, Invoices, Redemptions); partner logins (forced password change, admin-set; per-workspace IP-allowlist switch).
- **Commission** calculated once per opportunity and partner; the `calculate_commission`, `award_points` and `evaluate_badges` automation steps.

## How it works

Migrations 0001–0011, 0013, 0034 (partner profile, commission rule, commission ledger, payout cycle, partner invoice, gamification points, badges, advanced settings, redemptions, partner org visibility, enhancements). `CommissionLedger` and `GamificationPointsLedger` are append-only (triggers; in the shared append-only list). Server `commission.ts`, `payouts.ts`, `payout-disputes.ts`, `partner-invoices.ts`, `gamification.ts`, `badges.ts`, `leaderboard.ts`.

## Owner decisions

- Phase A decision 14: commission repeats → once per opportunity and partner.
- Round 1 decision 32 (1 Oct 2026): a Payouts workspace in the main navigation; Settings keeps only the rules.
- Audit (8 Sep 2026, Q3): partner payout/commission must be launch-ready (still true as a differentiator; audit §7.4 lists partner commissions, payouts and invoices with disputes, and gamification, as selling points).
- Gamification PRD `[NEEDS INPUT]` answers (points → money conversion, commission trigger stage) were given in July 2026 during phase 1 build; not re-recorded here (see the archived PRD/prompt).

## Done

| Item | Status | Release |
|---|---|---|
| Gamification + partner payouts (migrations 0001–0011), redemptions, enhancements (0034) | deployed | Jul–Sep 2026 |
| Payouts workspace, payout tabs paged over every cycle | deployed | 5 Oct 2026 |
| Gamification redemption fix; commission once per deal and partner | deployed | `c606f5e` |

## Pending

- MH-17 partner lead registration (G6) with duplicate check, and partner performance (phase C/G) (audit §7.2; round-2 Q12).
- Student referral programme built on points and payouts (audit §7.3).
- Wording/acceptance for partner roles with real accounts (UX-10) (UI review).
- Old checklist (verified 22 Dec 2026): payout risk controls (#23), reconciliation (#24), gamification economy/analytics/governance (#25, #251–#253), Partner Portal 2.0 rest (#60–#79, mostly not built; partner self-service payouts #70 done) — verdicts in [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md), gaps in [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- Test cleanup on CommissionLedger needs the direct connection with `session_replication_role=replica` (append-only trigger).

## Where the code is

`src/lib/server/{commission,payouts,payout-disputes,partner-invoices,partners,partner-access,partner-change-requests,gamification,badges,leaderboard}.ts`, `src/app/dashboard/{payouts,leaderboard,my-points}/`, `src/components/payouts/`. Migrations 0001–0011, 0013, 0034.

## Older sources

`02_GAMIFICATION_PAYOUTS_PRD.md`, `04_PHASE1_GAMIFICATION_PAYOUTS_PROMPT.md`, `00_ROADMAP.md`, `phase-a/work-log/reports/FIX-cases-points-report.md`, `LEADSQUARED_GAP_CHECKLIST.md` (Gamification & Payouts, Module 13).
