# Helios Platform — standing rules for Claude Code

Helios is a senior-led fund administration service. This platform is its engine. We compete on **accuracy and time**: errors must be structurally hard to make, and routine work must be generated, not assembled.

Read `docs/SPEC.md` before starting any task. The acceptance scenario in `tests/acceptance/m1-scenario.yaml` is the definition of done for Milestone 1.

## Non-negotiable rules

1. **Money is integer cents.** Never use floating point for amounts. Store and compute in cents (`bigint`); format only at the edge.
2. **Journals balance or they don't post.** Debits = credits to the cent, every line names a valid account, the period is open.
3. **Posting is all-or-nothing.** One database transaction per journal set. No partial calls, distributions or allocations — ever.
4. **The ledger is append-only.** Never UPDATE or DELETE posted journals or journal lines. Corrections are a reversing journal plus a replacement, linked to the original with a reason.
5. **Balances are derived, never typed.** Every balance (drawn, undrawn, capital account, cash) is a sum of posted lines. No editable balance columns.
6. **Maker-checker in code.** Anything that moves money or reaches an investor needs an approver who is not the preparer. Enforce it in the domain layer and in tests.
7. **Locked periods are locked.** No posting into a locked period. Reopening needs a second approver and an audit entry.
8. **Every change is audited.** Who, when, what, before, after — append-only.
9. **Engines are pure.** Allocation and close engines take ledger state + inputs and return a proposed result. Validation runs on the proposal. Only a validated proposal is posted.
10. **Rounding is explicit.** Allocate in cents; put any residual on the largest allocation and flag the line. Totals must reconcile exactly.

## Domain rules (decided by Ben)

- A **commitment** is a fixed dollar amount to the **fund**, not to a vehicle.
- The GP decides the split across **vehicles** (LP, trusts) **call by call**. Every active, approved commitment participates in every vehicle component pro rata to commitment.
- A **position** = commitment × vehicle. It records where called capital actually sits. Undrawn exists only on the commitment: commitment − net called across all positions (+ recallable distributions).
- **Distributions** from a vehicle are allocated by each investor's net contributed capital **in that vehicle**, not by commitment.
- Equalisation for late closers (later milestone) must be per vehicle.

## How we work

- **Tests first.** Each build step starts by making the relevant part of the acceptance scenario a failing test.
- **Small changes.** One build step per pull request. Ben reviews the financial logic; explain journals and allocations in plain language in the PR description.
- **Ask, don't guess, on accounting treatment.** If a rule isn't in `docs/SPEC.md` or this file, stop and ask Ben.
- **No real investor data** in the repo, fixtures, logs or screenshots. Test data only.
- **Australian conventions:** AUD, en-AU dates (DD/MM/YYYY in documents), Australia/Sydney time zone; hosting and data in an Australian region.

## Decided

- **Language:** TypeScript throughout (decided by Ben, 28 Nov 2026).
- **Recallable distributions:** the recallable part of a return of capital is booked to its own equity account, "Distributions – return of capital (recallable)" (role `distributions_roc_recallable`); undrawn adds it back from the ledger (confirmed by Ben, 29 Nov 2026).
- **Capital calls credit contributed capital whatever the purpose** (investment, fees, expenses); fees and expenses are expensed when incurred and allocated at quarter-end (confirmed by Ben, 29 Nov 2026).
- **No call notice without payment instructions:** notices are refused if any vehicle in the call lacks bank details (confirmed by Ben, 29 Nov 2026).
- **Registry maker-checker:** every create or change to clients, funds, vehicles, accounts, investors, investor entities and commitments goes through an approved change request (`src/registry/changes.ts`); the database refuses registry writes made any other way.
- **Quarter-end allocation basis:** each P&L category is allocated to positions by net contributed capital in that vehicle at period end. Closed-ended funds treat every investor as if they came in at first close, so there is no time-weighting; late closers are handled by equalisation (Milestone 2) (confirmed by Ben, 29 Nov 2026).
- **Exclusions and excusals deferred to Milestone 2:** rare in practice; the allocation engine already takes an explicit participants list so they can narrow it later without a rebuild (confirmed by Ben, 29 Nov 2026).
- **Periods lock only through an approved close:** prepared by one person, approved by another, and only if every close check passes; the database refuses any other lock.
- **Financial year:** 1 July to 30 June; capital statements show the quarter, financial year to date and since inception (decided by Ben, 29 Nov 2026).
- **Nil or negative capital accounts are allowed without a warning** at close or on statements (decided by Ben, 29 Nov 2026).
- **Admin interface (Milestone 1):** plain server-rendered pages (Hono) over the same domain functions the tests use; no business logic in the web layer (decided by Ben, 29 Nov 2026).
- **Sign-in (Milestone 1):** local test users only, no passwords; the server refuses production, listens on 127.0.0.1 and only connects to a local database. Real sign-in must be built before anything is hosted (decided by Ben, 29 Nov 2026).
- **Manual journals, reversals and reopening wait for a second person:** prepared as a ledger request, approved later by someone else, carried out in the same transaction as the approval (`src/ledger/requests.ts`).
- **Approve what you see:** every approval happens on a review page showing everything being approved (registry changes with on-file vs proposed values, full journal lines, every payee's bank account); the work queue only links to it. A bank verification is pinned to the account on file when requested and is refused if the details change before approval. A payment is approved against a fingerprint of the payees, amounts and accounts the approver saw, and the account each payee was paid to is recorded permanently (`payment_payee`) (decided by Ben, 30 Nov 2026).
- **Refused actions are recorded:** every refusal by a control is written to `control_refusal` (who, which action, when, the reason shown) after the rollback, so it survives. Domain entry points run inside `withActor` or `logRefusals` (`src/db/actor.ts`); new ones must too.
- **Service levels are measured from the system's own records** (`src/reporting/service-levels.ts`): approval → notices issued; period end (midnight Sydney after the last day) → every vehicle locked → statements issued; restatements = closed and locked periods later reopened (target 0) (confirmed by Ben, 29 Nov 2026).
- **Quarter-end deadline:** capital statements issued within 30 calendar days of the quarter-end date, by the end of that day Sydney time (31/12 → 30/01); shown as met / due / overdue / missed on each fund page (decided by Ben, 29 Nov 2026).
- **Management fees (Milestone 2, spec in `docs/SPEC-M2-FEES.md`):** quarterly in advance; on commitments during the investment period, then on invested capital (cost of investments held; sales and write-offs are disposals at cost); 2% default, rate set per fund and changeable after the investment period; plus GST with a reduced input tax credit (75% default, per fund); the fee run books the fee as owed to the manager and does not call it: the manager is paid from vehicle cash however funded (a call with a management fee amount, which counts against commitment, or investment proceeds); split across vehicles, with a default fee vehicle (usually the LP) when nothing has been invested yet. Every investor pays the same rate in the fund: fee discounts are paid by the manager outside the fund. Fee offsets: a percentage per fund and fee type of fees the manager receives from portfolio companies reduces the next fee of the vehicle holding the investment, before GST; any excess carries forward on that vehicle; offset percentages default to 100%; gross fees and offsets are shown separately; unused carry-forward is payable by the manager to the fund at wind-up (decided by Ben, 30 Nov 2026).
- **The manager and paying fees (decided by Ben, 1 Dec 2026):** the manager is registry data (one manager can manage several funds; each fund names its manager); its bank details follow the investor rules (a change clears verification; verification is pinned to the account checked). A manager payment covers one or more approved fee runs; each vehicle pays the full amount it owes from its own cash, approved as reviewed to the verified account, which is recorded; the review warns (does not refuse) if a vehicle is short of cash. Only the latest fee run can be reversed, with a reason and a second person; reversal posts the mirror journals and releases the quarter and its offsets; anything already paid for that quarter is netted against the re-run, and any excess shows as owed back by the manager. The RITC refund is a manual journal for now.
- **Equalisation (Milestone 2, spec in `docs/SPEC-M2-EQUALISATION.md`, agreed):** the GP decides at each closing whether a late closer's catch-up is returned to earlier investors or kept by the fund; equalisation interest is paid to earlier investors (not fund income) at a rate typed per closing; a catch-up management fee on the late closer's commitment since first close (including the joining quarter) is paid from the fund as a fund expense owed to the manager, without interest; the catch-up takes on each late closer's share of every vehicle's history (contributions and distributions by type) at commitment ÷ commitments before the closing where kept, or ÷ commitments after the closing where returned, in which case exactly that share is transferred from the earlier investors ("transfer of history"); calls are refused while a late closer awaits equalisation; and every closing does a full capital account true-up of all prior results, so capital accounts are in proportion (decided by Ben, 1 Dec 2026).
- **Database:** PostgreSQL, hosted in Sydney (AWS ap-southeast-2 region or equivalent); data stays in Australia (decided by Ben, 28 Nov 2026). Managed provider to be chosen before first deployment; local development uses Postgres in Docker.

## Open decisions (see docs/SPEC.md)

Managed Postgres provider, books of record (own GL vs Xero), trust vehicles units vs capital accounts. Do not lock these in without Ben's confirmation.
