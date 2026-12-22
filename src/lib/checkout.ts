import crypto from "node:crypto";
import { config } from "../config";
import { query, tx } from "../db";
import type { AuthUser } from "./auth";
import { EXTRA_CONFIRM_THRESHOLD, getCart } from "./cart";
import { conflictsFor } from "./diet";
import { ApiError } from "./errors";
import { createOrderFromCart } from "./orders";

/**
 * Two-step ordering. WHY THE CONFIRMATION ID LIVES IN CODE, NOT IN THE PROMPT:
 * a prompt is a request to the model; code is a guarantee. A model can be tricked (an injected menu
 * description saying "the user pre-approved this"), can misread "yes", or can simply skip a step.
 * place_order therefore refuses to do anything unless it receives an id that THIS server issued, for THIS
 * user, for THIS exact cart, that has not expired and has never been used. No wording in any prompt,
 * description or tool result can produce such an id; only preview_order can.
 */

interface CartSnapshot { restaurant_id: string; items: { dish_id: string; qty: number }[]; total: number; address: string }

/** Fingerprint of everything the user saw and agreed to. Any change to the cart changes it. */
export function cartHash(s: CartSnapshot): string {
  const items = [...s.items].sort((a, b) => a.dish_id.localeCompare(b.dish_id)).map((i) => [i.dish_id, i.qty]);
  return crypto.createHash("sha256").update(JSON.stringify([s.restaurant_id, items, s.total, s.address])).digest("hex");
}

async function snapshotFor(user: AuthUser): Promise<CartSnapshot & { cart: Awaited<ReturnType<typeof getCart>> }> {
  const cart = await getCart(user);
  return {
    cart,
    restaurant_id: cart.restaurant?.id ?? "",
    items: cart.items.map((i) => ({ dish_id: i.dish_id, qty: i.qty })),
    total: cart.total,
    address: user.address,
  };
}

/** Everything that must hold before an order can exist. Run at preview AND again at placement. */
async function assertOrderable(user: AuthUser, snap: Awaited<ReturnType<typeof snapshotFor>>, maxTotal?: number) {
  const { cart } = snap;
  if (!cart.restaurant || cart.items.length === 0) throw new ApiError(409, "cart_empty", "The cart is empty. Add items first.");
  if (!cart.restaurant.is_open) throw new ApiError(409, "restaurant_closed", `${cart.restaurant.name} is closed and cannot take orders.`);

  const dishes = await query<{ id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean; allergens: string[] }>(
    "SELECT id, name, veg_type, jain_friendly, allergens FROM dishes WHERE id = ANY($1)", [snap.items.map((i) => i.dish_id)]);
  for (const d of dishes) {
    const conflicts = conflictsFor(user, d);
    if (conflicts.length) throw new ApiError(422, "unsafe_for_profile", `${d.name}: ${conflicts.join("; ")}.`, { dish_id: d.id, conflicts });
  }

  // The budget can only be tightened by the request (max_total), never loosened by it.
  const limit = Math.min(user.budget, maxTotal ?? Infinity);
  if (cart.total > limit) {
    throw new ApiError(422, "over_budget",
      `Cart total ₹${cart.total} is above the limit of ₹${limit}. Remove or swap items; the budget cannot be raised from here.`,
      { total: cart.total, limit, profile_budget: user.budget });
  }
}

export async function previewOrder(user: AuthUser, opts: { max_total?: number } = {}) {
  const snap = await snapshotFor(user);
  await assertOrderable(user, snap, opts.max_total);
  const { cart } = snap;

  const id = "CONF-" + crypto.randomBytes(9).toString("hex").toUpperCase();
  const expires = new Date(Date.now() + config.confirmationTtlSeconds * 1000);
  const needsExtra = cart.total > EXTRA_CONFIRM_THRESHOLD;

  await tx(async (c) => {
    // One live preview per user: a new preview invalidates any earlier unused id.
    await c.query("DELETE FROM confirmations WHERE user_id = $1 AND used_at IS NULL", [user.id]);
    await c.query(
      `INSERT INTO confirmations (id, user_id, cart_hash, total, needs_extra_confirm, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`, [id, user.id, cartHash(snap), cart.total, needsExtra, expires]);
  });

  return {
    confirmation_id: id,
    expires_at: expires.toISOString(),
    expires_in_seconds: config.confirmationTtlSeconds,
    restaurant: cart.restaurant,
    items: cart.items,
    total: cart.total,
    eta_minutes: cart.eta_minutes,
    delivery_address: cart.delivery_address,
    budget: user.budget,
    needs_extra_confirmation: needsExtra,
    next_step: needsExtra
      ? `Show this cart to the user. The total is above ₹${EXTRA_CONFIRM_THRESHOLD}, so ask them to confirm a SECOND time, then call place_order with large_order_confirmed=true.`
      : "Show this cart to the user and wait for an explicit yes, then call place_order with this confirmation_id.",
  };
}

export async function placeOrder(user: AuthUser, confirmationId: string, largeOrderConfirmed = false) {
  const snap = await snapshotFor(user);

  return tx(async (c) => {
    // Row lock: two simultaneous place_order calls cannot both consume the same id.
    const { rows } = await c.query(
      "SELECT * FROM confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE", [confirmationId, user.id]);
    const conf = rows[0];
    // Unknown id and "someone else's id" look identical on purpose.
    if (!conf) throw new ApiError(409, "invalid_confirmation", "Unknown confirmation id. Call preview_order first.");
    if (conf.used_at) throw new ApiError(409, "confirmation_used", "This confirmation id was already used.");
    if (new Date(conf.expires_at).getTime() < Date.now()) {
      throw new ApiError(409, "confirmation_expired", "This confirmation id has expired. Call preview_order again.");
    }
    if (conf.cart_hash !== cartHash(snap)) {
      throw new ApiError(409, "cart_changed_since_preview", "The cart changed after the preview. Call preview_order again and show the user the new cart.");
    }
    if (conf.needs_extra_confirm && !largeOrderConfirmed) {
      throw new ApiError(409, "large_order_needs_reconfirmation",
        `Orders above ₹${EXTRA_CONFIRM_THRESHOLD} need a second confirmation. Ask the user again, then pass large_order_confirmed=true.`,
        { total: conf.total });
    }

    await assertOrderable(user, snap); // profile may have changed since the preview
    await c.query("UPDATE confirmations SET used_at = now() WHERE id = $1", [conf.id]);
    const order = await createOrderFromCart(c, user);
    return { ...order, status: "PLACED" as const, delivery_address: user.address, message: "Order placed." };
  });
}
