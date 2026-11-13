-- 0006: scope idempotency keys to the user, not the whole table.
--
-- 0003 made payment_orders.idempotency_key globally UNIQUE. The key is
-- generated client-side per payment attempt, so two different users must be
-- allowed to use the same string; a global namespace turns an unrelated
-- user's key into a 409 and made the replay lookup compare another user's
-- row. The lookup is now scoped by user_id too (supabase-db.ts).
--
-- Append-only: drop the old constraint by name rather than editing 0003.
alter table public.payment_orders
  drop constraint payment_orders_idempotency_key_unique;

alter table public.payment_orders
  add constraint payment_orders_user_idempotency_key_unique
  unique (user_id, idempotency_key);
