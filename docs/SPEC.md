# Helios Platform — Architecture & Milestone 1 Spec

Source of truth: this file. (Mirrors the "Helios Platform — Architecture & Milestone 1 Spec" doc, 28 Nov 2026.) Update this file when decisions change.

## Purpose and positioning

Helios competes on two things managers actually feel: **time and accuracy**. Fund administration today is often a process run by a junior; Helios is senior-led administration where accuracy and speed come from the system, not from someone's diligence.

- **Accuracy:** errors are hard to make, not just caught later. Nothing posts unless it balances, ties out and has been checked by a second person.
- **Time:** a senior administrator does in an hour what a junior took a week to do, because documents are generated from the ledger and only exceptions need judgement.

Built first as the engine behind Helios's own administration service, not as software for sale. It must eventually hold Luna (a single-trust HNW feeder) as a simple case of the same model.

## Design principles

Every feature must remove time or remove a way to make an error. If it does neither, it waits.

**Accuracy — make errors hard to make**

1. **Nothing posts unless it balances.** Every journal is validated before it is written and posted all-or-nothing in one database transaction.
2. **Tie out to external sources automatically:** bank, underlying fund statements, and Xero or the GL.
3. **Maker-checker on anything that moves money or reaches an investor**, enforced in code.
4. **Locked periods and an append-only ledger.** Corrections are reversing entries with a reason, never edits.
5. **Every investor-facing number traces to source** (drill-down from document to journal lines).

**Time — a senior person, not a process**

1. **Generate, don't assemble.** Notices, statements and tax summaries render from the ledger.
2. **Exception-led work.** The system completes the routine and queues only what needs judgement.
3. **Quarter-end is a checklist the system mostly completes**, each step ticking off when its control passes.
4. **Service levels are measured by the system:** GP sign-off to notice issued, quarter-end to statements, restatements (target zero).

## Milestone 1 scope

Done when one test fund with an LP and two trusts completes a capital call, a distribution and a quarter-end, with every control enforced and the quarter-end inside a deadline you would put in a client agreement.

| In scope | Out of scope (later) |
| --- | --- |
| Fund, vehicles (LP, trusts), investors, commitments, positions | Investor portal |
| Double-entry ledger per vehicle, chart of accounts, period lock, audit log | Multi-client (multi-tenant) operation |
| Fund Events: calls and distributions split across vehicles by the GP | Waterfall and carry calculation |
| Allocation engine and investor lines (ported from the Airtable prototype) | Management fee engine (fees entered as amounts) |
| Quarter-end: valuations and P&L, allocate to positions, capital statements | Equalisation, transfers, excuse rights |
| Maker-checker, reconciliations, drill-down to source | AMIT / AMMA and ESVCLP tax statements |
| Notice and statement generation as PDF | Email sending, Xero sync (manual export acceptable) |
| Plain internal admin interface | Luna migration |

## Architecture overview

One Postgres database is the book of record; engines propose results, controls check them, and only checked results post to the ledger that every document is generated from.

```
Inputs (admin UI: Fund Events, approvals, P&L, valuations; imports: bank, underlying statements)
   -> Engines (call allocation, distribution allocation, quarter-end close: propose, validate, post)
   -> Controls (maker-checker, reconciliations, close checklist, period lock)
   -> Postgres core (registry; ledger per vehicle; all-or-nothing posting; append-only audit; derived balances)
   -> Outputs (notices and statements from the ledger, immutable once issued; drill-down; later Xero, portal, tax)
```

Stack for Milestone 1: managed Postgres in an Australian region, one application service for engines and admin interface, PDF generation from ledger data, file storage for issued documents. No Airtable in the path.

## Data model

| Entity | Purpose | Key fields |
| --- | --- | --- |
| Client | GP / manager Helios administers | name, ABN, service levels |
| Fund | Fund programme investors commit to | client, vintage, currency, fee and carry terms (stored, not yet calculated) |
| Vehicle | Legal entity of the fund: LP, VCLP, ESVCLP, unit trust | fund, type, accounting basis (capital account or units), tax regime, bank account |
| Investor | Investor group | name, type, relationship owner |
| Investor entity | Legal entity that invests | investor, KYC status, tax residency, banking (verified) |
| Commitment | Fixed dollar promise to the fund | investor entity, fund, amount, currency, close date, side-letter terms |
| Position | Commitment × vehicle; where called capital sits | commitment, vehicle, units (trusts only) |
| Fund Event | Call or distribution at fund level; one approval, one notice per investor | fund, type, dates, status, preparer, approver |
| Event component | One vehicle's share of a Fund Event, split by purpose | Fund Event, vehicle, amounts by purpose |
| Investor line | One investor's share of one component | component, position, amount, before-balances |
| Journal | Balanced set of ledger lines posted together | vehicle, date, period, source, preparer, approver |
| Journal line | One debit or credit | journal, account, amount, position (for capital accounts) |
| Period | Accounting period per vehicle | vehicle, dates, status (open, closing, locked) |
| Document | Generated notice or statement, immutable once issued | type, recipient, source, file, hash |
| Audit event | Append-only record of every change and approval | who, when, what, before, after |

Undrawn exists only on the commitment (commitment minus net called across all positions). Balances are sums of posted journal lines, never editable numbers.

## Ledger design

Each vehicle has its own double-entry ledger; each investor's capital account is a sub-ledger of that vehicle's equity.

| Group | Accounts |
| --- | --- |
| Assets | Cash at bank, Capital call receivable, Investments at cost, Unrealised gain/(loss) on investments, Other receivables |
| Liabilities | Distributions payable, Accrued expenses, Management fee payable |
| Equity (by position) | Contributed capital, Distributions — return of capital, Distributions — income/gains, Allocated income, Allocated expenses, Allocated realised gain/(loss), Allocated unrealised gain/(loss) |
| Income and expenses | Interest income, Other income, Management fees, Fund expenses, Realised gain/(loss), Unrealised gain/(loss) movement |

Recallable return of capital is booked to its own equity account (3110, "Distributions – return of capital (recallable)") so undrawn can add it back straight from the ledger — confirmed by Ben, 29 Nov 2026.

Posting rules: debits = credits to the cent; valid accounts; open period; approver ≠ preparer for investor-affecting journals; one transaction; equity lines carry a position; posted journals immutable (reverse + replace with reason).

Periods: open, closing (quarter-end journals only), locked (all checks passed). Reopen needs a second approver + audit entry.

| Event | Debit | Credit |
| --- | --- | --- |
| Call issued | Capital call receivable | Contributed capital (per position) |
| Call cash received | Cash at bank | Capital call receivable |
| Distribution declared | Distributions (per position, by type) | Distributions payable |
| Distribution paid | Distributions payable | Cash at bank |
| Valuation uplift | Unrealised gain on investments | Unrealised gain/(loss) movement |
| Quarter-end allocation | P&L accounts (closed out) | Allocated accounts (per position) |

## Engines

Each computes a proposed result, validates it, then posts it as journals in one transaction. Engines are pure functions over ledger state.

1. **Capital call allocation** — GP sets each vehicle's amount and purpose split per call; every active, approved commitment participates pro rata to commitment; cent rounding with residual to largest allocation (flagged); blocks any over-draw across all vehicles; outputs lines, positions, call journals.
   Calls credit contributed capital whatever the purpose; fees and expenses are expensed when incurred (confirmed 29 Nov 2026).
2. **Distribution allocation** — split by each investor's net contributed capital in that vehicle; recallable increases undrawn; outputs lines and distribution journals.
3. **Quarter-end close** — allocate each P&L category to positions by net contributed capital in the vehicle at period end (decided 29 Nov 2026); outputs valuation and allocation journals, capital statements (quarter, financial year to date from 1 July, since inception; decided 29 Nov 2026), locked period.

## Controls catalogue

| Control | When | Enforced by | Evidence |
| --- | --- | --- | --- |
| Journal balances to the cent | Every posting | DB constraint + engine | Journal record |
| All-or-nothing posting | Every posting | Single transaction | Journal record |
| Maker-checker | Fund Events, manual journals, lock, reopen | Approver ≠ preparer | Audit event |
| Component purposes sum to total | Before approval | Validation | Check result |
| No over-drawn commitment | Before call posting | Engine | Allocation check |
| Lines reconcile to components | Before posting | Engine | Allocation check |
| Position capital = vehicle equity | Every posting, quarter-end | Reconciliation job | Reconciliation record |
| Bank tie-out | Quarter-end | Statement import vs cash | Reconciliation record |
| Underlying statement tie-out | Quarter-end | Valuation vs investments | Reconciliation record |
| Lock only when all checks pass | Quarter-end | Close checklist | Close record |
| Issued documents immutable | On issue | File + hash | Document record |
| Figures trace to journals | Always | Drill-down | Document record |
| Verified banking before payment | Distribution payment | Verified flag + second approver for changes | Audit event |

## Milestone 1 acceptance test

See `tests/acceptance/m1-scenario.yaml` for the machine-readable version (amounts in cents).

- Set-up: Test Fund I, $80m commitments, vehicles LP / Trust A / Trust B; Investors A–E commit $12m, $25m, $20m, $15m, $8m.
- Step 1: call $9,333,333.33 (LP $5m: 4.8m investment + 0.2m fee; Trust A $3,333,333.33 investment; Trust B $1m expenses) → 15 lines, 15 positions, 5 notices, Investor A undrawn $10,600,000.00.
- Step 2: Trust A distributes $1m return of capital, $500k recallable → A 150,000 · B 312,500 · C 250,000 · D 187,500 · E 100,000; Investor A undrawn $10,675,000.00.
- Step 3: quarter-end — position capital = vehicle equity; tie-outs pass; period locks only after all checks.
- Step 4: break every control (self-approval, unbalanced journal, over-call, edit posted journal, post to locked period, statement with failed tie-out, payment to unverified bank) → each refused with reason + audit entry.
- Service levels recorded automatically.

## What carries across

| From | Carries across | Stays behind |
| --- | --- | --- |
| Helios Airtable prototype | Fund Event → components → positions → lines model; call-by-call split; allocation and validation rules; test figures | Formula balances, non-transactional writes, legacy Commitment → Fund Entity link, NAV Lines proportion logic |
| Luna FundTable | Maker-checker and processing-request pattern; notice / email-draft / sent-confirmation workflow; portal publication controls; test-fund isolation; transfers; catch-up rounds | Unit-price-per-call mechanics (return later as the trust unit register) |

## Build plan

1. Foundations: repo, Postgres, schema, audit log, acceptance scenario as failing tests.
2. Ledger: accounts, journals, posting rules, periods, reversals — proven by tests first.
3. Registry: clients, funds, vehicles, investors, commitments, positions, maker-checker.
4. Call engine: port the Airtable line generator; call journals; notices.
5. Distribution engine: allocation by vehicle capital, recallable, payment journals.
6. Quarter-end: call receipts, P&L/valuation entry, allocation by capital at period end, statements, close checklist and lock.
7. Admin interface: minimum screens to run the scenario by hand (server-rendered; local test sign-in only until real sign-in is built before hosting).
8. Run the acceptance test end to end, incl. Step 4; record service levels. (Milestone 1 complete: refused actions recorded in `control_refusal`; service levels on each fund page.)

After Milestone 1: Xero sync vs own GL, fee and waterfall engines, unit register, transfers and equalisation, Luna migration, portal.

## Open decisions

| Decision | Options | Leaning | Needed by |
| --- | --- | --- | --- |
| Language and framework | **Decided 28 Nov 2026: TypeScript** | — | Step 1 |
| Hosting and data residency | **Decided 28 Nov 2026: PostgreSQL in Sydney**; managed provider still to choose | Managed services only | Provider before first deployment |
| Books of record | Full GL in Helios, or Xero GL + Helios sub-ledger | Full GL in Helios, Xero sync optional | After M1 |
| Quarter-end allocation basis | **Decided 29 Nov 2026: net contributed capital in the vehicle at period end** (closed-ended, first-close treatment; equalisation in M2) | — | Step 6 |
| Trust vehicles | Units from start, or capital accounts first | Capital accounts first; unit register before Luna | Step 3 |
