-- 0007: enforce the 1:1 link between a payment_orders row and the Stellar
-- transaction that funded it.
--
-- The API verifies a tx hash against the order's own 32-byte order_ref, so
-- one transaction can only ever fund one order (a tx can carry several
-- BillPaid events for batched payments; stellar-rpc.ts now selects the one
-- whose order_ref matches and rejects duplicates). This index makes that
-- invariant true at the database level too, instead of relying on a
-- check-then-act lookup in the handler.
--
-- Partial because onchain_tx_hash is null until an order is funded.
--
-- Append-only: the old non-unique index from 0004 is superseded by this
-- unique one (which serves the same equality lookups), not edited there.
create unique index if not exists payment_orders_onchain_tx_hash_unique
  on public.payment_orders (onchain_tx_hash)
  where onchain_tx_hash is not null;

drop index if exists public.payment_orders_onchain_tx_hash_idx;
