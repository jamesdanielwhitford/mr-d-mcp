/**
 * Read-only order status + delivery tracking.
 *
 * Both back onto GET api.mrdfood.com/v3/users/{userId}/orders/{orderId} — confirmed session 039 to
 * be the single tracking endpoint (no separate "track my order" API exists). On a real paid order
 * `status` progresses (`user_confirmed_details` -> `delivery_instruction_received` -> ...) and the
 * same object carries `payment.status` and `delivery.estimated_*` ETA fields.
 *
 * These are pure reads: they place no order and move no money.
 */
import { z } from "zod";
import { mrdRequest, type MrDAuth } from "../client.js";

export const getOrderStatusInput = { orderId: z.string().describe("Mr D order id, e.g. 326367484") };

interface OrderObject {
  id?: number | string;
  invoice_number?: string;
  status?: string;
  payment?: { status?: string; paid?: number; outstanding?: number; provider?: string; type?: string };
  totals?: { subtotal?: number; delivery_fee?: number; driver_tip?: number; total?: number };
  delivery?: {
    estimated_delivery_at?: string;
    estimated_collection_at?: string;
    driver_name?: string;
    courier_internals?: { status?: string };
    status?: string;
  };
  restaurant?: { name?: string };
}

async function fetchOrder(auth: MrDAuth, orderId: string): Promise<OrderObject> {
  return mrdRequest<OrderObject>(auth, `/v3/users/${auth.userId}/orders/${orderId}`);
}

/** Full order snapshot — payment state, totals, and delivery ETA. */
export async function getOrderStatus(auth: MrDAuth, orderId: string) {
  const o = await fetchOrder(auth, orderId);
  return {
    orderId: o.invoice_number ?? o.id ?? orderId,
    status: o.status ?? null,
    restaurant: o.restaurant?.name ?? null,
    payment: {
      status: o.payment?.status ?? null,
      paid: o.payment?.paid ?? null,
      outstanding: o.payment?.outstanding ?? null,
    },
    total: o.totals?.total ?? null,
    estimatedDeliveryAt: o.delivery?.estimated_delivery_at ?? null,
    estimatedCollectionAt: o.delivery?.estimated_collection_at ?? null,
  };
}

/** Delivery-tracking view over the same endpoint — driver + ETA + courier state. */
export async function trackDelivery(auth: MrDAuth, orderId: string) {
  const o = await fetchOrder(auth, orderId);
  const d = o.delivery ?? {};
  return {
    orderId: o.invoice_number ?? o.id ?? orderId,
    status: o.status ?? null,
    courierStatus: d.courier_internals?.status ?? d.status ?? null,
    driverAssigned: Boolean(d.driver_name),
    estimatedCollectionAt: d.estimated_collection_at ?? null,
    estimatedDeliveryAt: d.estimated_delivery_at ?? null,
  };
}
