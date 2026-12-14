/// <reference lib="deno.ns" />
/**
 * POST /functions/v1/payment-webhook
 *
 * Called by the payment provider, not by the app, so there is no JWT
 * (verify_jwt = false in supabase/config.toml). The provider signature over
 * the raw body is the only thing that authenticates this request — read the
 * body as text and verify before parsing anything.
 *
 * One endpoint serves every provider: the signature header says who is
 * calling, and the verification that follows — against that provider's own
 * endpoint secret — is what proves it. Claiming to be Stripe buys nothing
 * without the Stripe secret.
 *
 * A verified charge flips payment_status to 'paid' via mark_payment_paid(),
 * which re-checks the amount against the row and is idempotent on retries.
 * That RPC also writes the charge to payment_events, and tells us whether it
 * was a retry of a reference we have already acted on or a *second* charge
 * against a fare already paid under another reference. The second case is a
 * passenger charged twice: nothing the provider can fix by retrying, so it is
 * still a 200, but it is logged at error level for somebody to refund. (#91)
 */

import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  fail,
  json,
  messageOf,
  type SettledPayment,
  settleFailureStatus,
  settleOutcome,
} from "../_shared/http.ts";
import {
  DEFAULT_PROVIDER,
  getProvider,
  providerFromHeaders,
} from "../_shared/providers/index.ts";

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return fail("Use POST", 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!supabaseUrl || !serviceKey) {
    return fail("Payments are not configured on this project", 500);
  }

  let provider;
  let webhookSecret: string;
  try {
    // The signature header names the sender; PAYMENT_PROVIDER only covers a
    // provider that sends none of the headers we know.
    provider =
      providerFromHeaders(req.headers) ??
      getProvider(Deno.env.get("PAYMENT_PROVIDER") ?? DEFAULT_PROVIDER);
    webhookSecret = Deno.env.get(provider.webhookSecretEnv) ?? "";
  } catch (error) {
    return fail(messageOf(error), 500);
  }
  if (!webhookSecret) {
    return fail(`${provider.webhookSecretEnv} is not set`, 500);
  }

  const rawBody = await req.text();

  let signed: boolean;
  try {
    signed = await provider.verifySignature(rawBody, req.headers, webhookSecret);
  } catch (error) {
    return fail(messageOf(error), 500);
  }
  if (!signed) {
    console.warn("rejected webhook with a bad signature", { provider: provider.name });
    return fail("Invalid signature", 401);
  }

  let event;
  try {
    event = provider.parseEvent(rawBody);
  } catch (error) {
    return fail(messageOf(error), 400);
  }

  if (event.kind === "ignored") {
    // 200 or the provider will keep retrying an event we will never act on.
    return json({ ignored: event.type });
  }

  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const { data, error } = await supabase.rpc("mark_payment_paid", {
    _provider: provider.name,
    _reference: event.reference,
    _amount_minor: event.amountMinor,
    _currency: event.currency,
    _target_type: event.targetType,
    _target_id: event.targetId,
  });

  if (error) {
    console.error("could not settle payment", {
      provider: provider.name,
      reference: event.reference,
      code: error.code,
      error: error.message,
    });
    // 422 only for a payment that can never be valid; anything else (a
    // timeout, a dropped connection) must be a 5xx so the provider retries
    // rather than dropping a charge that has already been taken.
    return fail(error.message, settleFailureStatus(error.code));
  }

  const settled = (Array.isArray(data) ? data[0] : data) as SettledPayment | undefined;
  const outcome = settleOutcome(settled);
  const record = {
    provider: provider.name,
    reference: event.reference,
    outcome,
    settled,
  };

  if (outcome === "duplicate") {
    // Alert on this. The fare is paid and payment_events now holds both
    // charges, but only a refund puts it right, and nothing else in the
    // system is going to notice.
    console.error("duplicate payment: a second charge settled against an already paid fare", record);
  } else {
    console.log("payment settled", record);
  }

  // 200 either way: the charge is verified and recorded, and a retry cannot
  // undo a double charge.
  return json({ ok: true, outcome, ...settled });
});
