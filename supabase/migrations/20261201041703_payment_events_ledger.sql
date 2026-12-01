-- =========================================================
-- #91  A double payment is accepted silently and leaves no record
--
-- mark_payment_paid() is idempotent on purpose: providers retry webhooks and a
-- replay must not be an error. It finds the row by provider reference, and when
-- that misses — because start_payment overwrote payment_ref with a newer
-- checkout while the older one was still live at the provider — it falls back
-- to the target the provider echoes back from the checkout metadata, so money
-- that arrived always lands somewhere.
--
-- Both of those are right. Together they also swallow a genuine second charge:
--
--   1. Passenger starts a checkout for a R500 ride; reference R1 on the row.
--   2. They abandon it and start another; start_payment overwrites with R2.
--      R1 is still payable at the provider.
--   3. They pay R2. Found by reference, settled.
--   4. They go back to the still-open R1 tab and pay that too. Lookup by
--      (provider, R1) misses, the metadata fallback finds the row, it is
--      already 'paid', so already_paid = true and the webhook answers 200 OK.
--
-- The passenger has been charged R1000 for a R500 ride and the database holds
-- no trace of it: one payment_ref column, still showing R2. The only evidence
-- was a console.log line in the function logs.
--
-- Two things change, and neither alters when a payment settles:
--
--   payment_events   one row per verified charge that reached the database,
--                    keyed on (provider, reference) so a webhook retry adds
--                    nothing. This is the record that did not exist, and it
--                    makes reconciliation possible in general rather than
--                    only for this case.
--   mark_payment_paid  returns `duplicate` when an already-paid row is
--                    presented with a reference other than the one stored, so
--                    payment-webhook can log it at error level and alert.
--                    Mirrored by settleOutcome() in _shared/http.ts.
--
-- The target row is now locked FOR UPDATE while it is examined, so two
-- charges arriving at once are serialised: one settles, the other is seen as
-- the duplicate it is instead of both reading 'pending' and both settling.
-- =========================================================

-- ---------------------------------------------------------
-- 1. The ledger
-- ---------------------------------------------------------
create table public.payment_events (
  id uuid primary key default gen_random_uuid(),
  -- Same vocabulary as bookings.payment_provider / ride_requests.payment_provider.
  provider text not null
    check (provider in ('paystack', 'stripe')),
  reference text not null,
  -- Smallest currency unit, as the provider reported it. Nullable because a
  -- provider is not obliged to send an amount, and a charge that arrived is
  -- worth recording even when it did not.
  amount_minor bigint check (amount_minor is null or amount_minor >= 0),
  currency text check (currency is null or char_length(currency) = 3),
  -- Polymorphic by necessity: a charge settles against a booking or a ride
  -- request. Deliberately no foreign key and no cascade — a payment record
  -- that disappears with the row it paid for is not a payment record.
  target_type text
    check (target_type is null or target_type in ('booking', 'ride_request')),
  target_id uuid,
  -- settled   this charge is what flipped the row to paid
  -- replay    the provider resent the same reference; nothing moved
  -- duplicate the row was already paid under a *different* reference, so this
  --           is a second charge for one fare and somebody has to refund it
  outcome text not null
    check (outcome in ('settled', 'replay', 'duplicate')),
  received_at timestamptz not null default now(),
  -- The idempotence key. A provider retry must not append a second row, and
  -- it must not raise either: #87 made any non-22023 error a 5xx, which the
  -- provider retries, so a unique violation here would retry forever.
  -- mark_payment_paid inserts with `on conflict do nothing`.
  constraint payment_events_provider_reference_key unique (provider, reference)
);

comment on table public.payment_events is
  'One row per verified provider charge that reached the database, keyed on (provider, reference). Written only by mark_payment_paid(); readable by admins for reconciliation. An outcome of ''duplicate'' is a second charge against an already-paid fare. #91';
comment on column public.payment_events.outcome is
  '''settled'' flipped the row to paid; ''replay'' is the provider resending the same reference; ''duplicate'' is a second charge against a row already paid under another reference — money that needs refunding.';
comment on column public.payment_events.target_id is
  'The booking or ride request this charge settled against. No foreign key on purpose: the record of a charge must outlive the row it paid for.';

-- "Everything ever charged against this ride", the reconciliation question.
create index payment_events_target_idx
  on public.payment_events(target_type, target_id, received_at desc);

-- "What has been double-charged and not yet refunded", the alerting question.
-- Partial, because duplicates are meant to be rare.
create index payment_events_duplicate_idx
  on public.payment_events(received_at desc)
  where outcome = 'duplicate';

alter table public.payment_events enable row level security;
grant select on public.payment_events to authenticated;
grant all on public.payment_events to service_role;

-- Admins only. A passenger has no business reading the provider references of
-- other people's charges, and an operator settles fares through their own
-- rides, not through the ledger. There is deliberately no INSERT, UPDATE or
-- DELETE policy: rows come from mark_payment_paid(), which is SECURITY
-- DEFINER and service_role only, so no client can forge or erase a charge.
create policy "payment_events_select" on public.payment_events
  for select to authenticated
  using (public.has_role((select auth.uid()), 'admin'));

-- ---------------------------------------------------------
-- 2. mark_payment_paid: say when a charge is a duplicate, and record it
--
-- Dropped and recreated rather than `create or replace`d: the return type
-- gains a column, which replace cannot do. Same arguments, same lookup
-- order, same idempotence, same 22023 refusals as 20261129143050.
-- ---------------------------------------------------------
drop function if exists public.mark_payment_paid(text, text, bigint, text, text, uuid);

create function public.mark_payment_paid(
  _provider text,
  _reference text,
  _amount_minor bigint default null,
  _currency text default null,
  _target_type text default null,
  _target_id uuid default null
)
returns table (target_type text, target_id uuid, already_paid boolean, duplicate boolean)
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
  v_ref text;
  v_due bigint;
  v_outcome text;
  v_duplicate boolean := false;
begin
  if _provider is null or _reference is null then
    raise exception 'Provider and reference are required' using errcode = '22023';
  end if;

  -- 1. the reference we stored when the checkout was created
  --
  -- `for update` holds the row for the rest of this transaction. Two charges
  -- for one fare arriving together used to read 'pending' twice and settle
  -- twice; now the second one waits, sees 'paid', and is reported as the
  -- duplicate it is.
  select 'booking', b.id, b.payment_status, b.currency::text, b.total_price, b.payment_ref
    into v_type, v_id, v_status, v_currency, v_total, v_ref
    from public.bookings b
   where b.payment_provider = _provider and b.payment_ref = _reference
     for update;

  if v_id is null then
    select 'ride_request', r.id, r.payment_status, r.currency::text, r.total_price, r.payment_ref
      into v_type, v_id, v_status, v_currency, v_total, v_ref
      from public.ride_requests r
     where r.payment_provider = _provider and r.payment_ref = _reference
       for update;
  end if;

  -- 2. the target carried on the transaction itself
  if v_id is null and _target_id is not null then
    if _target_type = 'booking' then
      select 'booking', b.id, b.payment_status, b.currency::text, b.total_price, b.payment_ref
        into v_type, v_id, v_status, v_currency, v_total, v_ref
        from public.bookings b where b.id = _target_id
         for update;
    elsif _target_type = 'ride_request' then
      select 'ride_request', r.id, r.payment_status, r.currency::text, r.total_price, r.payment_ref
        into v_type, v_id, v_status, v_currency, v_total, v_ref
        from public.ride_requests r where r.id = _target_id
         for update;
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
    -- Already paid under some reference. If it is this one, the provider is
    -- retrying a webhook we have already acted on. If it is another one, the
    -- passenger has paid twice for one fare: the first charge is reconciled
    -- against payment_ref and this one is not reconciled against anything,
    -- which is exactly what used to leave no trace.
    v_duplicate := v_ref is distinct from _reference;
    v_outcome := case when v_duplicate then 'duplicate' else 'replay' end;
  else
    v_outcome := 'settled';
  end if;

  -- Recorded in the same transaction as the settlement, so the ledger cannot
  -- disagree with the row. `do nothing` on conflict makes a retry free: the
  -- first time we saw this reference is the time worth keeping.
  insert into public.payment_events (
    provider, reference, amount_minor, currency, target_type, target_id, outcome
  )
  values (
    _provider, _reference, _amount_minor, upper(_currency), v_type, v_id, v_outcome
  )
  on conflict (provider, reference) do nothing;

  if v_outcome <> 'settled' then
    return query select v_type, v_id, true, v_duplicate;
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

  return query select v_type, v_id, false, false;
end;
$$;

comment on function public.mark_payment_paid(text, text, bigint, text, text, uuid) is
  'Settles a verified provider charge against the booking / ride request it belongs to, and records it in payment_events. Idempotent on retries. Returns duplicate = true when an already-paid row is presented with a reference other than the one stored — a second charge for one fare, which payment-webhook logs at error level. Raises SQLSTATE 22023 for a payment that can never be valid (unknown reference, wrong currency, short amount) so payment-webhook can answer 422; any other error is left to surface as a 5xx the provider will retry. service_role only. #87 #91';

revoke all on function public.mark_payment_paid(text, text, bigint, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.mark_payment_paid(text, text, bigint, text, text, uuid) to service_role;
