import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import { addMissingStandardAccounts, createStandardChart } from '../ledger/chart.js';
import { FEE_TYPES, bpText, parseBp, parsePpm, ppmText, type FeeType } from '../fees/terms.js';
import { formatAud, parseDollars } from '../money.js';

/**
 * Registry changes under maker-checker. One person prepares a change; a different person approves it,
 * and approval applies it in the same transaction. The database refuses registry writes made any other way.
 */

export class RegistryError extends Error {
  constructor(readonly code: 'maker_checker' | 'not_found' | 'invalid' | 'already_decided', message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

export interface BankDetails {
  accountName: string;
  bsb: string;
  accountNumber: string;
}

export type VehicleType = 'limited_partnership' | 'vclp' | 'esvclp' | 'unit_trust' | 'company' | 'other';

export type Change =
  | { kind: 'create_client'; name: string; abn?: string }
  | {
      kind: 'create_fund';
      clientId: string;
      name: string;
      currency?: string;
      vintage?: number;
      isTest?: boolean;
      /** The first accounting period, opened for every vehicle. */
      firstPeriod: { startDate: string; endDate: string };
      vehicles: Array<{
        code: string;
        name: string;
        vehicleType: VehicleType;
        accountingBasis: 'capital_account' | 'units';
        bank?: BankDetails;
      }>;
    }
  | {
      kind: 'create_investor';
      name: string;
      entities: Array<{ legalName: string; kycStatus?: 'pending' | 'approved'; bank?: BankDetails }>;
    }
  | {
      kind: 'update_investor_entity';
      investorEntityId: string;
      kycStatus?: 'pending' | 'approved' | 'expired';
      bank?: BankDetails;
    }
  | {
      kind: 'verify_banking';
      investorEntityId: string;
      method: 'phone_callback' | 'signed_form' | 'portal' | 'bank_letter';
      /** The exact bank details being verified. Set from the registry when the request is made; never from the caller. */
      expected?: BankDetails;
    }
  | {
      kind: 'create_commitment';
      fundId: string;
      investorEntityId: string;
      /** Dollars as text, e.g. "12,000,000.00" — stored exactly in cents. */
      amount: string;
      closeDate: string;
    }
  | {
      /** Management fee terms for a fund, from the start of a quarter (docs/SPEC-M2-FEES.md). Percentages as text. */
      kind: 'set_fee_terms';
      fundId: string;
      effectiveFrom: string;
      /** Annual rate during the investment period, e.g. "2.00". */
      rateInvestmentPeriod: string;
      /** Annual rate after it; defaults to the rate during. */
      ratePostInvestmentPeriod?: string;
      investmentPeriodEnd: string;
      defaultFeeVehicleId: string;
      /** Reduced input tax credit on GST, e.g. "75" (the default). */
      ritcPercent?: string;
      /** Offset percentage per fee type; each defaults to "100". */
      offsetPercent?: Partial<Record<FeeType, string>>;
    }
  | {
      /** Adds any standard accounts the fund's vehicles are missing (vehicles created before the chart grew). */
      kind: 'add_standard_accounts';
      fundId: string;
    }
  | { kind: 'create_manager'; legalName: string; abn?: string; bank?: BankDetails }
  | { kind: 'update_manager'; managerId: string; legalName?: string; abn?: string; bank?: BankDetails }
  | {
      kind: 'verify_manager_banking';
      managerId: string;
      method: 'phone_callback' | 'signed_form' | 'portal' | 'bank_letter';
      /** The exact bank details being verified. Set from the registry when the request is made; never from the caller. */
      expected?: BankDetails;
    }
  | { kind: 'set_fund_manager'; fundId: string; managerId: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Checks a change is well-formed before it is saved, and returns a one-line summary for the approver. */
export function describeChange(change: Change): string {
  const need = (ok: unknown, msg: string) => { if (!ok) throw new RegistryError('invalid', msg); };
  switch (change.kind) {
    case 'create_client':
      need(change.name.trim(), 'Client name is required.');
      return `Create client "${change.name}"`;
    case 'create_fund': {
      need(change.name.trim(), 'Fund name is required.');
      need(change.vehicles.length > 0, 'A fund needs at least one vehicle.');
      need(DATE.test(change.firstPeriod.startDate) && DATE.test(change.firstPeriod.endDate), 'Period dates must be YYYY-MM-DD.');
      need(new Set(change.vehicles.map((v) => v.code)).size === change.vehicles.length, 'Vehicle codes must be unique.');
      return `Create fund "${change.name}" with vehicles ${change.vehicles.map((v) => v.code).join(', ')}`;
    }
    case 'create_investor':
      need(change.name.trim(), 'Investor name is required.');
      need(change.entities.length > 0, 'An investor needs at least one legal entity.');
      return `Create investor "${change.name}" (${change.entities.map((e) => e.legalName).join(', ')})`;
    case 'update_investor_entity':
      need(change.kycStatus || change.bank, 'Nothing to change.');
      return `Update investor entity${change.kycStatus ? ` KYC to ${change.kycStatus}` : ''}${
        change.bank ? ' bank details (verification will be cleared)' : ''}`;
    case 'verify_banking':
      return `Verify investor entity bank details by ${change.method.replace('_', ' ')}`;
    case 'create_commitment': {
      need(DATE.test(change.closeDate), 'Close date must be YYYY-MM-DD.');
      const cents = parseDollars(change.amount);
      need(cents > 0n, 'Commitment amount must be positive.');
      return `Create commitment of ${formatAud(cents)}`;
    }
    case 'set_fee_terms': {
      need(DATE.test(change.effectiveFrom) && DATE.test(change.investmentPeriodEnd), 'Dates must be YYYY-MM-DD.');
      const [, mm, dd] = change.effectiveFrom.split('-');
      need(dd === '01' && ['01', '04', '07', '10'].includes(mm!), 'Fee terms must take effect from the start of a quarter (1 January, April, July or October).');
      const t = feeTermsValues(change);
      return `Management fee terms from ${change.effectiveFrom}: ${ppmText(t.ip)} a year during the investment period (to ${change.investmentPeriodEnd}), ` +
        `${ppmText(t.post)} after; RITC ${bpText(t.ritc)}; offsets ${FEE_TYPES.map((x) => `${x} ${bpText(t.offsets[x])}`).join(', ')}`;
    }
    case 'add_standard_accounts':
      return 'Add any missing standard accounts to the fund\'s vehicles';
    case 'create_manager':
      need(!!change.legalName?.trim(), 'The manager needs a legal name.');
      if (change.bank) checkBank(change.bank);
      return `Create manager ${change.legalName.trim()}`;
    case 'update_manager':
      need(!!change.managerId, 'Which manager?');
      need(change.legalName !== undefined || change.abn !== undefined || change.bank !== undefined, 'Nothing to change.');
      if (change.legalName !== undefined) need(!!change.legalName.trim(), 'The manager needs a legal name.');
      if (change.bank) checkBank(change.bank);
      return `Update manager${change.bank ? ' (bank details: verification will be cleared)' : ''}`;
    case 'verify_manager_banking':
      need(!!change.managerId, 'Which manager?');
      return 'Verify manager bank details';
    case 'set_fund_manager':
      need(!!change.fundId && !!change.managerId, 'Which fund and which manager?');
      return 'Set the fund\'s manager';
  }
}

function checkBank(b: BankDetails): void {
  const need = (ok: unknown, msg: string) => { if (!ok) throw new RegistryError('invalid', msg); };
  need(!!b.accountName?.trim(), 'Bank details need an account name.');
  need(/^\d{3}-?\d{3}$/.test(b.bsb ?? ''), `"${b.bsb}" is not a valid BSB (six digits, e.g. 062-000).`);
  need(/^\d{4,10}$/.test(b.accountNumber ?? ''), `"${b.accountNumber}" is not a valid account number (4 to 10 digits).`);
}

/** The fee terms of a set_fee_terms change as exact integers, with the agreed defaults filled in. */
export function feeTermsValues(ch: Extract<Change, { kind: 'set_fee_terms' }>) {
  const ip = parsePpm(ch.rateInvestmentPeriod);
  return {
    ip,
    post: ch.ratePostInvestmentPeriod?.trim() ? parsePpm(ch.ratePostInvestmentPeriod) : ip,
    ritc: parseBp(ch.ritcPercent?.trim() || '75'),
    offsets: Object.fromEntries(FEE_TYPES.map((x) => [x, parseBp(ch.offsetPercent?.[x]?.trim() || '100')])) as Record<FeeType, number>,
  };
}

export async function proposeChange(pool: pg.Pool, args: { actor: string; change: Change }): Promise<string> {
  return logRefusals(pool, args.actor, 'proposeChange', async () => {
    let change = args.change;
    let summary = describeChange(change);
    return withActor(pool, args.actor, async (c) => {
      if (change.kind === 'verify_manager_banking') {
        const m = (await c.query<{ legal_name: string; bank_account_name: string | null; bsb: string | null; bank_account_number: string | null }>(
          'SELECT legal_name, bank_account_name, bsb, bank_account_number FROM manager WHERE id = $1', [change.managerId])).rows[0];
        if (!m) throw new RegistryError('invalid', 'Manager not found.');
        if (!m.bank_account_name || !m.bsb || !m.bank_account_number) throw new RegistryError('invalid', 'There are no bank details on file to verify.');
        change = { ...change, expected: { accountName: m.bank_account_name, bsb: m.bsb, accountNumber: m.bank_account_number } };
        summary = `Verify manager bank details for ${m.legal_name}: ${m.bank_account_name}, BSB ${m.bsb}, account ${m.bank_account_number} (by ${change.method.replace('_', ' ')})`;
      }
      if (change.kind === 'verify_banking') {
        // Pin the request to the account on file now: approval verifies exactly this account, or nothing.
        const e = (await c.query<{ legal_name: string; bank_account_name: string | null; bsb: string | null; bank_account_number: string | null }>(
          'SELECT legal_name, bank_account_name, bsb, bank_account_number FROM investor_entity WHERE id = $1', [change.investorEntityId])).rows[0];
        if (!e) throw new RegistryError('invalid', 'Investor entity not found.');
        if (!e.bank_account_name || !e.bsb || !e.bank_account_number) throw new RegistryError('invalid', 'There are no bank details on file to verify.');
        change = { ...change, expected: { accountName: e.bank_account_name, bsb: e.bsb, accountNumber: e.bank_account_number } };
        summary = `Verify bank details for ${e.legal_name}: ${e.bank_account_name}, BSB ${e.bsb}, account ${e.bank_account_number} (by ${change.method.replace('_', ' ')})`;
      }
      return (await c.query<{ id: string }>(
        'INSERT INTO change_request (kind, payload, summary, prepared_by) VALUES ($1, $2, $3, $4) RETURNING id',
        [change.kind, JSON.stringify(change), summary, args.actor],
      )).rows[0]!.id;
    });
  });
}

export async function rejectChange(pool: pg.Pool, args: { actor: string; changeId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectChange', async () => {
    if (!args.reason.trim()) throw new RegistryError('invalid', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      const cr = await loadPending(c, args.changeId, args.actor);
      await c.query(
        "UPDATE change_request SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [cr.id, args.actor, args.reason]);
    });
  });
}

/**
 * Approves a change and applies it, all in one transaction. If applying fails, the approval is rolled back too.
 * Returns the ids created by the change (e.g. { fundId, vehicles: {...} }).
 */
export async function approveChange(
  pool: pg.Pool,
  args: { actor: string; changeId: string },
): Promise<Record<string, unknown>> {
  return logRefusals(pool, args.actor, 'approveChange', async () => {
    return withActor(pool, args.actor, async (c) => {
      const cr = await loadPending(c, args.changeId, args.actor);
      await c.query(
        "UPDATE change_request SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1",
        [cr.id, args.actor]);
      await c.query("SELECT set_config('helios.change_request', $1, true)", [cr.id]);
      const result = await apply(c, cr.payload, cr.prepared_by, args.actor);
      await c.query("SELECT set_config('helios.change_request', '', true)");
      await c.query('UPDATE change_request SET applied_at = now(), result = $2 WHERE id = $1', [cr.id, JSON.stringify(result)]);
      return result;
    });
  });
}

async function loadPending(c: pg.PoolClient, changeId: string, actor: string) {
  const { rows } = await c.query<{ id: string; status: string; prepared_by: string; payload: Change }>(
    'SELECT id, status, prepared_by, payload FROM change_request WHERE id = $1 FOR UPDATE', [changeId]);
  const cr = rows[0];
  if (!cr) throw new RegistryError('not_found', 'Change request not found.');
  if (cr.status !== 'pending') throw new RegistryError('already_decided', `This change request has already been ${cr.status}.`);
  if (cr.prepared_by === actor) {
    throw new RegistryError('maker_checker', 'You prepared this change, so someone else must approve or reject it.');
  }
  return cr;
}

async function addAccountsToFund(c: pg.PoolClient, fundId: string): Promise<string[]> {
  const added: string[] = [];
  for (const v of (await c.query<{ id: string; code: string }>('SELECT id, code FROM vehicle WHERE fund_id = $1 ORDER BY code', [fundId])).rows) {
    added.push(...(await addMissingStandardAccounts(c, v.id)).map((a) => `${v.code}: ${a}`));
  }
  return added;
}

const one = async (c: pg.PoolClient, sql: string, params: unknown[]) =>
  (await c.query<{ id: string }>(sql, params)).rows[0]!.id;

async function apply(c: pg.PoolClient, ch: Change, preparedBy: string, approvedBy: string): Promise<Record<string, unknown>> {
  switch (ch.kind) {
    case 'create_client':
      return { clientId: await one(c, 'INSERT INTO client (name, abn) VALUES ($1, $2) RETURNING id', [ch.name, ch.abn ?? null]) };

    case 'create_fund': {
      const fundId = await one(c,
        'INSERT INTO fund (client_id, name, currency, vintage, is_test) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [ch.clientId, ch.name, ch.currency ?? 'AUD', ch.vintage ?? null, ch.isTest ?? false]);
      const vehicles: Record<string, { vehicleId: string; periodId: string }> = {};
      for (const v of ch.vehicles) {
        const vehicleId = await one(c,
          `INSERT INTO vehicle (fund_id, code, name, vehicle_type, accounting_basis, bank_account_name, bsb, bank_account_number)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [fundId, v.code, v.name, v.vehicleType, v.accountingBasis, v.bank?.accountName ?? null, v.bank?.bsb ?? null,
            v.bank?.accountNumber ?? null]);
        await createStandardChart(c, vehicleId);
        const periodId = await one(c,
          'INSERT INTO period (vehicle_id, start_date, end_date) VALUES ($1, $2, $3) RETURNING id',
          [vehicleId, ch.firstPeriod.startDate, ch.firstPeriod.endDate]);
        vehicles[v.code] = { vehicleId, periodId };
      }
      return { fundId, vehicles };
    }

    case 'create_investor': {
      const investorId = await one(c, 'INSERT INTO investor (name) VALUES ($1) RETURNING id', [ch.name]);
      const entityIds: string[] = [];
      for (const e of ch.entities) {
        entityIds.push(await one(c,
          `INSERT INTO investor_entity (investor_id, legal_name, kyc_status, bank_account_name, bsb, bank_account_number)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [investorId, e.legalName, e.kycStatus ?? 'pending', e.bank?.accountName ?? null, e.bank?.bsb ?? null,
            e.bank?.accountNumber ?? null]));
      }
      return { investorId, entityIds };
    }

    case 'update_investor_entity': {
      const sets: string[] = [];
      const params: unknown[] = [ch.investorEntityId];
      if (ch.kycStatus) { params.push(ch.kycStatus); sets.push(`kyc_status = $${params.length}`); }
      if (ch.bank) {
        params.push(ch.bank.accountName, ch.bank.bsb, ch.bank.accountNumber);
        sets.push(`bank_account_name = $${params.length - 2}`, `bsb = $${params.length - 1}`,
          `bank_account_number = $${params.length}`);
      }
      const r = await c.query(`UPDATE investor_entity SET ${sets.join(', ')} WHERE id = $1`, params);
      if (!r.rowCount) throw new RegistryError('not_found', 'Investor entity not found.');
      return { investorEntityId: ch.investorEntityId };
    }

    case 'verify_banking': {
      const x = ch.expected;
      if (!x) throw new RegistryError('invalid', 'This verification request does not say which bank account it verifies. Reject it and request it again.');
      const r = await c.query(
        `UPDATE investor_entity SET banking_verified = true, banking_verified_by = $2, banking_verified_at = now(),
                banking_verification_method = $3
         WHERE id = $1 AND bank_account_name = $4 AND bsb = $5 AND bank_account_number = $6`,
        [ch.investorEntityId, approvedBy, ch.method, x.accountName, x.bsb, x.accountNumber]);
      if (!r.rowCount) {
        throw new RegistryError('invalid',
          `The bank details have changed since this verification was requested (it was for BSB ${x.bsb}, account ${x.accountNumber}). ` +
          'Reject this request and verify the details now on file.');
      }
      return { investorEntityId: ch.investorEntityId };
    }

    case 'add_standard_accounts':
      return { accountsAdded: await addAccountsToFund(c, ch.fundId) };

    case 'create_manager':
      return {
        managerId: await one(c,
          `INSERT INTO manager (legal_name, abn, bank_account_name, bsb, bank_account_number) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [ch.legalName.trim(), ch.abn?.trim() || null, ch.bank?.accountName ?? null, ch.bank?.bsb ?? null, ch.bank?.accountNumber ?? null]),
      };

    case 'update_manager': {
      const r = await c.query(
        `UPDATE manager SET legal_name = coalesce($2, legal_name), abn = CASE WHEN $3::boolean THEN $4 ELSE abn END,
                bank_account_name = coalesce($5, bank_account_name), bsb = coalesce($6, bsb), bank_account_number = coalesce($7, bank_account_number)
         WHERE id = $1`,
        [ch.managerId, ch.legalName?.trim() ?? null, ch.abn !== undefined, ch.abn?.trim() || null,
          ch.bank?.accountName ?? null, ch.bank?.bsb ?? null, ch.bank?.accountNumber ?? null]);
      if (!r.rowCount) throw new RegistryError('invalid', 'Manager not found.');
      return {};
    }

    case 'verify_manager_banking': {
      const x = ch.expected;
      if (!x) throw new RegistryError('invalid', 'This verification request does not say which bank account it verifies. Reject it and request it again.');
      const r = await c.query(
        `UPDATE manager SET banking_verified = true, banking_verified_by = $2, banking_verified_at = now(), banking_verification_method = $3
         WHERE id = $1 AND bank_account_name = $4 AND bsb = $5 AND bank_account_number = $6`,
        [ch.managerId, approvedBy, ch.method, x.accountName, x.bsb, x.accountNumber]);
      if (!r.rowCount) {
        throw new RegistryError('invalid',
          `The bank details have changed since this verification was requested (it was for BSB ${x.bsb}, account ${x.accountNumber}). ` +
          'Reject this request and verify the details now on file.');
      }
      return {};
    }

    case 'set_fund_manager': {
      const r = await c.query('UPDATE fund SET manager_id = $2 WHERE id = $1', [ch.fundId, ch.managerId]);
      if (!r.rowCount) throw new RegistryError('invalid', 'Fund not found.');
      return {};
    }

    case 'set_fee_terms': {
      const t = feeTermsValues(ch);
      // The fee run books into accounts older vehicles may not have yet; approving fee terms adds them.
      const accountsAdded = await addAccountsToFund(c, ch.fundId);
      return {
        accountsAdded,
        feeTermsId: await one(c,
          `INSERT INTO fund_fee_terms (fund_id, effective_from, rate_investment_period_ppm, rate_post_period_ppm, investment_period_end,
             default_fee_vehicle_id, ritc_bp, offset_transaction_bp, offset_monitoring_bp, offset_director_bp, offset_break_bp, offset_other_bp,
             prepared_by, approved_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
          [ch.fundId, ch.effectiveFrom, t.ip, t.post, ch.investmentPeriodEnd, ch.defaultFeeVehicleId, t.ritc,
            t.offsets.transaction, t.offsets.monitoring, t.offsets.director, t.offsets.break, t.offsets.other, preparedBy, approvedBy]),
      };
    }

    case 'create_commitment':
      return {
        commitmentId: await one(c,
          `INSERT INTO commitment (fund_id, investor_entity_id, amount_cents, close_date, status, prepared_by, approved_by)
           VALUES ($1, $2, $3, $4, 'active', $5, $6) RETURNING id`,
          [ch.fundId, ch.investorEntityId, parseDollars(ch.amount).toString(), ch.closeDate, preparedBy, approvedBy]),
      };
  }
}
