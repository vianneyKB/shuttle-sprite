# ShuttleBook

ShuttleBook is a geospatial shuttle platform: operators define routes and stops on a map; passengers view routes, request rides between stops, and book fleet vehicles. Built with **React + Vite**, **Leaflet**, and **Supabase**.

## Features

| Area | Capability |
|------|------------|
| **Passenger** | Interactive route map (Leaflet), ride requests between stops, fleet booking, **My rides** (requests + bookings) |
| **Passenger** | Payment choice: **cash on board** or **pay in advance**; **Pay now** on any unpaid prepay ride or booking |
| **Operator** | Route CRUD with ordered stops (LineString geometry); stop names prefilled from OpenStreetMap (Nominatim reverse geocoding) |
| **Operator** | **Passenger queue** — awaiting passengers grouped by origin → destination |
| **Operator** | Fleet management, booking workflow, dashboard stats |
| **Operator** | **Complete settles the fare** — a prepay ride or booking cannot be completed while unpaid; completing a cash one records the fare as collected |
| **Operator** | **Pricing & tax settings** — currency (ISO 4217), tax rate/label, tax-inclusive pricing, per-stop fee; all snapshotted onto each booking |
| **Admin** | **Operator approval** — sign-up files an application, an admin grants the operator role; read-only view of every booking and ride request |
| **Operator** | **Payment provider** — Paystack or Stripe, per operator; passengers are sent to whichever checkout their operator settles with |
| **Backend** | Supabase Auth, RLS, `create_booking` + `calculate_booking_price` RPCs (server-side pricing), `get_passenger_queue` RPC |

## Tech stack

- React 18+, TypeScript, Vite, TanStack Query, React Hook Form, Zod
- react-leaflet + OpenStreetMap tiles
- shadcn/ui, Tailwind CSS
- Supabase (Postgres, Auth)

## Local setup

```sh
npm install
cp .env.example .env   # add VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY
npm run dev
```

Then open **http://localhost:8080/**. In development the app is served from the root path (`base: '/'`), so no `/shuttle-sprite/` prefix is needed locally.

Apply **all** SQL migrations in `supabase/migrations/` to your Supabase project (in filename order), including `20260515120000_shuttle_routes_and_operator.sql`. Missing migrations will break the routes map, pricing, and the passenger queue RPCs.

### Environment

| Variable | Description |
|----------|-------------|
| `VITE_SUPABASE_URL` | Supabase project URL |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Supabase anon key |
| `VITE_NOMINATIM_EMAIL` | Optional. Contact address sent with each reverse-geocode lookup, as the [Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/) asks |
| `VITE_NOMINATIM_URL` | Optional. Own Nominatim reverse endpoint; defaults to `https://nominatim.openstreetmap.org/reverse` |
| `VITE_SITE_URL` | Optional. Public origin the canonical / Open Graph URLs are built from, base path included. Unset uses the origin the page is served from; see **Canonical URLs** under Deploy |
| `VITE_SENTRY_DSN` | Optional. Sentry DSN for crash reporting. Unset (the default) means nothing is reported and no requests are made |
| `VITE_SENTRY_ENVIRONMENT` | Optional. Label on reported events; defaults to the Vite mode |
| `VITE_SENTRY_RELEASE` | Optional. Version reported events are tagged with, e.g. the commit sha |

### Error reporting

A top-level error boundary (`src/components/layout/ErrorBoundary.tsx`) catches render
errors and shows a fallback with a Reload button rather than a blank screen. Crashes,
uncaught errors and unhandled rejections go to Sentry when `VITE_SENTRY_DSN` is set;
with no DSN the reporter is inert.

Reports are posted straight to Sentry's envelope endpoint (`src/lib/errorReporting.ts`),
so there is no SDK in the bundle. Query strings and hashes are stripped from reported
URLs — Supabase recovery links carry access tokens there — and no user identity is sent.

## Routes

| Path | Role | Description |
|------|------|-------------|
| `/` | Authenticated | Passenger home (map, fleet, my rides) |
| `/profile` | Authenticated | Your name and mobile number |
| `/operator` | Operator or admin | Operator dashboard |
| `/admin` | Admin | Operator applications, every booking, every ride request |
| `/vendor` | — | Redirects to `/operator` |
| `/auth` | Public | Sign in / sign up |

Sign up as **Passenger** or **Operator**. Operators manage routes, fleet, bookings, and the passenger queue.

Choosing **Operator** at sign-up files an application rather than granting the role: the account
starts as a working passenger account and an admin approves it at `/admin`. The `admin` role is
not self-serve either — grant the first one directly in the database:

```sql
insert into public.user_roles (user_id, role)
values ('<auth.users.id>', 'admin')
on conflict do nothing;
```

## Project layout

```
src/
  components/
    layout/       PageShell, Header, LazyFallback (code-split placeholders)
    map/          RouteMap, RideRequestModal
    customer/     RoutesMapPanel, MyRides, fleet booking
    operator/     RouteManagement, PassengerQueue, dashboard
  hooks/          useRoutes, useRideRequests, useBookings, useVehicles
supabase/migrations/
supabase/functions/
  _shared/        provider adapter, minor-unit conversion, HTTP helpers
  create-checkout-session/
  payment-webhook/
```

## Payments (Edge Functions)

Prepay bookings and ride requests are paid on a provider-hosted checkout page.
**Paystack** and **Stripe** both have adapters in
`supabase/functions/_shared/providers/`; a third drops in there without
changing either function.

| Function | Auth | What it does |
|----------|------|--------------|
| `create-checkout-session` | Passenger JWT | Verifies the caller owns the booking / ride request and still owes money, reads the amount **and the provider** from the database, and returns that provider's checkout URL. |
| `payment-webhook` | Provider signature (`verify_jwt = false`) | Attributes the call by its signature header, verifies the HMAC over the raw body against that provider's secret, then sets `payment_status = 'paid'`. Idempotent and amount-checked. |

The client never sends an amount, and never names a provider: it posts
`{ "targetType": "booking" | "ride_request", "targetId": "<uuid>" }`.

### Who takes the card

Each operator picks their own checkout on the operator **Pricing** tab, stored
as `operator_settings.payment_provider`. `start_payment()`
resolves it from the operator who owns the vehicle (bookings) or the route
(ride requests), so one deployment can serve a Paystack operator in
Johannesburg and a Stripe operator in Lisbon. `PAYMENT_PROVIDER` is only the
fallback for an operator with no settings row.

Both webhooks use the one `payment-webhook` URL: Paystack signs with
`x-paystack-signature` and Stripe with `stripe-signature`, which is how the
function knows whose secret to verify against.

**Pay now** appears on **My rides** for any prepay ride or booking still marked
`pending` with an amount owing. It calls `create-checkout-session` and sends the
passenger to the provider's page. The provider returns them to
`PAYMENT_CALLBACK_URL` with the reference in the query string; the app reads it,
clears it from the address bar, checks the row's `payment_status` (re-checking
for a few seconds, because the webhook can land after the redirect) and toasts
the result. So `PAYMENT_CALLBACK_URL` must point at the app's passenger home —
the page that renders **My rides** — not at an Edge Function.

Cash is settled on board instead: completing a cash ride or booking sets
`payment_status = 'paid'`. Completing a **prepay** row while it is still unpaid
is refused by `settle_payment_on_complete()` on both tables, so neither the
dispatch RPC nor a raw `UPDATE` can close a fare nobody paid.

### Deploy and configure

```sh
supabase functions deploy create-checkout-session
supabase functions deploy payment-webhook

# Paystack operators
supabase secrets set PAYSTACK_SECRET_KEY=sk_test_xxx
# Stripe operators
supabase secrets set STRIPE_SECRET_KEY=sk_test_xxx
supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_xxx

supabase secrets set PAYMENT_CALLBACK_URL=https://<user>.github.io/shuttle-sprite/
# optional; the fallback for an operator with no settings row
supabase secrets set PAYMENT_PROVIDER=paystack
```

Set only the secrets for the providers your operators actually use: a provider
with no key is refused at checkout and never silently swapped.

Then register the same URL —
`https://<project-ref>.functions.supabase.co/payment-webhook` — in each
dashboard you use: Paystack under **Settings → API Keys & Webhooks**, Stripe
under **Developers → Webhooks**, subscribed to
`checkout.session.completed` and `checkout.session.async_payment_succeeded`.

| Secret | Where | Description |
|--------|-------|-------------|
| `PAYSTACK_SECRET_KEY` | Supabase Edge Function secret | Signs API calls and verifies webhook signatures. Use a `sk_test_` key until go-live. |
| `STRIPE_SECRET_KEY` | Supabase Edge Function secret | Creates Checkout Sessions. `sk_test_…` until go-live. |
| `STRIPE_WEBHOOK_SECRET` | Supabase Edge Function secret | The endpoint signing secret (`whsec_…`) Stripe shows when you add the webhook. Separate from the API key, and required for Stripe webhooks to be accepted. |
| `PAYMENT_CALLBACK_URL` | Supabase Edge Function secret | Where the provider returns the passenger after paying. Server-side only, so a caller cannot redirect elsewhere. |
| `PAYMENT_PROVIDER` | Supabase Edge Function secret (optional) | Fallback provider for an operator with no settings row; `paystack` by default. |

`SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are injected
by the platform — do not set them yourself.

## Scripts

| Command | Purpose |
|---------|---------|
| `npm run dev` | Dev server at http://localhost:8080/ |
| `npm run build` | Production build (base `/shuttle-sprite/`) into `dist/` |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript check (no emit) — the app and the `e2e/` suite |
| `npm test` | Vitest unit tests |
| `npm run test:e2e` | Playwright end-to-end journey against a real Supabase |
| `npm run check:bundle` | Initial-JS budget for the last `npm run build` (CI fails over it) |
| `npm run preview` | Preview the production build locally |
| `npm run deploy` | Build and publish `dist/` to the `gh-pages` branch |

## Tests

| Suite | Command | What it covers |
|-------|---------|----------------|
| Unit | `npm test` | Mappers, pricing arithmetic, timeline and schedule helpers, the payment adapters |
| Database | `DATABASE_URL=... bash scripts/test-db.sh` | Replays every migration from an empty Postgres, then asserts the RLS rules |
| End-to-end | `npm run test:e2e` | One real journey through the browser: operator signs up → route with two stops → passenger requests a ride → operator confirms, starts and completes it → passenger sees the final status |

The end-to-end suite drives Chromium against a **real Supabase**, so it is the
only test that exercises the RLS policies, the dispatch RPC and the realtime
subscription together. It signs users up, creates a route and dispatches a
ride, so it must only ever point at a throwaway database.

```sh
npm run test:e2e             # starts the local stack with the Supabase CLI (needs Docker)
npm run test:e2e -- --headed # watch it happen
npm run test:e2e -- --trace on
```

`scripts/test-e2e.sh` runs `supabase start` and `supabase db reset`, so each run
begins from a database built by the migrations alone. To use a dedicated hosted
test project instead, set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`
and the script leaves the CLI alone. `SUPABASE_SERVICE_ROLE_KEY` is optional and
is used for nothing but deleting the two accounts a run creates.

CI runs the journey from the **E2E** workflow on `workflow_dispatch` only — it
needs a Supabase stack and a browser, which is minutes rather than seconds.
GitHub only offers `workflow_dispatch` for workflows already on the default
branch, so until `e2e.yml` has reached `main` the journey can only be run
locally; after that, **Actions → E2E → Run workflow** takes any branch.

## Bundle size

Every page is a separate chunk (`React.lazy` in `src/App.tsx`), and so are both
maps — Leaflet is about a third of the JavaScript in this app and only the
routes map and the stop editor need it. A passenger therefore never downloads
the operator dashboard, and nobody downloads Leaflet before opening a map.

The first load is **~165 kB gzipped** (561 kB raw) across six chunks: React,
Supabase, a shared `vendor` chunk, and the entry. `npm run check:bundle` reads
`dist/index.html`, adds up the entry script and every `modulepreload` beside it,
and fails if the total passes 200 kB gzipped — so a stray top-level import that
drags a page's worth of code into the entry is caught in CI rather than on a
phone. Vendor grouping is `build.rolldownOptions.output.codeSplitting` in
`vite.config.ts`; the groups are tagged `$initial` so they only ever capture
modules the entry already loads.

When you add a heavy dependency that one screen needs, reach for `React.lazy`
and a `PanelFallback` from `src/components/layout/LazyFallback.tsx` rather than
raising the budget.

## Deploy

Run `npm run build` and host `dist/`, or publish via Lovable. Set the same `VITE_*` variables on the host.

### GitHub Pages

The production build is configured to be served from a subpath. Key pieces:

- **Base path** — `vite.config.ts` sets `base: '/shuttle-sprite/'` for production builds and `base: '/'` for local dev. If your repo/site name differs, update this value (and the redirect URL below) to match.
- **SPA deep-link fix** — GitHub Pages has no server-side routing, so `public/404.html` stores the requested URL in `sessionStorage.redirect` and bounces to `/shuttle-sprite/`. On load, `src/main.tsx` restores that URL with `history.replaceState`, so deep links (e.g. `/operator`) work on refresh.
- **Environment variables** — GitHub Pages serves static files only, so `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` must be present at **build time** (in your local `.env` or as CI secrets). They are inlined into the bundle during `npm run build`.
- **Canonical URLs** — `PageSeo` builds each page's canonical and `og:url` from `VITE_SITE_URL`, or, when that is unset, from the origin the page is served from plus the Vite base path. So a Pages deploy canonicalises to itself with nothing configured; set the `VITE_SITE_URL` repository *variable* only once the site has its own domain. `index.html`, `public/sitemap.xml` and `public/robots.txt` are static — the bundler never rewrites them — so their host is written in directly and must match `DEFAULT_SITE_URL` in `src/lib/siteUrl.ts`. `src/lib/__tests__/siteUrl.test.ts` fails if the four ever disagree, so a domain change means editing that constant and those three files together.

To publish:

```sh
npm run deploy   # runs the build, then pushes dist/ to the gh-pages branch via gh-pages
```

Then enable **GitHub Pages → Branch: `gh-pages`** in the repository settings.

The `deploy.yml` workflow (push to `main`) reads `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` from **Settings → Secrets and variables → Actions**; add both there or the deployed bundle will have no Supabase connection. The live URL will be `https://<user>.github.io/shuttle-sprite/`.
