-- =========================================================
-- #87  Tell a lost payment apart from a rejected one
--
-- payment-webhook mapped *every* error from mark_payment_paid() to HTTP 422,
-- on the reasoning that "retrying will not help — the amount or the reference
-- is wrong". That is true of the four refusals below and false of everything
-- else: a connection timeout, a statement timeout or a restart arrive as the
-- same error object, and both Paystack and Stripe read a 4xx as "the endpoint
-- rejected this event" and stop retrying. A charge that landed during a
-- thirty-second blip was therefore lost for good — the ride stayed `pending`,
-- and settle_payment_on_complete() then refused to let the operator complete
-- it, so the fare could never be collected either.
--
-- The four refusals now raise SQLSTATE 22023 (invalid_parameter_value). The
-- function keeps 422 for that one code and answers 5xx for anything else, so
-- the provider retries a blip and gives up on a genuinely bad payment.
--
-- Nothing else about mark_payment_paid changes: same arguments, same return
-- type, same lookup order, same idempotence. Recreated whole because
-- plpgsql bodies cannot be patched in place.
--
-- 22023 is mirrored by SETTLE_REJECTED in supabase/functions/_shared/http.ts;
-- the two must agree or a rejected payment is retried forever.
-- =========================================================

create or replace function public.mark_payment_paid(
  _provider text,
  _reference text,
  _amount_minor bigint default null,
  _currency text default null,
  _target_type text default null,
  _target_id uuid default null
)
returns table (target_type text, target_id uuid, already_paid boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type text;
  v_id uuid;
  v_status text;
  v_currency text;
  v_total numeric;
  v_due bigint;
begin
  if _provider is null or _reference is null then
    raise exception 'Provider and reference are required' using errcode = '22023';
  end if;

  -- 1. the reference we stored when the checkout was created
  select 'booking', b.id, b.payment_status, b.currency::text, b.total_price
    into v_type, v_id, v_status, v_currency, v_total
    from public.bookings b
   where b.payment_provider = _provider and b.payment_ref = _reference;

  if v_id is null then
    select 'ride_request', r.id, r.payment_status, r.currency::text, r.total_price
      into v_type, v_id, v_status, v_currency, v_total
      from public.ride_requests r
     where r.payment_provider = _provider and r.payment_ref = _reference;
  end if;

  -- 2. the target carried on the transaction itself
  if v_id is null and _target_id is not null then
    if _target_type = 'booking' then
      select 'booking', b.id, b.payment_status, b.currency::text, b.total_price
        into v_type, v_id, v_status, v_currency, v_total
        from public.bookings b where b.id = _target_id;
    elsif _target_type = 'ride_request' then
      select 'ride_request', r.id, r.payment_status, r.currency::text, r.total_price
        into v_type, v_id, v_status, v_currency, v_total
        from public.ride_requests r where r.id = _target_id;
    end if;
  end if;

  if v_id is null then
    raise exception 'No booking or ride request matches % reference %', _provider, _reference
      using errcode = '22023';
  end if;

  if _currency is not null and upper(_currency) <> upper(v_currency) then
    raise exception 'Payment currency % does not match the % currency %',
      _currency, v_type, v_currency
      using errcode = '22023';
  end if;

  v_due := public.to_minor_units(v_total, v_currency);
  if _amount_minor is not null and _amount_minor < v_due then
    raise exception 'Payment of % is short of the % due on this %', _amount_minor, v_due, v_type
      using errcode = '22023';
  end if;

  if v_status = 'paid' then
    return query select v_type, v_id, true;
    return;
  end if;

  -- The reference that was actually paid replaces whatever is on the row.
  if v_type = 'booking' then
    update public.bookings
       set payment_status = 'paid', payment_provider = _provider, payment_ref = _reference
     where id = v_id;
  else
    update public.ride_requests
       set payment_status = 'paid', payment_provider = _provider, payment_ref = _reference
     where id = v_id;
  end if;

  return query select v_type, v_id, false;
end;
$$;

comment on function public.mark_payment_paid(text, text, bigint, text, text, uuid) is
  'Settles a verified provider charge against the booking / ride request it belongs to. Idempotent on retries. Raises SQLSTATE 22023 for a payment that can never be valid (unknown reference, wrong currency, short amount) so payment-webhook can answer 422; any other error is left to surface as a 5xx the provider will retry. service_role only. #87';

revoke all on function public.mark_payment_paid(text, text, bigint, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.mark_payment_paid(text, text, bigint, text, text, uuid) to service_role;
