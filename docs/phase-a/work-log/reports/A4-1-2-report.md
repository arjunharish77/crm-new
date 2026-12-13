# A4-1 and A4-2 report

Status: DONE_WITH_CONCERNS (concerns below are notes, nothing blocking)

## A4-1 (outbox lease, lease-guarded write-back, timeout)
Files:
- src/lib/server/communications.ts: per-message claim time and lease from `new Date()`; SENT and FAILED/RETRY write-backs now `queryOne ... where status='SENDING' and "leaseExpiresAt" = $n::timestamptz`; no row -> `LEASE_LOST`, no delivery event; `{{outboxId}}` token in `replacePayloadTokens`; lease-constant comment updated.
- tests/communications-outbox-lease.test.ts (new, 5 tests; guard mock extended with `resolveSafeOutboundDestination`).
- tests/communications.test.ts: the brief's three mock edits, plus the same edit to a fourth test the brief didn't list (the phone-format HTTP connector test, which also consumed the old `query` write-back).
Timeout: already satisfied by `safeOutboundFetch` (30 s, 1 MiB cap, abort signal). Not re-wrapped, and the brief's 15 s constant was not added. The brief's `init.signal instanceof AbortSignal` test passes unchanged because safe-fetch passes the signal to fetch.

## A4-2 (SMTP guard)
Files:
- src/lib/server/outbound-request-guard.ts: `ALLOWED_SMTP_PORTS`, `assertSafeSmtpDestination` (brief verbatim, plus stripping `[..]` around an IPv6 literal). Reuses `isBlockedIp` / `BLOCKED_HOSTNAMES`, so the IPv6 global-unicast allowlist applies; every resolved address is checked.
- tests/outbound-request-guard.test.ts: brief's block plus 3 extra (fe80/fc00/::ffff:127.0.0.1/[::1], one bad address among several, internal IPv6 from DNS).
- Wiring (to cover "refused at save and at send"): in communications.ts, `upsertCommunicationProviderForTenant` calls the guard for SMTP when a host is set (an empty host is still saveable, as before; it fails at send with SMTP_HOST_REQUIRED); `sendSmtpEmail` calls it right before connecting and connects to the checked address (`net.connect(port, address)`, `tls.connect({host: address, servername})`).
- tests/communications-smtp-guard.test.ts (new, 11 tests, real guard, DNS and socket mocked): refuses to save 127.0.0.1/169.254.169.254/10.x/port 5432 and a host resolving to 172.18.x; saves a public host; at send, a host that now resolves to 169.254.169.254, a loopback literal and port 6379 never reach `net.connect`; the connection goes to the vetted address.

## Findings
1. Two workers can't both send, and an expired lease can't overwrite a newer outcome. Unit tests prove the SQL shape and the LEASE_LOST path. Real local Postgres check (scratch script, run once, cleaned up, kept at scratchpad/sdd-phase-a/reports/a41-lease-check.ts, not in the repo): two concurrent `processCommunicationOutbox` calls on one message -> exactly 1 provider call, row SENT, `ref` = outbox id. Lease-expiry takeover: run 1 is mid-send, its lease is expired, run 2 takes over and records a retry; run 1 returns `LEASE_LOST` and the row keeps run 2's QUEUED outcome.
2. SMTP host resolving to private, loopback or metadata addresses is refused at save and at send (tests above).

## Gates
- tsc --noEmit --incremental false: clean (after each task and at the end).
- eslint on changed files: clean; `npm run lint:crm`: clean.
- Targeted tests: lease + communications 46/46; guard 86/86; smtp-guard + provider-secrets 15/15.
- Full `npx vitest run`: 280 files / 3,513 tests pass (baseline 278 / 3,477).
- Smokes, run one at a time, none left running: campaign-drafts (7), my-call-campaigns (7), module-health (18; it inserts SMTP rows directly), system-activity (27), demo-seed (55). The worker only selects QUEUED/SENDING rows, so demo SENT/SUPPRESSED history is ignored. No dedicated communication/outbox smoke exists.

## Deviations and notes for the owner
- No 15 s timeout added (reconciled with the existing 30 s safe-fetch one).
- Save and send wiring in A4-2 goes slightly beyond "nobody calls it yet". A4-3 replaces the socket code with nodemailer. It should keep `assertSafeSmtpDestination` and connect to `destination.address` with `servername`.
- Behaviour change: a stored SMTP connector on a port outside 25/465/587/2525 or a non-public host now fails at send, retries 5 times, then FAILED. Saving such a connector is rejected with a clear message.
- The save-time check does a DNS lookup, so an unresolvable host is rejected at save.
- Concern: the lease equality guard relies on ms-precision ISO strings (as the brief notes); the real-DB run confirmed it matches.

Commits created: none (owner commits at the end)
