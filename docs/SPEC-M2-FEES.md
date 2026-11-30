# Milestone 2, part 1 — Management fees

Status: **draft for Ben's review** (30 Nov 2026). Nothing is built until this is confirmed. The worked example is `tests/acceptance/m2-fees-scenario.yaml`.

## What it does
Each quarter, Helios calculates the fund's management fee, books it in each vehicle with GST, and calls it from investors. Fees are generated, not typed in. Every investor pays the same rate inside the fund. Fee discounts are paid by the manager to the investor directly, outside the fund, so they are not in Helios (decided by Ben, 30 Nov 2026).

## Fee terms
Fund terms are set through the registry with maker-checker. A change takes effect from the start of a quarter.

| Term | Default | Notes |
| --- | --- | --- |
| Rate during the investment period | 2.00% a year | Stored in parts per million (2% = 20,000), so rates such as 1.875% are exact |
| Rate after the investment period | Same as the rate during | Can be changed, e.g. a step-down to 1.50% |
| Investment period end date | — | Required |
| Default fee vehicle | LP | Used when no investment capital has been called yet |
| Reduced input tax credit (RITC) rate | 75% | GST is 10% |

## The calculation (decided by Ben, 30 Nov 2026, unless marked *proposed*)
1. **Timing:** quarterly in advance, charged on the first day of each calendar quarter (Jul, Oct, Jan, Apr).
   - *Proposed:* a full quarter is a quarter of the annual rate.
   - *Proposed:* a part quarter (from first close, or around the investment period end) is pro rata by actual days ÷ 365.
2. **Basis during the investment period:** total commitments.
   - The fee is split across vehicles by where the fund's **investment capital** sits at the end of the day before the charge date.
   - *Proposed:* investment capital means capital called for investments, less returns of capital. Capital called for fees and expenses doesn't count.
   - If nothing has been called for investments yet, the whole fee goes to the default fee vehicle.
3. **Basis after the investment period:** **invested capital** in each vehicle. That is the cost of investments held at the end of the day before the charge date; sales and write-offs both count as disposals at cost.
   - *Proposed:* if the period ends mid-quarter, that quarter is split by days between the two bases.
4. **GST:** *proposed* one tax invoice per vehicle, because each vehicle is a separate entity for GST. GST is 10% of the vehicle's fee; the RITC is 75% of the GST; the rest is non-recoverable.
5. **Rounding:** half-up to the cent at each step. Any residual in a split goes on the largest share and is flagged.
6. **Funding:** each vehicle's fee plus its full GST is **called from investors** pro rata to commitment, using the existing call engine. It counts against commitment, so it reduces undrawn. The fund pays the manager the GST-inclusive amount; the RITC comes back into fund cash through the BAS.

## Journals, in plain language
Per vehicle, on the charge date:

| Debit | Credit | Amount |
| --- | --- | --- |
| Management fees (expense) | | fee |
| Non-recoverable GST (expense) | | GST − RITC |
| GST receivable (asset) | | RITC |
| | Management fee payable | fee + GST |

Then:
- **Fee call:** an ordinary capital call with a management fee amount per vehicle equal to fee + GST. It posts as now: Dr call receivable, Cr contributed capital. It can be its own call or sit alongside investment amounts in the same call.
- **Paying the manager:** Dr management fee payable, Cr cash at bank.
  - Maker-checker applies.
  - The manager's bank details are held in the registry and must be verified, like an investor's.
  - The payment records the account paid and is approved exactly as reviewed.
- **RITC refund:** Dr cash at bank, Cr GST receivable, when the BAS refund arrives.
- **Quarter-end:** the fee and non-recoverable GST are expenses like any other, allocated by capital as now.

New accounts per vehicle: GST receivable (asset) and Non-recoverable GST (expense). Management fee payable already exists.

## Controls
- **Maker-checker:** the fee run is prepared by one person and approved by another. It is a pure engine whose proposal is validated before posting, all in one transaction.
- **No double charging:** one fee run per fund per quarter, enforced by the database. Corrections are a reversal plus a re-run, with a reason.
- **Terms through the registry:** fund fee terms change only through the registry. The fee run records the terms it used.
- **Checks before posting:**
  - each vehicle's fee follows from its basis, rate and days;
  - the vehicle split adds up to the fund fee;
  - GST, RITC and non-recoverable GST add up per vehicle;
  - the journals balance.
- **The review page shows everything being approved:** basis, rate, days, fee per vehicle, GST, RITC and the call amounts.

## To confirm
1. The items marked *proposed* above:
   - the quarter fraction and day count;
   - a mid-quarter investment period end, split by days;
   - **investment capital** as the vehicle-split basis during the investment period;
   - **GST per vehicle invoice**.
2. **Fee offsets** (transaction or monitoring fees credited against the management fee): needed in this part, or later?

## Not in this part
- Late-closer catch-up fees and interest (equalisation, the next part).
- The waterfall and carried interest.
- Transfers and exclusions.
- BAS lodgement.
- Manager-paid fee discounts (outside the fund).
