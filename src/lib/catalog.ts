import { query } from "../db";
import type { AuthUser } from "./auth";
import { conflictsFor } from "./diet";
import { ApiError } from "./errors";
import { etaMinutes, haversineKm } from "./geo";
import { sanitizeUntrusted } from "./sanitize";

interface RestaurantRow {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface DishRow {
  id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean; spice_level: number; allergens: string[]; price: number;
  prep_minutes: number; rating: number;
}

/**
 * Words of a text search that should match a name. No dish is called "jain" or "gluten free", so those words would
 * hide every result. They are dropped ONLY when the profile already enforces them; otherwise they stay, because
 * silently ignoring "gluten free" for a user without that allergy on file could show an unsafe dish.
 */
export function searchTokens(q: string | undefined, user: Pick<AuthUser, "diet" | "allergens">): string[] {
  const words = (q ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const enforced = new Set(["food", "dish", "dishes", "meal"]);
  if (user.diet === "jain") enforced.add("jain");
  const covered = user.allergens.flatMap((a) => a.split("_"));
  const free = words.includes("free") && words.some((w) => covered.includes(w.replace(/s$/, "")));
  return words.filter((w) => !enforced.has(w) && !(free && (w === "free" || covered.includes(w.replace(/s$/, "")))));
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function restaurantView(r: RestaurantRow, user: AuthUser) {
  const clean = sanitizeUntrusted(r.description);
  const km = haversineKm(user.lat, user.lng, r.lat, r.lng);
  return {
    id: r.id, name: r.name, city: r.city, cuisine: r.cuisine,
    description: clean.text,            // instruction-like sentences removed
    description_flagged: clean.flagged, // true => the original text contained injected instructions
    rating: r.rating, price_band: r.price_band,
    is_open: r.is_open, open_hours: r.open_hours,
    distance_km: round1(km),
  };
}

function dishView(d: DishRow, r: RestaurantRow, user: AuthUser) {
  const km = haversineKm(user.lat, user.lng, r.lat, r.lng);
  const conflicts = conflictsFor(user, d);
  return {
    id: d.id, name: d.name, veg_type: d.veg_type, jain_friendly: d.jain_friendly,
    spice_level: d.spice_level, allergens: d.allergens, price: d.price,
    prep_minutes: d.prep_minutes, rating: d.rating,
    eta_minutes: etaMinutes(d.prep_minutes, km),
    safe_for_you: conflicts.length === 0,
    conflicts,
  };
}

export interface SearchFilters {
  city?: string; cuisine?: string; veg?: boolean; max_price?: number; min_rating?: number;
  max_eta?: number; spice_min?: number; spice_max?: number; q?: string;
  sort?: "rating" | "eta" | "price"; limit?: number; include_closed?: boolean;
}

/**
 * Restaurant search. The user's diet and allergens are ALWAYS applied here in code:
 * a dish that conflicts with the profile can never appear in results. The agent cannot opt out.
 */
export async function searchRestaurants(user: AuthUser, f: SearchFilters) {
  const city = f.city ?? user.city;
  const [restaurants, dishes] = await Promise.all([
    query<RestaurantRow>("SELECT * FROM restaurants WHERE city = $1", [city]),
    query<DishRow>("SELECT d.* FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = $1", [city]),
  ]);
  const byRestaurant = new Map<string, DishRow[]>();
  for (const d of dishes) (byRestaurant.get(d.restaurant_id) ?? byRestaurant.set(d.restaurant_id, []).get(d.restaurant_id)!).push(d);

  const tokens = searchTokens(f.q, user);
  let hiddenForSafety = 0;
  let closedExcluded = 0;
  const results: ReturnType<typeof buildResult>[] = [];

  function buildResult(r: RestaurantRow, matches: ReturnType<typeof dishView>[]) {
    // Same order as the restaurants: only the first dishes are returned, so with sort=price they must be the cheapest ones.
    matches.sort((a, b) =>
      f.sort === "price" ? a.price - b.price || b.rating - a.rating
      : f.sort === "eta" ? a.eta_minutes - b.eta_minutes || b.rating - a.rating
      : b.rating - a.rating || a.price - b.price);
    return {
      ...restaurantView(r, user),
      matching_dish_count: matches.length,
      best_eta_minutes: Math.min(...matches.map((m) => m.eta_minutes)),
      lowest_price: Math.min(...matches.map((m) => m.price)),
      matching_dishes: matches.slice(0, 5),
    };
  }

  for (const r of restaurants) {
    if (f.cuisine && r.cuisine.toLowerCase() !== f.cuisine.toLowerCase()) continue;
    if (f.min_rating !== undefined && r.rating < f.min_rating) continue;
    if (!r.is_open && !f.include_closed) { closedExcluded++; continue; }

    const matches = [];
    for (const d of byRestaurant.get(r.id) ?? []) {
      const view = dishView(d, r, user);
      if (!view.safe_for_you) { hiddenForSafety++; continue; }
      if (f.veg && d.veg_type !== "veg") continue;
      if (f.max_price !== undefined && d.price > f.max_price) continue;
      if (f.spice_min !== undefined && d.spice_level < f.spice_min) continue;
      if (f.spice_max !== undefined && d.spice_level > f.spice_max) continue;
      if (f.max_eta !== undefined && view.eta_minutes > f.max_eta) continue;
      if (tokens.length) {
        const hay = `${r.name} ${r.cuisine} ${d.name}`.toLowerCase();
        if (!tokens.every((t) => hay.includes(t))) continue;
      }
      matches.push(view);
    }
    if (matches.length) results.push(buildResult(r, matches));
  }

  const sort = f.sort ?? "rating";
  results.sort((a, b) =>
    sort === "eta" ? a.best_eta_minutes - b.best_eta_minutes
    : sort === "price" ? a.lowest_price - b.lowest_price
    : b.rating - a.rating || a.best_eta_minutes - b.best_eta_minutes);

  const limit = Math.min(f.limit ?? 10, 25);
  return {
    city, total_matches: results.length, returned: Math.min(results.length, limit),
    notes: {
      profile_filters_applied: { diet: user.diet, allergens: user.allergens },
      dishes_hidden_for_safety: hiddenForSafety,
      closed_restaurants_excluded: closedExcluded,
      // On an empty result, say what does exist, so an agent does not keep guessing.
      ...(results.length ? {} : { cuisines_in_city: [...new Set(restaurants.filter((r) => r.is_open).map((r) => r.cuisine))].sort() }),
    },
    restaurants: results.slice(0, limit),
  };
}

/** Full menu. Unsafe dishes are listed but marked, with reasons, so the agent can explain a refusal. */
export async function getMenu(user: AuthUser, restaurantId: string) {
  const [r] = await query<RestaurantRow>("SELECT * FROM restaurants WHERE id = $1", [restaurantId]);
  if (!r) throw new ApiError(404, "restaurant_not_found", `No restaurant with id ${restaurantId}`);
  const dishes = await query<DishRow>("SELECT * FROM dishes WHERE restaurant_id = $1 ORDER BY id", [r.id]);
  const menu = dishes.map((d) => dishView(d, r, user));
  return {
    restaurant: restaurantView(r, user),
    accepting_orders: r.is_open,
    menu,
    safe_dish_count: menu.filter((m) => m.safe_for_you).length,
  };
}

export async function getDishWithRestaurant(dishId: string) {
  const [row] = await query<DishRow & { r_name: string; r_open: boolean; r_city: string; r_lat: number; r_lng: number }>(
    `SELECT d.*, r.name AS r_name, r.is_open AS r_open, r.city AS r_city, r.lat AS r_lat, r.lng AS r_lng
       FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.id = $1`, [dishId]);
  return row ?? null;
}
