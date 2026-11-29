-- =========================================================
-- #88  Put payment_provider / payment_ref back in the ride request guard
--
-- 20260924041653 added both columns to ride_requests_guard_customer_update()
-- on purpose, and said why:
--
--   "The existing guards already stop a customer changing payment_status; a
--    customer who could point payment_ref at somebody else's paid transaction
--    would get the same result for free."
--
-- 20260928150000 then recreated the same function to add the fare columns and
-- did not carry those two forward. `create or replace` does not merge bodies,
-- so the later definition won and the guard has been missing them since. The
-- booking guard from the same 2026-09-24 migration still has them, so the two
-- tables have been enforcing different rules for the same thing.
--
-- What that actually allows: `ride_requests_update` lets a customer write to
-- their own row while the *ride* status is 'awaiting', and a prepay ride stays
-- 'awaiting' until an operator confirms it — including after it has been paid.
-- So a passenger could PATCH their own paid ride and null out payment_ref and
-- payment_provider, leaving `payment_status = 'paid'` with nothing tying it to
-- a charge in the Paystack or Stripe dashboard. The identical PATCH on a
-- booking was refused.
--
-- It does not buy a free ride: mark_payment_paid() still checks the amount
-- against the row, so a cheap payment cannot settle an expensive fare. What
-- was lost is the second line of defence and the reconciliation trail.
--
-- Recreated whole, with the fare block from 20260928150000 unchanged.
-- =========================================================

create or replace function public.ride_requests_guard_customer_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- No JWT means service_role / a server-side job, not a customer.
  if auth.uid() is null then
    return new;
  end if;

  if public.has_role(auth.uid(), 'admin') or public.has_role(auth.uid(), 'operator') then
    return new;
  end if;

  if new.payment_status   is distinct from old.payment_status
  or new.payment_method   is distinct from old.payment_method
  or new.payment_provider is distinct from old.payment_provider
  or new.payment_ref      is distinct from old.payment_ref
  or new.customer_id      is distinct from old.customer_id
  or new.route_id         is distinct from old.route_id
  or new.passengers       is distinct from old.passengers then
    raise exception
      'Customers cannot change payment state, ownership, route or headcount on a ride request';
  end if;

  if new.fare_per_seat       is distinct from old.fare_per_seat
  or new.subtotal            is distinct from old.subtotal
  or new.tax_rate            is distinct from old.tax_rate
  or new.tax_amount          is distinct from old.tax_amount
  or new.total_price         is distinct from old.total_price
  or new.currency            is distinct from old.currency
  or new.origin_stop_id      is distinct from old.origin_stop_id
  or new.destination_stop_id is distinct from old.destination_stop_id then
    raise exception 'Customers cannot change the fare on a ride request';
  end if;

  return new;
end;
$$;

comment on function public.ride_requests_guard_customer_update() is
  'BEFORE UPDATE guard on ride_requests: a customer may cancel their own awaiting request but cannot touch payment state, the provider reference, ownership, the route, the headcount or the fare. Mirrors bookings_guard_customer_update. #88';

revoke all on function public.ride_requests_guard_customer_update() from public, anon, authenticated;
