// Cross-layer error types. Kept out of api-handler.ts and supabase-db.ts
// so both can import them without a cycle (db implements the handler's
// interfaces, and the handler needs to recognise a lost race).

/**
 * A conditional status UPDATE matched no row. The usual cause is benign:
 * two confirmations of the same on-chain payment raced, and the loser
 * should return the winner's current order rather than re-settling. It can
 * also mean the order was moved by something else (the reconciliation job
 * once it exists), which is equally a "read it again" case.
 */
export class OrderRaceError extends Error {
  constructor(
    public readonly orderId: string,
    public readonly attemptedStatus: string,
  ) {
    super(`order ${orderId} was not in the expected state to move to ${attemptedStatus}`);
    this.name = "OrderRaceError";
  }
}
