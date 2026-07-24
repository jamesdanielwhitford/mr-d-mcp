/**
 * Payment submit — the one tool that can move real money. Guarded by a two-lock gate.
 *
 * Session 039 finding that motivates the gate: the payment-submit call is a single
 * `PUT api.mrdfood.com/v3/users/{userId}/orders/{orderId}` with a `payment` block, and on a saved
 * card the risk engine frequently does NOT issue a 3-D Secure step-up — so this one PUT can place a
 * real, charged order with NO human confirmation from the payment rails. The rails cannot be relied
 * on to stop an accidental charge; the safety control has to live HERE, in the server.
 *
 * The gate has two independent locks, BOTH required before `submit_payment` fires the PUT:
 *
 *   1. Confirm-token handshake. `prepare_payment` is read-only: it builds the exact PUT body,
 *      returns a summary + a short-lived `confirmToken` bound to (orderId, body), and fires nothing.
 *      `submit_payment` must be called back with that exact token; a missing/stale/mismatched token
 *      is refused. This forces a deliberate two-step, so an agent cannot pay in a single reflexive
 *      call — a human (or a second decision) has to carry the token across.
 *
 *   2. Arming flag. Even with a valid token, `submit_payment` refuses unless the environment has
 *      `MRD_ALLOW_PAYMENT=1`. Default (unset/anything else) = locked, no charge possible. There is
 *      deliberately NO dry-run bypass: the only way a charge happens is arm flag ON + matching token.
 */
import { z } from "zod";
import crypto from "node:crypto";
import { mrdRequest, type MrDAuth } from "../client.js";

/**
 * Is payment armed for THIS call? Default: NO.
 *
 * Accepts an explicit value (the per-request `x-mrd-allow-payment` header on the deployed
 * multi-user transport) or falls back to the `MRD_ALLOW_PAYMENT` env var (the local stdio
 * transport). On the deployed server the arming MUST be per-user/per-request — a server-wide env
 * flag would let one user's arming charge every user — so the request header takes precedence and
 * the env var is only consulted when no explicit value is passed.
 */
export function paymentArmed(
  allowValue?: string | null,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (allowValue !== undefined && allowValue !== null) return allowValue.trim() === "1";
  return env.MRD_ALLOW_PAYMENT?.trim() === "1";
}

/**
 * A saved-card payment intent, as the captured PUT body expects it. The card is referenced by its
 * `saved_card_uuid` — the server never handles raw card numbers (agents must never enter payment
 * details; the operator pre-provisions the card in their account).
 */
export const paymentIntentSchema = z.object({
  orderId: z.string().describe("Order id from checkout()"),
  savedCardUuid: z.string().describe("UUID of a card already saved on the account"),
  address: z.record(z.unknown()).describe("Delivery address block (as used to build the cart)"),
  driverTip: z.number().default(0),
  deliveryInstructions: z.string().default(""),
  clientCallbackUrl: z
    .string()
    .describe("The order checkout URL PayU bounces back to IF a 3DS challenge is required")
    .optional(),
});

export type PaymentIntent = z.infer<typeof paymentIntentSchema>;

/** Build the exact payment PUT body from an intent. Pure — constructs data, sends nothing. */
export function buildPaymentBody(intent: PaymentIntent): Record<string, unknown> {
  return {
    customer: { address: intent.address },
    delivery: { driver_tip: intent.driverTip, instructions: intent.deliveryInstructions },
    payment: {
      provider: "payu",
      type: "credit",
      client_callback_url:
        intent.clientCallbackUrl ??
        `https://www.mrd.com/restaurant/order/${intent.orderId}/checkout/`,
      refunded_to: "wallet",
      saved_card_uuid: intent.savedCardUuid,
    },
    loyalty_programs: [{ ebucks: { rsa_id_number: "" } }],
    confirm_cash: false,
    status: "user_confirmed_details",
    type: "delivery",
  };
}

/**
 * Deterministic confirm token bound to (orderId + exact body). Recomputed on submit and compared;
 * if the caller changed the order or any field, the tokens won't match and submit is refused.
 * Not a security secret — it's a tamper-evident handshake, deliberately cheap and stateless.
 */
export function confirmTokenFor(orderId: string, body: Record<string, unknown>): string {
  const canonical = JSON.stringify({ orderId, body });
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * prepare_payment — READ-ONLY. Builds the payment body, computes the confirm token, and returns a
 * human-readable summary. Sends NOTHING to Mr D. This is always safe to call.
 */
export function preparePayment(intent: PaymentIntent, allowValue?: string | null) {
  const body = buildPaymentBody(intent);
  const confirmToken = confirmTokenFor(intent.orderId, body);
  const armed = paymentArmed(allowValue);
  return {
    action: "prepare_payment",
    willCharge: true,
    orderId: intent.orderId,
    savedCardUuid: intent.savedCardUuid,
    driverTip: intent.driverTip,
    armed,
    note: armed
      ? "Server is ARMED (MRD_ALLOW_PAYMENT=1). Calling submit_payment with the confirmToken below WILL place a real, charged order."
      : "Server is NOT armed (MRD_ALLOW_PAYMENT unset). submit_payment will refuse until MRD_ALLOW_PAYMENT=1 is set. No charge is possible right now.",
    confirmToken,
    paymentBody: body,
  };
}

export class PaymentGateError extends Error {}

/**
 * submit_payment — the only call that can charge the card. Refuses unless BOTH locks pass:
 *   (1) MRD_ALLOW_PAYMENT=1 in the environment, AND
 *   (2) the supplied confirmToken exactly matches the token for this order+body.
 * Only when both hold does it fire the real PUT.
 */
export async function submitPayment(
  auth: MrDAuth,
  intent: PaymentIntent,
  confirmToken: string,
  allowValue?: string | null
) {
  // Lock 1: arming flag (per-request header on the deployed transport, or env locally).
  if (!paymentArmed(allowValue)) {
    throw new PaymentGateError(
      "Payment is LOCKED. submit_payment refuses because payment is not armed. No charge was made. " +
        "To actually place a paid order, arm it (deployed: send header x-mrd-allow-payment: 1; " +
        "local stdio: set MRD_ALLOW_PAYMENT=1) AND pass the confirmToken from prepare_payment."
    );
  }
  // Lock 2: confirm-token handshake, recomputed from the same intent.
  const body = buildPaymentBody(intent);
  const expected = confirmTokenFor(intent.orderId, body);
  if (!confirmToken || confirmToken !== expected) {
    throw new PaymentGateError(
      "Payment REFUSED: confirmToken missing or does not match this order+body. Call " +
        "prepare_payment first and pass back its exact confirmToken. No charge was made."
    );
  }
  // Both locks passed — this is a real charge.
  const result = await mrdRequest(auth, `/v3/users/${auth.userId}/orders/${intent.orderId}`, {
    method: "PUT",
    body,
  });
  return { action: "submit_payment", submitted: true, orderId: intent.orderId, result };
}
