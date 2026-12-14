-- =========================================================
-- #41  RLS and privilege tests
--
-- Each test runs in its own transaction as the `authenticated` role with a
-- subject set, then rolls back. Refusals go through tests.denied(), which
-- insists the statement failed for a policy or guard reason — a typo in a
-- test raises undefined_column and fails loudly instead of looking like a
-- pass. psql runs with ON_ERROR_STOP=1, so the first broken rule fails CI.
-- =========================================================

\set ON_ERROR_STOP on

\set OP_A '11111111-1111-1111-1111-111111111111'
\set OP_B '22222222-2222-2222-2222-222222222222'
\set PAX1 '33333333-3333-3333-3333-333333333333'
\set PAX2 '44444444-4444-4444-4444-444444444444'
\set ADMIN '55555555-5555-5555-5555-555555555555'
\set APPLICANT '66666666-6666-6666-6666-666666666666'
\set ROUTE_A 'a2000000-0000-0000-0000-000000000001'
\set STOP_A1 'a3000000-0000-0000-0000-000000000001'
\set STOP_A2 'a3000000-0000-0000-0000-000000000002'
\set VEHICLE_A 'a1000000-0000-0000-0000-000000000001'

-- Both passengers request a ride through the RPC, as the app does.
-- Committed, so the isolation tests below have rows they must not see.
set role authenticated;
select set_config('request.jwt.claim.sub', :'PAX1', false);
select public.create_ride_request(:'ROUTE_A', :'STOP_A1', :'STOP_A2', 2, 'cash', null, 'pax1 ride');
select set_config('request.jwt.claim.sub', :'PAX2', false);
select public.create_ride_request(:'ROUTE_A', :'STOP_A1', :'STOP_A2', 1, 'prepay', null, 'pax2 ride');
reset role;
select set_config('request.jwt.claim.sub', '', false);

-- Real ids, read outside RLS, so a test acting as someone who cannot see
-- the row still passes it a row that exists.
select id as req1 from public.ride_requests where notes = 'pax1 ride' \gset
select id as req2 from public.ride_requests where notes = 'pax2 ride' \gset

-- ---------------------------------------------------------
-- The fare stored is the fare the route charges
-- ---------------------------------------------------------
do $$
declare v_total numeric; v_fare numeric; v_rate numeric; v_seats int;
begin
  select total_price, fare_per_seat, tax_rate, passengers
    into v_total, v_fare, v_rate, v_seats
  from public.ride_requests where notes = 'pax1 ride';
  assert v_fare = 18, format('seat fare should come from route_fares, got %s', v_fare);
  assert v_total = round(v_fare * v_seats * (1 + v_rate / 100), 2),
    format('total should be seats x fare + tax, got %s', v_total);
end $$;

-- ---------------------------------------------------------
-- Passenger isolation
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  do $$
  begin
    assert (select count(*) from public.ride_requests) = 1,
      'a passenger must see only their own ride requests';
    assert (select notes from public.ride_requests) = 'pax1 ride', 'and it must be theirs';
    assert (select count(*) from public.profiles) = 1,
      'a passenger must see only their own profile';
  end $$;
rollback;

begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX2', true);
  do $$
  declare v_pax bigint;
  begin
    select coalesce(sum(total_passengers), 0) into v_pax from public.get_passenger_queue();
    assert v_pax = 1, format('get_passenger_queue must not leak other passengers, saw %s', v_pax);
  end $$;
rollback;

-- ---------------------------------------------------------
-- A passenger may cancel, and nothing else
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  select tests.denied(format('update public.ride_requests set status = ''confirmed'' where id = %L', :'req1'));
  select tests.denied(format('update public.ride_requests set status = ''completed'' where id = %L', :'req1'));
  do $$
  begin
    update public.ride_requests set status = 'cancelled'
    where id = (select id from public.ride_requests);
    assert (select status from public.ride_requests) = 'cancelled',
      'a passenger must be able to cancel while awaiting';
  end $$;
rollback;

-- ---------------------------------------------------------
-- A passenger cannot rewrite the money  (the hole #57 closed)
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  select tests.denied(format('update public.ride_requests set total_price = 0 where id = %L', :'req1'));
  select tests.denied(format('update public.ride_requests set fare_per_seat = 1 where id = %L', :'req1'));
  select tests.denied(format('update public.ride_requests set subtotal = 0, tax_amount = 0 where id = %L', :'req1'));
  select tests.denied(format('update public.ride_requests set payment_status = ''paid'' where id = %L', :'req1'));
  select tests.denied(format('update public.ride_requests set passengers = 20 where id = %L', :'req1'));
  select tests.denied(format('update public.ride_requests set customer_id = %L where id = %L', :'PAX2', :'req1'));
  -- #88: the provider reference is the only link between a ride and the money
  -- in the provider's dashboard. 20260928150000 dropped these two from the
  -- guard by recreating it without them; the booking guard always had them.
  select tests.denied(format('update public.ride_requests set payment_ref = ''forged'' where id = %L', :'req1'));
  select tests.denied(format('update public.ride_requests set payment_provider = ''stripe'' where id = %L', :'req1'));
rollback;

-- #88  A paid ride is still `awaiting` until an operator confirms it, so the
-- customer UPDATE policy still applies to it. Clearing the reference there was
-- the reachable version of the hole: payment_status stays 'paid' with nothing
-- left to reconcile it against.
begin;
  update public.ride_requests
     set payment_method = 'prepay', payment_status = 'paid',
         payment_provider = 'paystack', payment_ref = 'ref-88-0000'
   where notes = 'pax1 ride';
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  select tests.denied(format('update public.ride_requests set payment_ref = null, payment_provider = null where id = %L', :'req1'));
  do $$
  begin
    assert (select payment_ref from public.ride_requests where notes = 'pax1 ride') = 'ref-88-0000',
      'the reference on a paid ride survives a passenger write';
  end $$;
rollback;

-- A passenger must not reach another passenger's row at all.
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  do $$
  begin
    assert (select count(*) from public.ride_requests where notes = 'pax2 ride') = 0,
      'another passenger''s ride must be invisible';
  end $$;
rollback;

-- ---------------------------------------------------------
-- Rides and bookings are created only through their RPCs
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  select tests.denied(format($q$
    insert into public.ride_requests
      (customer_id, route_id, origin_name, origin_lat, origin_lng,
       destination_name, destination_lat, destination_lng, passengers, total_price)
    values (%L, %L, 'Rank A', -26.2, 28.04, 'Mall B', -26.1, 28.05, 1, 0)
  $q$, :'PAX1', :'ROUTE_A'));
  select tests.denied(format($q$
    insert into public.bookings
      (vehicle_id, customer_id, customer_name, customer_email, customer_phone,
       passengers, start_date, time, duration, total_price)
    values (%L, %L, 'Pax One', 'p@e.com', '0833330000', 1, current_date + 1, '08:00', 2, 1)
  $q$, :'VEHICLE_A', :'PAX1'));
rollback;

-- ---------------------------------------------------------
-- create_booking prices the booking itself
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  do $$
  declare v_id uuid; v_total numeric; v_expected numeric;
  begin
    v_id := public.create_booking(
      'a1000000-0000-0000-0000-000000000001', 'Pax One', 'p@e.com', '0833330000',
      2, current_date + 1, '08:00', 3,
      '[{"address":"Rank A","type":"pickup"},{"address":"Mall B","type":"dropoff"}]'::jsonb);
    select total_price into v_total from public.bookings where id = v_id;
    select (public.calculate_booking_price('a1000000-0000-0000-0000-000000000001', 3, 2, 0)
            ->> 'finalTotal')::numeric into v_expected;
    assert v_total = v_expected,
      format('booking total %s should equal the priced total %s', v_total, v_expected);
    assert v_total > 0, 'a priced booking cannot be free';
  end $$;
rollback;

-- ---------------------------------------------------------
-- Operators are scoped to their own routes
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'OP_B', true);
  do $$
  begin
    assert (select count(*) from public.ride_requests) = 0,
      'an operator must not see requests on another operator''s route';
  end $$;
  select tests.denied(format('select public.dispatch_ride_request(%L, ''confirmed'')', :'req1'));
  select tests.denied(format('select public.dispatch_ride_request(%L, null, null, 5, ''undercut'')', :'req1'));
  select tests.denied(format($q$
    insert into public.route_fares (route_id, fare_per_seat, effective_from)
    values (%L, 1, current_date)
  $q$, :'ROUTE_A'));
  -- An UPDATE whose USING clause hides the row is a no-op, not an error:
  -- the row is simply not visible to change. Assert that nothing moved.
  do $$
  declare v_n integer;
  begin
    update public.shuttle_routes set name = 'hijacked'
    where id = 'a2000000-0000-0000-0000-000000000001';
    get diagnostics v_n = row_count;
    assert v_n = 0, 'an operator must not rename another operator''s route';
  end $$;
rollback;

begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'OP_A', true);
  do $$
  begin
    assert (select count(*) from public.ride_requests) = 2,
      'the route''s operator must see both requests on it';
  end $$;
rollback;

-- ---------------------------------------------------------
-- The owning operator can dispatch, and the state machine holds
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'OP_A', true);
  select tests.denied(format('select public.dispatch_ride_request(%L, ''completed'')', :'req1'));
  do $$
  declare v_row public.ride_requests;
  begin
    v_row := public.dispatch_ride_request(
      (select id from public.ride_requests where notes = 'pax1 ride'), 'confirmed');
    assert v_row.status = 'confirmed', 'the operator can confirm';
    assert v_row.operator_id = '11111111-1111-1111-1111-111111111111',
      'confirming takes ownership of the request';
  end $$;
  select tests.denied(format('select public.dispatch_ride_request(%L, ''in_progress'')', :'req1'));
  do $$
  declare v_row public.ride_requests;
  begin
    v_row := public.dispatch_ride_request((select id from public.ride_requests where notes = 'pax1 ride'), null, 'a1000000-0000-0000-0000-000000000001');
    assert v_row.vehicle_id is not null, 'the operator can assign their own vehicle';
    v_row := public.dispatch_ride_request((select id from public.ride_requests where notes = 'pax1 ride'), 'in_progress');
    assert v_row.started_at is not null, 'starting stamps started_at';
    v_row := public.dispatch_ride_request((select id from public.ride_requests where notes = 'pax1 ride'), 'completed');
    assert v_row.completed_at is not null, 'completing stamps completed_at';
    assert v_row.payment_status = 'paid', 'a cash ride settles on completion';
  end $$;
  select tests.denied(format('select public.dispatch_ride_request(%L, null, null, 25, ''too late'')', :'req1'));
rollback;

-- ---------------------------------------------------------
-- A fare correction is recorded; nobody else can write one
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'OP_A', true);
  do $$
  declare v_row public.ride_requests; v_n integer;
  begin
    v_row := public.dispatch_ride_request((select id from public.ride_requests where notes = 'pax1 ride'), null, null, 25, 'association increase');
    assert v_row.fare_per_seat = 25, 'the corrected fare is stored';
    assert v_row.total_price = round(25 * v_row.passengers * (1 + v_row.tax_rate / 100), 2),
      'the total is recomputed from the new fare';
    select count(*) into v_n from public.ride_request_fare_adjustments
    where ride_request_id = v_row.id;
    assert v_n = 1, 'the correction is recorded';
  end $$;
  select tests.denied(format('select public.dispatch_ride_request(%L, null, null, 30, '''')', :'req1'));
  select tests.denied(format('select public.dispatch_ride_request(%L, null, null, -1, ''negative'')', :'req1'));
rollback;

begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  select tests.denied(format($q$
    insert into public.ride_request_fare_adjustments
      (ride_request_id, changed_by, new_fare_per_seat, new_total, currency, reason)
    values (%L, %L, 0, 0, 'ZAR', 'forged')
  $q$, :'req1', :'PAX1'));
rollback;

-- ---------------------------------------------------------
-- #38  Operating is granted, never taken
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'APPLICANT', true);
  do $$
  declare v_n integer;
  begin
    assert not public.has_role('66666666-6666-6666-6666-666666666666', 'operator'),
      'signing up as an operator must not grant the role';
    assert public.has_role('66666666-6666-6666-6666-666666666666', 'customer'),
      'the account is a working passenger account while it waits';
    assert (select count(*) from public.operator_applications) = 1,
      'an applicant sees their own application and nobody else''s';
    assert (select status from public.operator_applications) = 'pending',
      'and it is still waiting';

    -- No UPDATE policy exists, so the row is simply not there to update.
    -- Postgres reports that as zero rows, not as an error.
    update public.operator_applications set status = 'approved';
    get diagnostics v_n = row_count;
    assert v_n = 0, 'an applicant cannot approve their own application';
  end $$;
  select tests.denied(format(
    $q$insert into public.user_roles (user_id, role) values (%L, 'operator')$q$, :'APPLICANT'));
  select tests.denied(format(
    $q$select public.review_operator_application(%L, true)$q$, :'APPLICANT'));
rollback;

-- An operator is not an admin: deciding applications is admin-only.
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'OP_A', true);
  do $$
  begin
    assert (select count(*) from public.operator_applications) = 1,
      'an operator sees only their own application';
  end $$;
  select tests.denied(format(
    $q$select public.review_operator_application(%L, true)$q$, :'APPLICANT'));
rollback;

begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'ADMIN', true);
  do $$
  declare v_row public.operator_applications;
  begin
    assert (select count(*) from public.operator_applications) = 3,
      'an admin sees every application: two already operating, one pending';

    v_row := public.review_operator_application('66666666-6666-6666-6666-666666666666', true);
    assert v_row.status = 'approved', 'the decision is recorded';
    assert v_row.decided_at is not null, 'with when it was made';
    assert v_row.decided_by = '55555555-5555-5555-5555-555555555555', 'and who made it';
    assert public.has_role('66666666-6666-6666-6666-666666666666', 'operator'),
      'approving is what grants the operator role';
  end $$;
  -- Decided once, decided for good.
  select tests.denied(format(
    $q$select public.review_operator_application(%L, false, 'changed my mind')$q$, :'APPLICANT'));
rollback;

begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'ADMIN', true);
  -- A rejection without a reason, and a decision on an account that never applied.
  select tests.denied(format(
    $q$select public.review_operator_application(%L, false, '  ')$q$, :'APPLICANT'));
  select tests.denied(format(
    $q$select public.review_operator_application(%L, true)$q$, :'PAX1'));
  do $$
  declare v_row public.operator_applications;
  begin
    v_row := public.review_operator_application(
      '66666666-6666-6666-6666-666666666666', false, 'No operating licence on file');
    assert v_row.status = 'rejected', 'the refusal is recorded';
    assert v_row.decision_note = 'No operating licence on file', 'with the reason the applicant reads';
    assert not public.has_role('66666666-6666-6666-6666-666666666666', 'operator'),
      'a rejected applicant is granted nothing';
  end $$;
rollback;

-- ---------------------------------------------------------
-- #38  An admin reads every booking; an operator still does not
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  select public.create_booking(
    :'VEHICLE_A', 'Pax One', 'p@e.com', '0833330000',
    2, current_date + 1, '08:00', 3,
    '[{"address":"Rank A","type":"pickup"},{"address":"Mall B","type":"dropoff"}]'::jsonb);

  select set_config('request.jwt.claim.sub', :'OP_B', true);
  do $$
  begin
    assert (select count(*) from public.bookings) = 0,
      'an operator must not see a booking on another operator''s vehicle';
    assert (select count(*) from public.booking_stops) = 0, 'nor its stops';
  end $$;

  select set_config('request.jwt.claim.sub', :'ADMIN', true);
  do $$
  begin
    assert (select count(*) from public.bookings) = 1, 'an admin sees every booking';
    assert (select count(*) from public.booking_stops) = 2, 'and every booking stop';
  end $$;
rollback;

-- ---------------------------------------------------------
-- Role enumeration, anonymous access
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  do $$
  begin
    assert public.has_role('33333333-3333-3333-3333-333333333333', 'customer'),
      'a user can ask about their own role';
    assert not public.has_role('55555555-5555-5555-5555-555555555555', 'admin'),
      'has_role must not reveal who the admins are';
    assert not public.has_role('11111111-1111-1111-1111-111111111111', 'operator'),
      'nor who the operators are';
  end $$;
rollback;

begin;
  set local role anon;
  -- EXECUTE was revoked from anon explicitly, so these raise.
  select tests.denied('select public.get_passenger_queue()');
  select tests.denied('select public.has_role(''55555555-5555-5555-5555-555555555555'', ''admin'')');
  -- Tables are granted to anon (as on Supabase) but every policy is `to
  -- authenticated`, so an anonymous reader matches nothing and sees nothing.
  do $$
  begin
    assert (select count(*) from public.ride_requests) = 0, 'anon must read no ride requests';
    assert (select count(*) from public.shuttle_routes) = 0, 'anon must read no routes';
    assert (select count(*) from public.profiles) = 0, 'anon must read no profiles';
    assert (select count(*) from public.route_fares) = 0, 'anon must read no fares';
  end $$;
rollback;

-- ---------------------------------------------------------
-- Vehicle images (storage): public read, operator write, own prefix only
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'OP_A', true);
  -- Operator A may write under their own uuid prefix.
  insert into storage.objects (bucket_id, name)
  values ('vehicle-images', :'OP_A' || '/quantum.jpg');
  do $$
  begin
    assert (select count(*) from storage.objects
            where bucket_id = 'vehicle-images') = 1, 'the operator sees their own object';
  end $$;
  -- But not under anyone else's, and not into a bucket of their own making.
  select tests.denied(format(
    'insert into storage.objects (bucket_id, name) values (''vehicle-images'', %L)',
    :'OP_B' || '/quantum.jpg'));
  select tests.denied(
    'insert into storage.buckets (id, name) values (''mine'', ''mine'')');
rollback;

begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  -- A passenger is not an operator, so their own prefix does not help them.
  select tests.denied(format(
    'insert into storage.objects (bucket_id, name) values (''vehicle-images'', %L)',
    :'PAX1' || '/anything.jpg'));
rollback;

begin;
  -- Operator A's photo, written by the platform the way an upload would.
  insert into storage.objects (bucket_id, name)
  values ('vehicle-images', :'OP_A' || '/quantum.jpg');
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'OP_B', true);
  do $$
  declare v_n integer;
  begin
    -- Operator B can read it — the bucket is public, the listing is public.
    assert (select count(*) from storage.objects
            where bucket_id = 'vehicle-images') = 1, 'vehicle images are readable by anyone';
    -- Deleting it is a no-op rather than an error: the USING clause hides the
    -- row from the DELETE, so nothing matches.
    delete from storage.objects where bucket_id = 'vehicle-images';
    get diagnostics v_n = row_count;
    assert v_n = 0, 'an operator must not delete another operator''s photo';
    update storage.objects set name = '22222222-2222-2222-2222-222222222222/stolen.jpg'
    where bucket_id = 'vehicle-images';
    get diagnostics v_n = row_count;
    assert v_n = 0, 'nor move it into their own folder';
  end $$;
rollback;

begin;
  set local role anon;
  -- Anonymous writers have the grant but match no INSERT policy.
  select tests.denied(
    'insert into storage.objects (bucket_id, name) values (''vehicle-images'', ''x/y.jpg'')');
rollback;

begin;
  -- A signed-out passenger browsing the fleet still has to see the photos.
  insert into storage.objects (bucket_id, name)
  values ('vehicle-images', :'OP_A' || '/quantum.jpg');
  set local role anon;
  do $$
  begin
    assert (select count(*) from storage.objects
            where bucket_id = 'vehicle-images') = 1, 'anon must be able to read vehicle images';
  end $$;
rollback;

-- ---------------------------------------------------------
-- Admins see across operators
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'ADMIN', true);
  do $$
  begin
    assert (select count(*) from public.ride_requests) = 2, 'an admin sees every ride request';
    assert public.has_role('11111111-1111-1111-1111-111111111111', 'operator'),
      'an admin may ask about anyone''s role';
  end $$;
rollback;

-- ---------------------------------------------------------
-- #87  A payment that can never be valid raises 22023, and only that
--
-- payment-webhook answers 422 for 22023 and 5xx for anything else, so the
-- provider stops retrying a bad payment and keeps retrying a blip. If these
-- stop raising 22023, a real refusal gets retried forever; if something else
-- starts raising it, a lost payment is silently accepted as rejected.
-- ---------------------------------------------------------
begin;
  -- A prepay ride with a checkout already started, as start_payment leaves it.
  update public.ride_requests
     set payment_method = 'prepay', payment_status = 'pending',
         payment_provider = 'paystack', payment_ref = 'ref-87-0000',
         total_price = 100, currency = 'ZAR'
   where notes = 'pax1 ride';

  set local role service_role;
  do $$
  declare v_state text; v_paid boolean;
  begin
    begin
      perform public.mark_payment_paid('paystack', 'ref-87-0000', 9999, 'ZAR');
      assert false, 'a payment short of the fare must be refused';
    exception when others then v_state := sqlstate;
    end;
    assert v_state = '22023', format('a short payment must raise 22023, got %s', v_state);

    begin
      perform public.mark_payment_paid('paystack', 'no-such-reference');
      assert false, 'an unknown reference must be refused';
    exception when others then v_state := sqlstate;
    end;
    assert v_state = '22023', format('an unknown reference must raise 22023, got %s', v_state);

    begin
      perform public.mark_payment_paid('paystack', 'ref-87-0000', 10000, 'USD');
      assert false, 'a payment in another currency must be refused';
    exception when others then v_state := sqlstate;
    end;
    assert v_state = '22023', format('a currency mismatch must raise 22023, got %s', v_state);

    -- The exact fare settles, and a replay of it is idempotent rather than an error.
    select already_paid into v_paid
      from public.mark_payment_paid('paystack', 'ref-87-0000', 10000, 'ZAR');
    assert v_paid = false, 'the first good webhook settles the ride';
    select already_paid into v_paid
      from public.mark_payment_paid('paystack', 'ref-87-0000', 10000, 'ZAR');
    assert v_paid = true, 'a retried webhook is idempotent, not an error';
  end $$;
rollback;

-- ---------------------------------------------------------
-- #89  An admin may act on another operator's ride request and booking
--
-- dispatch_ride_request() is SECURITY INVOKER, so its three admin branches
-- only work if the UPDATE policy has one too. :'ADMIN' holds `admin` and
-- not `operator`, which is exactly the account that used to pass every
-- check inside the function and then fail on the UPDATE itself. Both
-- directions are asserted: the admin gets through, and an operator with no
-- claim on the row still does not.
-- ---------------------------------------------------------
begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'ADMIN', true);
  do $$
  declare v_row public.ride_requests;
  begin
    -- req1 is pax1's awaiting cash ride on OP_A's route, held by nobody.
    v_row := public.dispatch_ride_request(
      (select id from public.ride_requests where notes = 'pax1 ride'), 'confirmed');
    assert v_row.status = 'confirmed', 'an admin may confirm another operator''s ride request';

    -- And a fare correction, which writes the audit row as well as the request.
    v_row := public.dispatch_ride_request(v_row.id, null, null, 11, 'operator unreachable');
    assert v_row.fare_per_seat = 11, 'an admin may correct the fare';
    assert (select count(*) from public.ride_request_fare_adjustments
            where ride_request_id = v_row.id
              and changed_by = '55555555-5555-5555-5555-555555555555') = 1,
      'and the correction is audited against the admin';
  end $$;
rollback;

begin;
  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  select public.create_booking(
    :'VEHICLE_A', 'Pax One', 'p@e.com', '0833330000',
    2, current_date + 1, '08:00', 3,
    '[{"address":"Rank A","type":"pickup"},{"address":"Mall B","type":"dropoff"}]'::jsonb);

  -- OP_B owns neither the vehicle nor the booking: the policy hides the row,
  -- so the UPDATE matches nothing rather than raising.
  select set_config('request.jwt.claim.sub', :'OP_B', true);
  do $$
  declare v_n int;
  begin
    update public.bookings set status = 'cancelled';
    get diagnostics v_n = row_count;
    assert v_n = 0, 'an operator must not update a booking on another operator''s vehicle';
  end $$;

  select set_config('request.jwt.claim.sub', :'ADMIN', true);
  do $$
  declare v_n int;
  begin
    update public.bookings set status = 'cancelled';
    get diagnostics v_n = row_count;
    assert v_n = 1, 'an admin may update any booking';
    assert (select status from public.bookings) = 'cancelled', 'and the change sticks';
  end $$;
rollback;

-- ---------------------------------------------------------
-- #32 still holds for an admin: the write access added by #89 does not
-- make an unpaid prepay row completable. The money either arrived or it
-- did not, and cancelling is the way out.
-- ---------------------------------------------------------
begin;
  update public.ride_requests
     set payment_method = 'prepay', payment_status = 'pending', status = 'in_progress',
         vehicle_id = :'VEHICLE_A', operator_id = :'OP_A'
   where notes = 'pax1 ride';

  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'ADMIN', true);
  select tests.denied(format(
    'select public.dispatch_ride_request(%L, ''completed'')',
    (select id from public.ride_requests where notes = 'pax1 ride')));
  do $$
  declare v_row public.ride_requests;
  begin
    v_row := public.dispatch_ride_request(
      (select id from public.ride_requests where notes = 'pax1 ride'), 'cancelled');
    assert v_row.status = 'cancelled', 'but an admin may cancel it, as #32''s header says';
  end $$;
rollback;

-- ---------------------------------------------------------
-- #91  A second charge for one fare is recorded and flagged, not swallowed
--
-- mark_payment_paid() has to stay idempotent for a provider retry and still
-- tell a retry apart from a genuine double payment. The difference is the
-- reference: a retry carries the one stored on the row, a second charge
-- carries the older one start_payment overwrote while it was still live at
-- the provider. Before #91 both answered already_paid = true and 200 OK, and
-- nothing was written down.
--
-- Run as the session role rather than service_role: the function is SECURITY
-- DEFINER either way, and the ledger is admin-read-only, so service_role --
-- which has no BYPASSRLS in this shim -- cannot see the rows it just wrote.
-- #87 already pins that service_role may call it; the block below pins who
-- may read it.
-- ---------------------------------------------------------
begin;
  -- A prepay ride whose passenger abandoned checkout ref-91-r1 and started
  -- ref-91-r2, which is what the row now carries, as start_payment leaves it.
  update public.ride_requests
     set payment_method = 'prepay', payment_status = 'pending',
         payment_provider = 'paystack', payment_ref = 'ref-91-r2',
         total_price = 500, currency = 'ZAR'
   where notes = 'pax1 ride';

  do $$
  declare
    v_ride uuid;
    v_paid boolean;
    v_dup boolean;
  begin
    select id into v_ride from public.ride_requests where notes = 'pax1 ride';

    -- The newer checkout is paid: found by reference, settles the ride.
    select already_paid, duplicate into v_paid, v_dup
      from public.mark_payment_paid('paystack', 'ref-91-r2', 50000, 'ZAR',
                                    'ride_request', v_ride);
    assert v_paid = false and v_dup = false, 'the newer checkout settles the ride';

    -- The provider retries that same webhook. Still a replay, still not an
    -- error, and it must not append a second ledger row.
    select already_paid, duplicate into v_paid, v_dup
      from public.mark_payment_paid('paystack', 'ref-91-r2', 50000, 'ZAR',
                                    'ride_request', v_ride);
    assert v_paid = true and v_dup = false, 'a retried webhook is a replay, not a duplicate';

    -- The passenger goes back to the abandoned tab and pays that too. The
    -- lookup by (paystack, ref-91-r1) misses, the metadata fallback finds the
    -- ride, and it is already paid under the *other* reference.
    select already_paid, duplicate into v_paid, v_dup
      from public.mark_payment_paid('paystack', 'ref-91-r1', 50000, 'ZAR',
                                    'ride_request', v_ride);
    assert v_paid = true, 'a second charge does not re-settle the ride';
    assert v_dup = true, 'a second charge under another reference is a duplicate';

    -- The record that did not exist: both charges, named for what they were.
    assert (select count(*) from public.payment_events where target_id = v_ride) = 2,
      format('both charges must be recorded exactly once each, saw %s',
             (select count(*) from public.payment_events where target_id = v_ride));
    assert (select outcome from public.payment_events where reference = 'ref-91-r2') = 'settled',
      'the charge that settled the ride is recorded as settled';
    assert (select outcome from public.payment_events where reference = 'ref-91-r1') = 'duplicate',
      'the second charge is recorded as a duplicate';
    assert (select amount_minor from public.payment_events where reference = 'ref-91-r1') = 50000,
      'the amount is recorded, so the refund is for a known number';
    assert (select target_type from public.payment_events where reference = 'ref-91-r1') = 'ride_request',
      'and what it was a charge for';
    assert (select payment_ref from public.ride_requests where id = v_ride) = 'ref-91-r2',
      'a duplicate must not repoint the ride at the charge nobody reconciled';
  end $$;
rollback;

-- ---------------------------------------------------------
-- #91  The ledger is written by mark_payment_paid() alone, and read by
-- admins alone: it carries provider references for every charge on the
-- platform, and reconciling a double charge is the only reason to read it.
-- ---------------------------------------------------------
begin;
  update public.ride_requests
     set payment_method = 'prepay', payment_status = 'pending',
         payment_provider = 'paystack', payment_ref = 'ref-91-acl',
         total_price = 500, currency = 'ZAR'
   where notes = 'pax1 ride';
  select public.mark_payment_paid('paystack', 'ref-91-acl', 50000, 'ZAR');

  set local role authenticated;
  select set_config('request.jwt.claim.sub', :'PAX1', true);
  do $$
  begin
    assert (select count(*) from public.payment_events) = 0,
      'a passenger must not read the payment ledger, not even their own charges';
  end $$;
  -- No INSERT policy, so forging a charge raises.
  select tests.denied('insert into public.payment_events (provider, reference, outcome) values (''paystack'', ''forged'', ''settled'')');
  -- No UPDATE or DELETE policy either, but those match no rows rather than
  -- raising, so the proof is the admin assertion below: the charge is still
  -- there, still recorded as what it was.
  update public.payment_events set outcome = 'replay';
  delete from public.payment_events;

  select set_config('request.jwt.claim.sub', :'OP_A', true);
  do $$
  begin
    assert (select count(*) from public.payment_events) = 0,
      'an operator settles fares through their own rides, not through the ledger';
  end $$;

  select set_config('request.jwt.claim.sub', :'ADMIN', true);
  do $$
  begin
    assert (select count(*) from public.payment_events) = 1,
      'an admin reads the ledger - reconciling a double charge is the point of it';
    assert (select count(*) from public.payment_events
            where provider = 'paystack' and reference = 'ref-91-acl') = 1,
      'a passenger cannot erase a payment event';
    assert (select outcome from public.payment_events
            where provider = 'paystack' and reference = 'ref-91-acl') = 'settled',
      'a passenger cannot rewrite a payment event';
  end $$;
rollback;

\echo 'RLS tests passed'
