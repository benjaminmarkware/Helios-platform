# Milestone 2, part 2 — Equalisation for late closers

Status: **draft for Ben's review** (1 Dec 2026). Nothing is built until this is confirmed. The worked example is `tests/acceptance/m2-equalisation-scenario.yaml`.

## What it does
When an investor commits at a later closing, Helios brings them level with everyone else, as if they had committed at first close:
- the same percentage of commitment drawn;
- the same undrawn percentage;
- capital in proportion, in every vehicle.

The late closer pays interest for coming in late, and a catch-up management fee.

## Decided by Ben (1 Dec 2026)
- **Catch-up money:** the GP decides at each closing. Either it is **returned to earlier investors**, or it is **kept by the fund**. Either way everyone ends up equal: kept, everyone has drawn the same percentage and the fund holds extra cash, so later calls are smaller; returned, everyone is equal at a lower percentage.
- **Equalisation interest** is paid to the **earlier investors**. It is not income of the fund.
- **The interest rate is typed in per closing.**
- **Catch-up management fee:** the late closer pays the fees they would have paid since first close, owed to the manager. There is no interest on the catch-up fee.

## How a closing works (*proposed* where marked)
1. **The closing:** new commitments are approved in the registry as now, with their close date. A closing then brings them level, prepared by one person and approved by another.
2. **Catch-up, vehicle by vehicle** (*proposed*, "replay"). The late closer is treated as if they had taken part in everything since first close:
   - they contribute **their share of every prior call**;
   - they receive **their share of every prior return of capital**, keeping track of which part was recallable;
   - their share is their commitment ÷ the commitments before the closing.

   Settled in cash, they pay the net amount. Their undrawn and capital then match everyone else's exactly. Prior **income** distributions and prior **allocated results** stay with the earlier investors.
3. **Equalisation interest** (*proposed*):
   - simple interest, actual days ÷ 365;
   - on each prior call from its due date, less each prior return of capital from its payment date, up to the catch-up due date;
   - at the rate typed for the closing, rounded half-up;
   - paid **in addition to** the commitment, so it doesn't reduce undrawn;
   - passed to earlier investors pro rata to their commitments.
4. **The GP's choice per vehicle:** **return** the net catch-up to earlier investors as a **recallable return of capital** (*proposed*), pro rata to their capital in that vehicle; or **keep** it in the fund.
5. **Catch-up fee:** the late closer's commitment × the rate in force for each past fee quarter since first close (*proposed*: including the quarter they join), plus GST and the RITC as for fees. From the next quarter they are in the normal fee run. How it is funded and booked is **to confirm** (question 4 below).
6. **Each vehicle is equalised separately** (CLAUDE.md: equalisation must be per vehicle).

## Journals, in plain language (per vehicle)
- **Catch-up contribution (the late closer):** Dr call receivable, Cr contributed capital (their share of prior calls).
- **Catch-up return of capital (the late closer):** Dr distributions – return of capital (and the recallable part to its own account), Cr distributions payable. This is netted in the same settlement.
- **Interest:** Dr cash, Cr equalisation interest payable (a liability). Then, when paid to earlier investors: Dr payable, Cr cash. No income, no capital.
- **If returned to earlier investors:** Dr distributions – return of capital (recallable), Cr distributions payable, then paid as now (reviewed, approved, verified accounts).

## Controls
- **Maker-checker:** the closing is prepared by one person and approved by another; it is a pure engine with a validated proposal, posted in one transaction.
- **The review page shows everything being approved:** per vehicle, the late closer's share of each prior call and return, the interest calculation, the catch-up fee, and the GP's return-or-keep choice with each earlier investor's amount.
- **Checks before posting:** after the closing, every investor's drawn and undrawn percentages match, and their capital is in proportion in every vehicle, to the cent apart from flagged rounding.
- **Payments:** interest and returns paid to earlier investors use the existing payment controls.

## To confirm
1. **Replay** (share of prior calls less share of prior returns of capital, keeping track of the recallable part) as the catch-up method, so undrawn and capital both end up exactly equal.
2. **Interest:** simple, days ÷ 365, from each call's due date and each return's payment date to the catch-up due date; paid on top of the commitment; shared pro rata to earlier investors' commitments.
3. **Catch-up returned to earlier investors** as a **recallable** return of capital (so their undrawn goes back up).
4. **Catch-up fee: how is it paid and booked?**
   - (a) Drawn from the late closer's commitment and booked as an expense borne only by them. The fund pays the manager. This reduces their undrawn below everyone else's by the fee.
   - (b) Paid by the late closer **on top of** their commitment, through the fund, which passes it to the manager. Their undrawn stays equal.
   - (c) Paid by the late closer **directly to the manager**, outside the fund. Helios calculates and records it but books nothing in the fund.
5. **Catch-up fee quarters:** do they include the quarter in which the late closer joins? I've proposed yes, as that quarter's fee run didn't include them.

## Not in this part
- Exclusions and excusals.
- Transfers.
- Carried interest and the waterfall.
