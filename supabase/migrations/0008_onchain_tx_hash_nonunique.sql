-- 0008: relax the 1:1 tx-hash link that 0007 introduced.
--
-- 0007 asserted "one transaction can only ever fund one order" with a UNIQUE
-- index on onchain_tx_hash. That is wrong for this product: a single Stellar
-- transaction can contain several BillPaymentRouter.pay() operations (a
-- batched payment funding multiple orders), each emitting its own BillPaid
-- event keyed by its own 32-byte order_ref. The order_ref — unguessable and
-- server-generated — is the true idempotency link (enforced unique), and
-- stellar-rpc.ts selects the event whose order_ref matches the order being
-- confirmed. So the same tx hash can legitimately fund more than one order,
-- and 0007's unique index rejected a valid batched payment's second order
-- with a 23505.
--
-- Restore a plain (non-unique) index for the same equality lookups.
-- Append-only: 0007 is left as-is.
create index if not exists payment_orders_onchain_tx_hash_idx
  on public.payment_orders (onchain_tx_hash)
  where onchain_tx_hash is not null;

drop index if exists public.payment_orders_onchain_tx_hash_unique;
