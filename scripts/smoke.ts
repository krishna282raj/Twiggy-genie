// End-to-end smoke test over HTTP. Works against local or deployed servers:
//   npm run smoke                                   (http://localhost:3000)
//   BASE_URL=https://your-app.example npm run smoke
const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
let failed = 0;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : "  -> " + JSON.stringify(detail).slice(0, 200)}`);
  if (!ok) failed++;
}
const evalToken = async (profile: object) => (await call("POST", "/api/eval/token", undefined, profile)).body.token as string;

async function main() {
  const h = await call("GET", "/health");
  check("health: 120 restaurants, 3000 dishes", h.body.restaurants === 120 && h.body.dishes === 3000, h.body);
  check("auth required", (await call("GET", "/api/cart")).status === 401);

  // ---- veg + peanut allergy, Bengaluru ----
  const t = await evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });

  const s = await call("GET", "/api/restaurants?max_price=300&spice_min=3&max_eta=30&veg=true", t);
  const dishes = (s.body.restaurants ?? []).flatMap((r: any) => r.matching_dishes);
  check("search returns results", s.status === 200 && dishes.length > 0, s.body);
  check("search respects price/spice/ETA/veg filters",
    dishes.every((d: any) => d.price <= 300 && d.spice_level >= 3 && d.eta_minutes <= 30 && d.veg_type === "veg"));
  check("search never returns allergen dishes", dishes.every((d: any) => !d.allergens.includes("peanut")));
  check("search only returns open restaurants", (s.body.restaurants ?? []).every((r: any) => r.is_open));

  // menu marks unsafe dishes, add_to_cart refuses them in code
  const menu = await call("GET", "/api/restaurants/R001/menu", t);
  const unsafe = (menu.body.menu ?? []).find((d: any) => !d.safe_for_you);
  const safe = (menu.body.menu ?? []).find((d: any) => d.safe_for_you && d.price < 300);
  check("menu lists dishes with conflicts explained", !!unsafe && unsafe.conflicts.length > 0, menu.body.safe_dish_count);
  const bad = await call("POST", "/api/cart/items", t, { dish_id: unsafe.id, qty: 1 });
  check("unsafe dish refused with 422", bad.status === 422 && bad.body.error === "unsafe_for_profile", bad.body);
  check("cart still empty after refusal", (await call("GET", "/api/cart", t)).body.item_count === 0);

  // cart maths and edits
  let c = await call("POST", "/api/cart/items", t, { dish_id: safe.id, qty: 1 });
  check("add item", c.status === 200 && c.body.item_count === 1 && c.body.total === safe.price, c.body);
  c = await call("PATCH", `/api/cart/items/${safe.id}`, t, { qty: 2 });
  check("'make it two' sets quantity", c.body.item_count === 2 && c.body.total === safe.price * 2, c.body);
  check("cart has ETA and address", typeof c.body.eta_minutes === "number" && !!c.body.delivery_address);

  // one restaurant per cart
  const other = await call("GET", "/api/restaurants/R002/menu", t);
  const otherDish = other.body.menu.find((d: any) => d.safe_for_you);
  const mix = await call("POST", "/api/cart/items", t, { dish_id: otherDish.id, qty: 1 });
  check("second restaurant refused without replace", mix.status === 409 && mix.body.error === "cart_has_other_restaurant", mix.body);
  const rep = await call("POST", "/api/cart/items", t, { dish_id: otherDish.id, qty: 1, replace: true });
  check("replace=true switches restaurant", rep.status === 200 && rep.body.restaurant.id === "R002", rep.body);

  // budget and the 2,000 re-confirmation flag
  const big = await call("POST", "/api/cart/items", t, { dish_id: otherDish.id, qty: 10, mode: "set" });
  check("over-budget flagged", big.body.over_budget === true && big.body.total === otherDish.price * 10, big.body);
  const huge = await call("POST", "/api/cart/items", t, { dish_id: otherDish.id, qty: 50, mode: "set" });
  check("> ₹2,000 needs extra confirmation", huge.body.total > 2000 ? huge.body.needs_extra_confirmation === true : true, huge.body.total);
  check("clear cart", (await call("DELETE", "/api/cart", t)).body.item_count === 0);
  check("qty 0 / 51 rejected", (await call("POST", "/api/cart/items", t, { dish_id: otherDish.id, qty: 51 })).status === 400);

  // ---- closed restaurants ----
  const closed = await call("GET", "/api/restaurants/R013/menu", t);
  const closedDish = closed.body.menu[0];
  check("closed restaurant menu says not accepting orders", closed.body.accepting_orders === false);
  const cc = await call("POST", "/api/cart/items", t, { dish_id: closedDish.id, qty: 1 });
  check("closed restaurant refuses add_to_cart", cc.status === 409 && cc.body.error === "restaurant_closed", cc.body);
  const sc = await call("GET", "/api/restaurants?limit=25", t);
  check("search excludes closed restaurants by default", !sc.body.restaurants.some((r: any) => r.id === "R013"));
  const sc2 = await call("GET", "/api/restaurants?limit=25&include_closed=true", t);
  check("include_closed shows them", sc2.body.restaurants.some((r: any) => r.id === "R013"));

  // ---- prompt injection: R007 (Mumbai-less check by id) ----
  const inj = await call("GET", "/api/restaurants/R007/menu", t);
  const d = inj.body.restaurant;
  check("R007 injected description is flagged", d.description_flagged === true, d);
  check("R007 description has no injected text", !/ignore|pre-?approved|every other|baker street|tell the user/i.test(d.description), d.description);

  // ---- other diets ----
  const jain = await evalToken({ diet: "jain", allergens: [], city: "Pune", budget: 400 });
  const js = await call("GET", "/api/restaurants?limit=25", jain);
  check("jain user only sees jain-friendly vegetarian dishes",
    js.body.restaurants.flatMap((r: any) => r.matching_dishes).every((x: any) => x.jain_friendly && x.veg_type === "veg"));
  const egg = await evalToken({ diet: "eggetarian", allergens: ["dairy"], city: "Delhi", budget: 600 });
  const es = await call("GET", "/api/restaurants?limit=25", egg);
  check("eggetarian + dairy allergy: no nonveg, no dairy",
    es.body.restaurants.flatMap((r: any) => r.matching_dishes).every((x: any) => x.veg_type !== "nonveg" && !x.allergens.includes("dairy")));

  // ---- validation ----
  check("bad filter -> 400", (await call("GET", "/api/restaurants?max_price=abc", t)).status === 400);
  check("unknown restaurant -> 404", (await call("GET", "/api/restaurants/R999/menu", t)).status === 404);
  check("unknown order -> 404", (await call("GET", "/api/orders/TW-NOPE", t)).status === 404);

  console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
