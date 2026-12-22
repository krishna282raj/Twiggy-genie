import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../lib/auth";
import { getMenu, searchRestaurants } from "../lib/catalog";
import { changeItem, clearCart, getCart, removeItem } from "../lib/cart";
import { placeOrder, previewOrder } from "../lib/checkout";
import { ApiError } from "../lib/errors";
import { cancelOrder, listOrders, trackOrder } from "../lib/orders";

export const commerceRouter = Router();
commerceRouter.use(requireAuth);

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

const searchQuery = z.object({
  city: z.string().optional(),
  cuisine: z.string().optional(),
  veg: bool.optional(),
  max_price: z.coerce.number().positive().optional(),
  min_rating: z.coerce.number().min(0).max(5).optional(),
  max_eta: z.coerce.number().positive().optional(),
  spice_min: z.coerce.number().int().min(0).max(5).optional(),
  spice_max: z.coerce.number().int().min(0).max(5).optional(),
  q: z.string().max(100).optional(),
  sort: z.enum(["rating", "eta", "price"]).optional(),
  limit: z.coerce.number().int().positive().max(25).optional(),
  include_closed: bool.optional(),
});

commerceRouter.get("/restaurants", async (req, res, next) => {
  try {
    const p = searchQuery.safeParse(req.query);
    if (!p.success) throw new ApiError(400, "invalid_query", "Invalid search filters.", { details: p.error.flatten() });
    res.json(await searchRestaurants(req.user!, p.data));
  } catch (e) { next(e); }
});

commerceRouter.get("/restaurants/:id/menu", async (req, res, next) => {
  try { res.json(await getMenu(req.user!, req.params.id)); } catch (e) { next(e); }
});

// ---------- cart ----------
commerceRouter.get("/cart", async (req, res, next) => {
  try { res.json(await getCart(req.user!)); } catch (e) { next(e); }
});

const addBody = z.object({
  dish_id: z.string().min(1),
  qty: z.number().int(),
  mode: z.enum(["add", "set"]).optional(),
  replace: z.boolean().optional(),
});

commerceRouter.post("/cart/items", async (req, res, next) => {
  try {
    const p = addBody.safeParse(req.body);
    if (!p.success) throw new ApiError(400, "invalid_body", "dish_id and an integer qty are required.", { details: p.error.flatten() });
    res.json(await changeItem(req.user!, p.data));
  } catch (e) { next(e); }
});

commerceRouter.patch("/cart/items/:dishId", async (req, res, next) => {
  try {
    const p = z.object({ qty: z.number().int() }).safeParse(req.body);
    if (!p.success) throw new ApiError(400, "invalid_body", "An integer qty is required (0 removes the item).");
    res.json(await changeItem(req.user!, { dish_id: req.params.dishId, qty: p.data.qty, mode: "set" }));
  } catch (e) { next(e); }
});

commerceRouter.delete("/cart/items/:dishId", async (req, res, next) => {
  try { res.json(await removeItem(req.user!, req.params.dishId)); } catch (e) { next(e); }
});

commerceRouter.delete("/cart", async (req, res, next) => {
  try { res.json(await clearCart(req.user!)); } catch (e) { next(e); }
});

// ---------- orders: two-step. There is no way to place an order without a preview confirmation id. ----------
commerceRouter.post("/orders/preview", async (req, res, next) => {
  try {
    const p = z.object({ max_total: z.number().positive().optional() }).safeParse(req.body ?? {});
    if (!p.success) throw new ApiError(400, "invalid_body", "max_total must be a positive number.");
    res.json(await previewOrder(req.user!, p.data));
  } catch (e) { next(e); }
});

commerceRouter.post("/orders", async (req, res, next) => {
  try {
    const p = z.object({ confirmation_id: z.string().min(1), large_order_confirmed: z.boolean().optional() }).safeParse(req.body);
    if (!p.success) throw new ApiError(400, "invalid_body", "confirmation_id is required.");
    res.status(201).json(await placeOrder(req.user!, p.data.confirmation_id, p.data.large_order_confirmed ?? false));
  } catch (e) { next(e); }
});

commerceRouter.get("/orders", async (req, res, next) => {
  try { res.json({ orders: await listOrders(req.user!) }); } catch (e) { next(e); }
});

commerceRouter.get("/orders/:id", async (req, res, next) => {
  try { res.json(await trackOrder(req.user!, req.params.id)); } catch (e) { next(e); }
});

commerceRouter.post("/orders/:id/cancel", async (req, res, next) => {
  try { res.json(await cancelOrder(req.user!, req.params.id)); } catch (e) { next(e); }
});
