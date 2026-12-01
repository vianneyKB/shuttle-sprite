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

/**
 * What mark_payment_paid() did with a verified charge.
 *
 * Mirrors the `outcome` column payment_events records (migration
 * 20261201041703); the two vocabularies must stay the same or the ledger and
 * the function logs describe the same charge differently.
 *
 * - `settled`   this charge is what flipped the row to paid
 * - `replay`    the provider resent a reference we have already acted on
 * - `duplicate` the row was already paid under a *different* reference, so the
 *               passenger has been charged twice for one fare
 */
export type SettleOutcome = "settled" | "replay" | "duplicate";

/** The row mark_payment_paid() returns, as PostgREST hands it back. */
export type SettledPayment = {
  target_type: string;
  target_id: string;
  already_paid: boolean;
  duplicate: boolean;
};

/**
 * Classify a settled charge.
 *
 * `duplicate` is checked before `already_paid` because a duplicate is always
 * also already_paid: the row was paid by the *other* charge. Reading them the
 * other way round is how a second charge looked like a webhook retry.
 *
 * An absent or malformed row is treated as `settled`: the RPC did not raise,
 * so the money landed, and inventing a duplicate from a missing field would
 * page somebody for nothing.
 */
export const settleOutcome = (
  settled?: Partial<SettledPayment> | null,
): SettleOutcome => {
  if (settled?.duplicate === true) return "duplicate";
  if (settled?.already_paid === true) return "replay";
  return "settled";
};
