# Milestone 2, part 2 — Equalisation for late closers

Status: **agreed** (1 Dec 2026). The worked example is `tests/acceptance/m2-equalisation-scenario.yaml`.

## What it does
When an investor commits at a later closing, Helios brings them level with everyone else, as if they had committed at first close:
- the same percentage of commitment drawn;
- the same undrawn percentage;
- capital in proportion, in every vehicle.

The late closer pays interest for coming in late, and a catch-up management fee. All prior results are re-shared (a full capital account true-up), so everyone's capital account is in proportion, exactly as if the late closer had been in from first close.

## Decided by Ben (1 Dec 2026)
- **Catch-up money:** the GP decides at each closing. Either it is **returned to earlier investors**, or it is **kept by the fund**. Either way everyone ends up equal: kept, everyone has drawn the same percentage and the fund holds extra cash, so later calls are smaller; returned, everyone is equal at a lower percentage.
- **Equalisation interest** is paid to the **earlier investors**. It is not income of the fund.
- **The interest rate is typed in per closing.**
- **Catch-up management fee:** the fees on the late closer's commitment since first close (including the quarter they join), owed to the manager, with no interest. It is **paid from the fund and is a fund expense**. With the true-up, the net effect is that the late closer bears exactly their catch-up fee, and earlier investors' total fees are unchanged. Ben's reasoning: past fees are re-shared pro rata to include the late closer, and the catch-up fee is shared pro rata too.
- **Full capital account true-up:** at each closing, all prior income, expenses, gains and losses are re-shared so that capital accounts are in proportion.
- **Replay** is the catch-up method; interest and the recallable treatment are as below (all confirmed).

## How a closing works (*proposed* where marked)
1. **The closing:** new commitments are approved in the registry as now, with their close date. A closing then brings them level, prepared by one person and approved by another.
2. **Catch-up, vehicle by vehicle ("replay").** The late closer is treated as if they had taken part in everything since first close:
   - they contribute **their share of every prior call**;
   - they receive **their share of every prior distribution**, both returns of capital (keeping track of the recallable part) and income;
   - their share is their commitment ÷ the commitments before the closing.

   Settled in cash, they pay the net amount. Their drawn and undrawn percentages then match everyone else's exactly.
3. **True-up of prior results, per vehicle.**
   - Every allocated result account (allocated income, expenses, realised and unrealised gains) is re-shared so each investor's balance is their share of the total by commitment, which after the catch-up equals their share of capital in that vehicle.
   - It's posted as one balanced journal on the catch-up date, in the open period. Locked periods are never touched.
   - Results not yet allocated (the current quarter) are allocated at quarter-end by capital, which now includes the late closer.
   - The adjustment shows as **"Equalisation adjustment"** on capital statements.
4. **Equalisation interest:**
   - simple interest, actual days ÷ 365;
   - on each prior call from its due date, less each prior distribution from its payment date, up to the catch-up due date;
   - at the rate typed for the closing, rounded half-up;
   - paid **in addition to** the commitment, so it doesn't reduce undrawn;
   - passed to earlier investors pro rata to their commitments.
5. **The GP's choice per vehicle:** **return** the net catch-up to earlier investors as a **recallable return of capital**, pro rata to their capital in that vehicle; or **keep** it in the fund.
   - **Catch-up fee:** the late closer's commitment × the rate in force for each past fee quarter since first close, including the quarter they join, plus GST and the RITC as for fees. It's booked on the catch-up date in the vehicles, split as a fee run would split it: Dr management fees, Dr non-recoverable GST, Dr GST receivable, Cr management fee payable. It's paid to the manager with the existing manager payment controls. From the next quarter the late closer is in the normal fee run.
6. **Each vehicle is equalised separately** (CLAUDE.md: equalisation must be per vehicle).

## Journals, in plain language (per vehicle)
- **Catch-up contribution (the late closer):** Dr call receivable, Cr contributed capital (their share of prior calls).
- **Catch-up distributions (the late closer):** Dr distributions – return of capital, the recallable part and income (each to its own account), Cr distributions payable. This is netted in the same settlement.
- **True-up:** per allocated result account, Dr/Cr between investors' positions so each balance is their commitment share. It's zero-sum per account, with no cash.
- **Interest:** Dr cash, Cr equalisation interest payable (a liability). Then, when paid to earlier investors: Dr payable, Cr cash. No income, no capital.
- **If returned to earlier investors:** Dr distributions – return of capital (recallable), Cr distributions payable, then paid as now (reviewed, approved, verified accounts).

## Controls
- **Maker-checker:** the closing is prepared by one person and approved by another; it is a pure engine with a validated proposal, posted in one transaction.
- **The review page shows everything being approved:** per vehicle, the late closer's share of each prior call and return, the interest calculation, the catch-up fee, and the GP's return-or-keep choice with each earlier investor's amount.
- **Checks before posting:** after the closing, every investor's drawn and undrawn percentages match, and their capital and every allocated result account are in proportion in every vehicle, to the cent apart from flagged rounding.
- **Payments:** interest and returns paid to earlier investors use the existing payment controls.

## Decisions log (Ben, 1 Dec 2026)
- Replay catch-up per vehicle, including income distributions so capital accounts end equal.
- Interest: simple, days ÷ 365, paid on top of the commitment, to earlier investors pro rata.
- Returned catch-up is a recallable return of capital.
- The catch-up fee includes the joining quarter, is paid from the fund as a fund expense, and has no interest.
- **Full capital account true-up** of all prior results at each closing.

## Not in this part
- Exclusions and excusals.
- Transfers.
- Carried interest and the waterfall.
