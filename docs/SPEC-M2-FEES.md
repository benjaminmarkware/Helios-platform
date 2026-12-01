# Milestone 2, part 1 — Management fees

Status: **built** (1 Dec 2026): fee terms and offsets (step 1), the fee run (step 2), paying the manager and reversing a fee run (step 3). Nothing is built until this is confirmed. The worked example is `tests/acceptance/m2-fees-scenario.yaml`.

## What it does
Each quarter, Helios calculates the fund's management fee and books it in each vehicle, with GST and any offsets, as an amount owed to the manager. Paying the manager is a separate step from the vehicle's cash. Fees are generated, not typed in. Every investor pays the same rate inside the fund. Fee discounts are paid by the manager to the investor directly, outside the fund, so they are not in Helios (decided by Ben, 30 Nov 2026).

## Fee terms
Fund terms are set through the registry with maker-checker. A change takes effect from the start of a quarter.

| Term | Default | Notes |
| --- | --- | --- |
| Rate during the investment period | 2.00% a year | Stored in parts per million (2% = 20,000), so rates such as 1.875% are exact |
| Rate after the investment period | Same as the rate during | Can be changed, e.g. a step-down to 1.50% |
| Investment period end date | — | Required |
| Default fee vehicle | LP | Used when no investment capital has been called yet |
| Reduced input tax credit (RITC) rate | 75% | GST is 10% |
| Fee offset percentage, per fee type | 100% each | Transaction, monitoring, director, break and other fees; each type has its own percentage |

## The calculation (decided by Ben, 30 Nov 2026)
1. **Timing:** quarterly in advance, charged on the first day of each calendar quarter (Jul, Oct, Jan, Apr).
   - A full quarter is a quarter of the annual rate.
   - A part quarter (from first close, or around the investment period end) is pro rata by actual days ÷ 365.
2. **Basis during the investment period:** total commitments.
   - The fee is split across vehicles by where the fund's **investment capital** sits at the end of the day before the charge date.
   - Investment capital means capital called for investments, less returns of capital. Capital called for fees and expenses doesn't count.
   - If nothing has been called for investments yet, the whole fee goes to the default fee vehicle.
3. **Basis after the investment period:** **invested capital** in each vehicle. That is the cost of investments held at the end of the day before the charge date; sales and write-offs both count as disposals at cost.
   - If the period ends mid-quarter, that quarter is split by days between the two bases.
4. **GST:** one tax invoice per vehicle, because each vehicle is a separate entity for GST. GST is 10% of the vehicle's fee; the RITC is 75% of the GST; the rest is non-recoverable.
5. **Fee offsets:** see the next section. They reduce a vehicle's fee before GST.
6. **Rounding:** half-up to the cent at each step. Any residual in a split goes on the largest share and is flagged.
7. **Funding (corrected by Ben, 30 Nov 2026):** the fee run **does not call** anything from investors. It books the fee as owed to the manager. The manager is paid from the vehicle's cash at bank, whatever that cash came from:
   - a capital call that included a management fee amount, often pre-funding several quarters, which counts against commitment as now;
   - investment proceeds;
   - other fund cash.

   The fund pays the manager the GST-inclusive amount. The RITC comes back into fund cash through the BAS.

## Fee offsets (decided by Ben, 30 Nov 2026)
Transaction, monitoring, director and break fees that the manager or its affiliates receive from portfolio companies reduce the management fee.

1. **Recording:**
   - One person records each fee the manager received: date received, portfolio company, fee type, amount, and the vehicle holding that investment. A second person approves it.
   - The **offset** is the amount × the fund's percentage for that fee type, rounded half-up.
   - Helios has no portfolio company register yet, so the preparer names the company and vehicle. If an investment is held in more than one vehicle, record one entry per vehicle.
2. **Which fee it reduces:** the **next** fee run of the **vehicle holding the investment**, before GST. GST and the RITC are worked out on the net fee.
3. **Carry-forward:** if a vehicle's offsets exceed its fee, the fee is nil and the excess **carries forward** on that vehicle to later quarters until used. The carry-forward balance shows on the fund page.
4. **On the books:** show the gross fee and the offset separately, so the accounts and statements show both:
   - Dr management fees (gross);
   - Cr management fee offsets (a contra-expense);
   - payable on the net fee.
5. **At wind-up:** any unused carry-forward is payable by the manager to the fund. It's booked as Dr receivable from the manager, Cr management fee offsets, and built with the wind-up work.

## Journals, in plain language
Per vehicle, on the charge date:

| Debit | Credit | Amount |
| --- | --- | --- |
| Management fees (expense) | | gross fee |
| | Management fee offsets (contra-expense) | offset applied |
| Non-recoverable GST (expense) | | GST − RITC (GST on the net fee) |
| GST receivable (asset) | | RITC |
| | Management fee payable | net fee + GST |

Then:
- **Paying the manager:** Dr management fee payable, Cr cash at bank.
  - Maker-checker applies.
  - The manager's bank details are held in the registry and must be verified, like an investor's.
  - The payment records the account paid and is approved exactly as reviewed.
  - The review page shows the vehicle's cash at bank. If the payment is more than that cash, it shows a warning, not a refusal, because a fund may draw on a subscription facility.
- **Calling money for fees:** an ordinary capital call with a management fee amount for whichever vehicles and periods the GP chooses. It counts against commitment as now.
- **RITC refund:** Dr cash at bank, Cr GST receivable, when the BAS refund arrives.
- **Quarter-end:** the fee, offsets and non-recoverable GST are expenses like any other, allocated by capital as now.

New accounts per vehicle: GST receivable (asset), Non-recoverable GST (expense) and Management fee offsets (contra-expense). Management fee payable already exists.

## Controls
- **Maker-checker:** the fee run is prepared by one person and approved by another. It is a pure engine whose proposal is validated before posting, all in one transaction.
- **No double charging:** one fee run per fund per quarter, enforced by the database. Corrections are a reversal plus a re-run, with a reason.
- **Terms through the registry:** fund fee terms change only through the registry. The fee run records the terms it used.
- **Checks before posting:**
  - each vehicle's fee follows from its basis, rate and days;
  - each offset is applied once, and offsets applied plus carry-forward equal offsets recorded;
  - the vehicle split adds up to the fund fee;
  - GST, RITC and non-recoverable GST add up per vehicle;
  - the journals balance.
- **Offsets through maker-checker:** recording an offsettable fee needs a second person.
- **The review page shows everything being approved:** basis, rate, days, gross fee per vehicle, each offset applied, carry-forward, net fee, GST, RITC, and the amount owed to the manager.

## Decisions log
All of the above were confirmed by Ben on 30 Nov 2026:
- the quarter fraction and day count;
- a mid-quarter investment period end, split by days;
- the investment-capital vehicle split;
- the fee run books the fee and does not call it; fees are paid from vehicle cash, however it was funded;
- GST per vehicle invoice;
- offsets per fund and fee type, defaulting to 100%;
- the next fee of the holding vehicle, before GST, with carry-forward;
- gross fees and offsets shown separately;
- unused carry-forward payable by the manager to the fund at wind-up.

## Not in this part
- Late-closer catch-up fees and interest (equalisation, the next part).
- The waterfall and carried interest.
- Transfers and exclusions.
- BAS lodgement.
- Manager-paid fee discounts (outside the fund).
