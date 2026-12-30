-- What VTpass /pay needs, and what is needed to ask it again afterwards.
-- All nullable: orders created before this migration have none of them, and
-- are refused (refund owed) rather than guessed at.
alter table public.payment_orders
  -- The Nigerian number the biller contacts, always stored as 234XXXXXXXXXX.
  add column payer_phone text
    check (payer_phone ~ '^234[789][01][0-9]{8}$'),
  add column meter_type text
    check (meter_type in ('prepaid', 'postpaid')),
  -- Saved in the same UPDATE that moves the order to `paying`, before VTpass
  -- is called. It starts with the date, so it cannot be worked out later, and
  -- without it nobody could ask VTpass what became of a purchase.
  add column provider_request_id text
    constraint payment_orders_provider_request_id_unique unique;

comment on column public.payment_orders.payer_phone is
  'Personal data. Readable only by the order''s owner (RLS) and service_role. Never log it.';
