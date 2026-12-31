-- "Ask for light": someone without a wallet asks a relative to pay, and sees
-- the token on their own phone.
--
-- Their phone keeps a random secret. The link they send holds only its SHA-256,
-- and that is all that is stored here, so neither the link nor this table lets
-- anyone read the token. Asking writes nothing: the row appears when a
-- signed-in payer gets a price.
alter table public.payment_orders
  add column watch_key text check (watch_key ~ '^[0-9a-f]{64}$');

create index payment_orders_watch_key_idx on public.payment_orders (watch_key) where watch_key is not null;
