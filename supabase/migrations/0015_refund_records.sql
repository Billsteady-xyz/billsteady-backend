-- A refund is money leaving, sent by a person. This makes each one leave
-- proof, and stops the same payment being recorded as returned twice.
create table public.refunds (
  -- The transaction that returned the money. Used once: pasting an old hash
  -- must fail rather than close someone else's refund.
  refund_tx_hash text primary key check (refund_tx_hash ~ '^[0-9a-f]{64}$'),
  order_id uuid not null references public.payment_orders (id),
  -- The payment that was returned.
  paid_tx_hash text not null check (paid_tx_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  constraint refunds_one_per_payment unique (order_id, paid_tx_hash),
  constraint refunds_not_the_payment check (refund_tx_hash <> paid_tx_hash)
);

alter table public.refunds enable row level security;
revoke all on public.refunds from public, anon, authenticated, service_role;
-- The API shows a refund to its owner. It has no way to create one.
grant select on public.refunds to service_role;

-- Run in the SQL editor AFTER sending the refund and checking it in a block
-- explorer. It cannot check the chain itself. All or nothing.
create function public.record_refund(p_order_id uuid, p_paid_tx text, p_refund_tx text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_paid text := lower(trim(p_paid_tx));
  v_refund text := lower(trim(p_refund_tx));
  v_order public.payment_orders;
  v_findings integer;
  v_earlier text;
begin
  -- Locks the order, so two people cannot record refunds for it at once.
  select * into v_order from public.payment_orders where id = p_order_id for update;
  if not found then raise exception 'no such order: %', p_order_id; end if;

  select refund_tx_hash into v_earlier from public.refunds where order_id = p_order_id and paid_tx_hash = v_paid;
  if found then raise exception 'this payment was already refunded, in transaction %', v_earlier; end if;

  insert into public.refunds (refund_tx_hash, order_id, paid_tx_hash) values (v_refund, p_order_id, v_paid);

  if v_order.status = 'failed' and v_order.onchain_tx_hash = v_paid then
    update public.payment_orders set status = 'refunded' where id = p_order_id;
    return 'order refunded';
  end if;

  update public.payment_findings set resolved_at = now()
  where order_id = p_order_id and tx_hash = v_paid and resolved_at is null;
  get diagnostics v_findings = row_count;
  if v_findings = 0 then
    raise exception 'no refund is owed for that payment (the order is %)', v_order.status;
  end if;
  return format('%s finding(s) closed', v_findings);
end;
$$;

revoke execute on function public.record_refund(uuid, text, text) from public, anon, authenticated, service_role;

-- "Refunded" is a promise to the user, so it needs the proof.
create function public.require_refund_proof()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.refunds r where r.order_id = new.id and r.paid_tx_hash = new.onchain_tx_hash
  ) then
    raise exception 'use record_refund() to mark order % refunded', new.id;
  end if;
  return new;
end;
$$;

revoke execute on function public.require_refund_proof() from public, anon, authenticated, service_role;

create trigger payment_orders_require_refund_proof
  before update of status on public.payment_orders
  for each row when (new.status = 'refunded' and old.status is distinct from 'refunded')
  execute function public.require_refund_proof();
