/**
 * Small HTTP helpers shared by the payment functions.
 *
 * CORS is wide open on origin because the app is served from GitHub Pages in
 * production and localhost in development; every function still requires a
 * valid JWT (or, for the webhook, a valid provider signature).
 */

export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

export const fail = (message: string, status = 400): Response => json({ error: message }, status);

/** Postgres raises carry the operator-facing message; surface it, not a 500. */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * SQLSTATE mark_payment_paid() raises for a payment that can never be valid:
 * an unknown reference, the wrong currency, an amount short of the fare.
 * Mirrors the migration 20261129143050; the two must agree.
 */
export const SETTLE_REJECTED = "22023";

/**
 * What to answer a provider when settling a verified charge failed.
 *
 * Only a refusal is the provider's to stop retrying — a 4xx tells it the event
 * was rejected and it will not call again, so a timeout or a dropped
 * connection answered with 4xx loses a payment that already left the
 * passenger's account. Everything that is not SETTLE_REJECTED may well work
 * on the next attempt, so it has to be a 5xx.
 */
export const settleFailureStatus = (code?: string | null): number =>
  code === SETTLE_REJECTED ? 422 : 500;
