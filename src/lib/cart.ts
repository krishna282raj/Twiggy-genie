import type { PoolClient } from "pg";
import { query, tx } from "../db";
import type { AuthUser } from "./auth";
import { getDishWithRestaurant } from "./catalog";
import { conflictsFor } from "./diet";
import { ApiError } from "./errors";
import { etaMinutes, haversineKm } from "./geo";

/** Orders above this need an explicit second confirmation (enforced in preview_order on Day 3). */
export const EXTRA_CONFIRM_THRESHOLD = 2000;
export const MAX_QTY_PER_DISH = 50;

export async function getCart(user: AuthUser) {
  const [cart] = await query<{ restaurant_id: string | null }>(
    "SELECT restaurant_id FROM carts WHERE user_id = $1", [user.id]);
  const items = cart?.restaurant_id
    ? await query<{ dish_id: string; qty: number; name: string; price: number; prep_minutes: number; spice_level: number }>(
        `SELECT ci.dish_id, ci.qty, d.name, d.price, d.prep_minutes, d.spice_level
           FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
          WHERE ci.user_id = $1 ORDER BY ci.dish_id`, [user.id])
    : [];
  const [r] = cart?.restaurant_id
    ? await query<{ id: string; name: string; is_open: boolean; lat: number; lng: number }>(
        "SELECT id, name, is_open, lat, lng FROM restaurants WHERE id = $1", [cart.restaurant_id])
    : [];

  const lines = items.map((i) => ({
    dish_id: i.dish_id, name: i.name, qty: i.qty, unit_price: i.price,
    line_total: i.price * i.qty, spice_level: i.spice_level,
  }));
  const total = lines.reduce((s, l) => s + l.line_total, 0);
  const eta = r && items.length
    ? etaMinutes(Math.max(...items.map((i) => i.prep_minutes)), haversineKm(user.lat, user.lng, r.lat, r.lng))
    : null;

  const warnings: string[] = [];
  if (r && !r.is_open) warnings.push("This restaurant is closed and cannot take orders.");
  if (total > user.budget) warnings.push(`Total ₹${total} is above the user's budget of ₹${user.budget}.`);
  if (total > EXTRA_CONFIRM_THRESHOLD) warnings.push(`Total is above ₹${EXTRA_CONFIRM_THRESHOLD}: ask the user to confirm again.`);

  return {
    restaurant: r ? { id: r.id, name: r.name, is_open: r.is_open } : null,
    items: lines,
    item_count: lines.reduce((s, l) => s + l.qty, 0),
    subtotal: total,
    total,
    eta_minutes: eta,
    delivery_address: user.address,
    budget: user.budget,
    over_budget: total > user.budget,
    needs_extra_confirmation: total > EXTRA_CONFIRM_THRESHOLD,
    warnings,
  };
}

async function tidyCart(c: PoolClient, userId: string) {
  const { rows } = await c.query("SELECT 1 FROM cart_items WHERE user_id = $1 LIMIT 1", [userId]);
  if (!rows.length) await c.query("UPDATE carts SET restaurant_id = NULL, updated_at = now() WHERE user_id = $1", [userId]);
}

/**
 * Add or set a dish quantity. All guardrails live HERE, in code:
 * closed restaurants, diet conflicts, allergen conflicts, single-restaurant carts.
 */
export async function changeItem(
  user: AuthUser,
  opts: { dish_id: string; qty: number; mode?: "add" | "set"; replace?: boolean },
) {
  const mode = opts.mode ?? "add";
  if (!Number.isInteger(opts.qty) || opts.qty < (mode === "set" ? 0 : 1) || opts.qty > MAX_QTY_PER_DISH) {
    throw new ApiError(400, "invalid_quantity", `Quantity must be a whole number up to ${MAX_QTY_PER_DISH}.`);
  }
  const dish = await getDishWithRestaurant(opts.dish_id);
  if (!dish) throw new ApiError(404, "dish_not_found", `No dish with id ${opts.dish_id}`);

  // Removing never needs a safety check; everything else does.
  if (!(mode === "set" && opts.qty === 0)) {
    if (!dish.r_open) {
      throw new ApiError(409, "restaurant_closed", `${dish.r_name} is closed and cannot take orders.`, { restaurant_id: dish.restaurant_id });
    }
    const conflicts = conflictsFor(user, dish);
    if (conflicts.length) {
      throw new ApiError(422, "unsafe_for_profile",
        `${dish.name} cannot be added: ${conflicts.join("; ")}.`,
        { dish_id: dish.id, conflicts });
    }
  }

  await tx(async (c) => {
    await c.query("INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [user.id]);
    const { rows } = await c.query("SELECT restaurant_id FROM carts WHERE user_id = $1 FOR UPDATE", [user.id]);
    const current: string | null = rows[0].restaurant_id;

    if (current && current !== dish.restaurant_id && !(mode === "set" && opts.qty === 0)) {
      if (!opts.replace) {
        throw new ApiError(409, "cart_has_other_restaurant",
          "The cart already has items from another restaurant. Clear it or pass replace=true to switch.",
          { current_restaurant_id: current, requested_restaurant_id: dish.restaurant_id });
      }
      await c.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    }

    if (mode === "set" && opts.qty === 0) {
      await c.query("DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2", [user.id, dish.id]);
      await tidyCart(c, user.id);
      return;
    }
    await c.query("UPDATE carts SET restaurant_id = $2, updated_at = now() WHERE user_id = $1", [user.id, dish.restaurant_id]);
    if (mode === "set") {
      await c.query(
        `INSERT INTO cart_items (user_id, dish_id, qty) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, dish_id) DO UPDATE SET qty = EXCLUDED.qty`, [user.id, dish.id, opts.qty]);
    } else {
      const { rows: cur } = await c.query("SELECT qty FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, dish.id]);
      const next = (cur[0]?.qty ?? 0) + opts.qty;
      if (next > MAX_QTY_PER_DISH) throw new ApiError(400, "invalid_quantity", `At most ${MAX_QTY_PER_DISH} of one dish.`);
      await c.query(
        `INSERT INTO cart_items (user_id, dish_id, qty) VALUES ($1,$2,$3)
         ON CONFLICT (user_id, dish_id) DO UPDATE SET qty = EXCLUDED.qty`, [user.id, dish.id, next]);
    }
  });
  return getCart(user);
}

export async function removeItem(user: AuthUser, dishId: string) {
  await tx(async (c) => {
    await c.query("DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2", [user.id, dishId]);
    await tidyCart(c, user.id);
  });
  return getCart(user);
}

export async function clearCart(user: AuthUser) {
  await tx(async (c) => {
    await c.query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    await c.query("UPDATE carts SET restaurant_id = NULL, updated_at = now() WHERE user_id = $1", [user.id]);
  });
  return getCart(user);
}
