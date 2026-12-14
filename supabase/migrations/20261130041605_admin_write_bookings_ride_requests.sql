-- =========================================================
-- #89  An admin may update a booking or a ride request
--
-- Four places already say an admin can intervene on another operator's
-- work, and one says it cannot:
--
--   * dispatch_ride_request() (20260928150000) has three explicit admin
--     branches — take a request another operator holds, assign a vehicle
--     from another operator's fleet, and act on it at all without the
--     `operator` role.
--   * bookings_guard_customer_update() (20260906135126) returns early for
--     an admin, so the column freeze never applies to one.
--   * ride_requests_guard_customer_update() (20260906135126, carried
--     forward to 20261129143535) does the same.
--   * #32's header (20260930041122) tells an admin to close an unpaid
--     prepay row by cancelling it.
--   * `bookings_update` and `ride_requests_update` (20260917120000) have
--     no admin branch, and nothing since added one — 20261109040509 gave
--     an admin branch only to the *read* policies.
--
-- dispatch_ride_request() is SECURITY INVOKER, so its UPDATE has to
-- satisfy those two policies. An admin who does not also hold `operator`
-- therefore passed every check inside the function and then failed on the
-- UPDATE itself with "new row violates row-level security policy". The
-- three admin branches in the function, and both guard exemptions, were
-- unreachable code promising something the database refused.
--
-- Resolved in favour of the four: an admin can intervene. That is what
-- the RPC was written to do, what both guards were written to allow, and
-- what an admin needs in order to unstick a ride whose operator has gone
-- unreachable — the only reason the admin branches exist.
--
-- Not weakened by this: settle_payment_on_complete() (20260930041122) is
-- a BEFORE UPDATE trigger and is deliberately not exempt for admins, so
-- an admin still cannot mark an unpaid prepay row `completed`; it has to
-- be cancelled or paid first. dispatch_ride_request() still enforces
-- every status transition, the paid-fare freeze and the fare audit row,
-- so an admin acting through the RPC leaves the same trail an operator
-- does.
--
-- Both policies are recreated whole, with the admin branch added in the
-- same position the read policies put it, so the end state is readable in
-- one place. Everything else is unchanged from 20260917120000.
-- =========================================================

-- ---------------------------------------------------------
-- bookings
--
-- Customers may move a pending booking to cancelled; the operator of the
-- vehicle may update freely; an admin may update any booking. Column-level
-- limits for customers are enforced by trg_bookings_guard_customer_update,
-- which already exempts admins.
-- ---------------------------------------------------------
drop policy if exists "bookings_update" on public.bookings;
create policy "bookings_update" on public.bookings for update to authenticated
  using (
    (customer_id = (select auth.uid()) and status = 'pending')
    or public.has_role((select auth.uid()), 'admin')
    or exists (
      select 1 from public.vehicles v
      where v.id = bookings.vehicle_id and v.operator_id = (select auth.uid())
    )
  )
  with check (
    (customer_id = (select auth.uid()) and status in ('pending', 'cancelled'))
    or public.has_role((select auth.uid()), 'admin')
    or exists (
      select 1 from public.vehicles v
      where v.id = bookings.vehicle_id and v.operator_id = (select auth.uid())
    )
  );

-- ---------------------------------------------------------
-- ride_requests
--
-- Customers: awaiting → cancelled only (column limits via
-- trg_ride_requests_guard_customer_update). Operators: their own taken
-- requests, or untaken ones on their routes. Admins: any request, which is
-- what dispatch_ride_request()'s admin branches have always assumed.
-- Transitions are enforced by dispatch_ride_request().
-- ---------------------------------------------------------
drop policy if exists "ride_requests_update" on public.ride_requests;
create policy "ride_requests_update" on public.ride_requests for update to authenticated
  using (
    (customer_id = (select auth.uid()) and status = 'awaiting')
    or public.has_role((select auth.uid()), 'admin')
    or (
      public.has_role((select auth.uid()), 'operator')
      and (
        operator_id = (select auth.uid())
        or (
          operator_id is null
          and (
            route_id is null
            or exists (
              select 1 from public.shuttle_routes r
              where r.id = ride_requests.route_id and r.operator_id = (select auth.uid())
            )
          )
        )
      )
    )
  )
  with check (
    (customer_id = (select auth.uid()) and status in ('awaiting', 'cancelled'))
    or public.has_role((select auth.uid()), 'admin')
    or (
      public.has_role((select auth.uid()), 'operator')
      and (operator_id is null or operator_id = (select auth.uid()))
    )
  );
