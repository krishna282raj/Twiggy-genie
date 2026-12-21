import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { config } from "../config";
import { query } from "../db";
import type { AuthUser } from "./auth";
import { conflictsFor } from "./diet";
import { ApiError } from "./errors";
import { etaMinutes, haversineKm } from "./geo";
import { CANCELLABLE, OrderStatus, minutesRemaining, statusAt } from "./lifecycle";

interface OrderRow {
  id: string; user_id: string; restaurant_id: string; status: OrderStatus; total: number;
  address: string; eta_minutes: number; placed_at: Date; cancelled_at: Date | null;
}

/** Advance the stored status to match elapsed time (monotonic, never touches terminal states). */
async function refresh(o: OrderRow): Promise<OrderRow> {
  if (o.status === "CANCELLED" || o.status === "DELIVERED") return o;
  const next = statusAt(o.placed_at, new Date(), o.eta_minutes, config.simSpeed);
  if (next !== o.status) {
    await query("UPDATE orders SET status = $2 WHERE id = $1", [o.id, next]);
    return { ...o, status: next };
  }
  return o;
}

async function view(o: OrderRow) {
  const [items, [r]] = await Promise.all([
    query<{ dish_id: string; name: string; qty: number; price: number }>(
      "SELECT dish_id, name, qty, price FROM order_items WHERE order_id = $1 ORDER BY dish_id", [o.id]),
    query<{ id: string; name: string }>("SELECT id, name FROM restaurants WHERE id = $1", [o.restaurant_id]),
  ]);
  const live = o.status !== "CANCELLED" && o.status !== "DELIVERED";
  return {
    order_id: o.id,
    status: o.status,
    restaurant: r,
    items: items.map((i) => ({ ...i, line_total: i.price * i.qty })),
    total: o.total,
    delivery_address: o.address,
    eta_minutes: o.eta_minutes,
    minutes_remaining: live ? minutesRemaining(o.placed_at, new Date(), o.eta_minutes, config.simSpeed)
      : o.status === "DELIVERED" ? 0 : null,
    placed_at: o.placed_at,
    can_cancel: CANCELLABLE.includes(o.status),
  };
}

async function loadOwned(user: AuthUser, orderId: string): Promise<OrderRow> {
  // Scoped by user_id: another user's order looks exactly like a missing one.
  const [o] = await query<OrderRow>("SELECT * FROM orders WHERE id = $1 AND user_id = $2", [orderId, user.id]);
  if (!o) throw new ApiError(404, "order_not_found", `No order ${orderId} for this user.`);
  return o;
}

export async function trackOrder(user: AuthUser, orderId: string) {
  return view(await refresh(await loadOwned(user, orderId)));
}

export async function listOrders(user: AuthUser) {
  const rows = await query<OrderRow>("SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 20", [user.id]);
  return Promise.all(rows.map(async (o) => view(await refresh(o))));
}

export async function cancelOrder(user: AuthUser, orderId: string) {
  const o = await refresh(await loadOwned(user, orderId));
  if (o.status === "CANCELLED") throw new ApiError(409, "already_cancelled", "This order is already cancelled.");
  if (!CANCELLABLE.includes(o.status)) {
    throw new ApiError(409, "cannot_cancel", `Order is ${o.status} and can no longer be cancelled.`, { status: o.status });
  }
  // Conditional update: a concurrent status change cannot be overwritten.
  await query("UPDATE orders SET status = 'CANCELLED', cancelled_at = now() WHERE id = $1 AND status = ANY($2)", [o.id, CANCELLABLE]);
  return view(await loadOwned(user, orderId));
}

/**
 * Turns the user's cart into an order. INTERNAL: only reachable through place_order, which requires a
 * valid confirmation id (Day 3). Safety is re-checked here as defence in depth, because the cart
 * could have been built before the profile changed.
 */
export async function createOrderFromCart(c: PoolClient, user: AuthUser) {
  const { rows: cart } = await c.query("SELECT restaurant_id FROM carts WHERE user_id = $1 FOR UPDATE", [user.id]);
  const restaurantId: string | null = cart[0]?.restaurant_id ?? null;
  const { rows: items } = await c.query(
    `SELECT ci.dish_id, ci.qty, d.name, d.price, d.prep_minutes, d.veg_type, d.jain_friendly, d.allergens
       FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id WHERE ci.user_id = $1`, [user.id]);
  if (!restaurantId || !items.length) throw new ApiError(409, "cart_empty", "The cart is empty.");

  const { rows: rr } = await c.query("SELECT id, is_open, lat, lng FROM restaurants WHERE id = $1", [restaurantId]);
  if (!rr[0].is_open) throw new ApiError(409, "restaurant_closed", "This restaurant is closed and cannot take orders.");
  for (const i of items) {
    const conflicts = conflictsFor(user, i);
    if (conflicts.length) throw new ApiError(422, "unsafe_for_profile", `${i.name}: ${conflicts.join("; ")}`, { dish_id: i.dish_id, conflicts });
  }

  const total = items.reduce((s, i) => s + i.price * i.qty, 0);
  const eta = etaMinutes(Math.max(...items.map((i) => i.prep_minutes)), haversineKm(user.lat, user.lng, rr[0].lat, rr[0].lng));
  const id = "TW-" + crypto.randomBytes(4).toString("hex").toUpperCase();

  await c.query(
    `INSERT INTO orders (id, user_id, restaurant_id, status, total, address, eta_minutes)
     VALUES ($1,$2,$3,'PLACED',$4,$5,$6)`, [id, user.id, restaurantId, total, user.address, eta]);
  for (const i of items) {
    await c.query("INSERT INTO order_items (order_id, dish_id, name, qty, price) VALUES ($1,$2,$3,$4,$5)",
      [id, i.dish_id, i.name, i.qty, i.price]);
  }
  await c.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
  await c.query("UPDATE carts SET restaurant_id = NULL, updated_at = now() WHERE user_id = $1", [user.id]);
  return { order_id: id, total, eta_minutes: eta };
}
