/** A rule in the ledger was broken. The message is written to be shown to an administrator as-is. */
export class LedgerError extends Error {
  constructor(
    readonly code:
      | 'maker_checker'
      | 'unbalanced'
      | 'too_few_lines'
      | 'zero_line'
      | 'no_open_period'
      | 'not_found'
      | 'already_reversed'
      | 'reason_required'
      | 'invalid_state',
    message: string,
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}
