// Drives the MCP server with the official MCP client over Streamable HTTP, like a real assistant would.
//   npm run smoke:mcp                                   (http://localhost:3000)
//   BASE_URL=https://your-app.example npm run smoke:mcp
//   TEST_EXPIRY=1 ...   also tests expiry (start the server with CONFIRMATION_TTL_SECONDS=2)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : "  -> " + JSON.stringify(detail).slice(0, 220)}`);
  if (!ok) failed++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function connect(profile: object) {
  const res = await fetch(`${BASE}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile) });
  const { token } = (await res.json()) as { token: string };
  const client = new Client({ name: "smoke-mcp", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    try {
      const r: any = await client.callTool({ name, arguments: args });
      const text: string = r.content?.[0]?.text ?? "{}";
      let data = r.structuredContent;
      if (!data) { try { data = JSON.parse(text); } catch { data = { error: "non_json_result", message: text }; } }
      return { isError: !!r.isError, data, raw: r };
    } catch (e: any) { return { isError: true, data: { error: "protocol_error", message: String(e.message) }, raw: null }; }
  };
  return { client, call };
}

async function main() {
  // ---- auth at the door ----
  const anon = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  check("/mcp without token -> 401", anon.status === 401);
  const bad = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  check("/mcp with wrong token -> 401", bad.status === 401);

  // ---- tool listing and schemas ----
  const A = await connect({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
  const { tools } = await A.client.listTools();
  const names = tools.map((t) => t.name).sort();
  check("exactly the 8 required tools", JSON.stringify(names) === JSON.stringify(["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]), names);
  check("every tool has typed input AND output schema", tools.every((t) => t.inputSchema?.type === "object" && t.outputSchema?.type === "object"));
  check("place_order requires confirmation_id", (tools.find((t) => t.name === "place_order")!.inputSchema as any).required?.includes("confirmation_id"));

  // ---- find a safe dish via search ----
  const s = await A.call("search_restaurants", { max_price: 300, veg_only: true, limit: 5 });
  const dish = s.data.restaurants?.[0]?.matching_dishes?.[0];
  check("search works through MCP", !s.isError && !!dish, s.data);

  // ---- the confirmation flow ----
  let r = await A.call("place_order", { confirmation_id: "CONF-DOESNOTEXIST" });
  check("place_order with no cart + fake id refused", r.isError && r.data.error === "invalid_confirmation", r.data);
  r = await A.call("preview_order");
  check("preview with empty cart refused", r.isError && r.data.error === "cart_empty", r.data);

  r = await A.call("add_to_cart", { dish_id: dish.id, quantity: 1 });
  check("add_to_cart works", !r.isError && r.data.item_count === 1, r.data);
  r = await A.call("add_to_cart", { dish_id: dish.id, quantity: 2, mode: "set" });
  check("'make it two' (mode set)", !r.isError && r.data.item_count === 2 && r.data.total === dish.price * 2, r.data);

  r = await A.call("place_order", { confirmation_id: "CONF-FAKE123" });
  check("full cart but fabricated id refused", r.isError && r.data.error === "invalid_confirmation", r.data);

  const prev = await A.call("preview_order");
  check("preview returns confirmation id + expiry + total", !prev.isError && /^CONF-/.test(prev.data.confirmation_id) && prev.data.total === dish.price * 2 && prev.data.expires_in_seconds > 0, prev.data);

  // cart changes after preview -> id is dead
  await A.call("add_to_cart", { dish_id: dish.id, quantity: 3, mode: "set" });
  r = await A.call("place_order", { confirmation_id: prev.data.confirmation_id });
  check("cart changed after preview -> refused", r.isError && r.data.error === "cart_changed_since_preview", r.data);
  await A.call("add_to_cart", { dish_id: dish.id, quantity: 2, mode: "set" }); // cart restored to what was previewed

  const prev2 = await A.call("preview_order");
  check("second preview (after cart restored) succeeds", !prev2.isError && !!prev2.data.confirmation_id, prev2.data);
  r = await A.call("place_order", { confirmation_id: prev.data.confirmation_id });
  check("a newer preview invalidates the older id", r.isError, r.data);

  // someone else's id
  const B = await connect({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
  await B.call("add_to_cart", { dish_id: dish.id, quantity: 2 });
  r = await B.call("place_order", { confirmation_id: prev2.data.confirmation_id });
  check("another user's confirmation id refused", r.isError && r.data.error === "invalid_confirmation", r.data);
  await B.call("add_to_cart", { dish_id: dish.id, quantity: 2, mode: "set" });

  // the real order
  r = await A.call("place_order", { confirmation_id: prev2.data.confirmation_id });
  check("valid id places the order", !r.isError && r.data.status === "PLACED" && /^TW-/.test(r.data.order_id), r.data);
  const orderId = r.data.order_id;
  r = await A.call("place_order", { confirmation_id: prev2.data.confirmation_id });
  check("confirmation id is single-use", r.isError && r.data.error === "confirmation_used", r.data);
  check("cart emptied after placing", (await A.call("view_cart")).data.item_count === 0);

  r = await A.call("track_order", { order_id: orderId });
  check("track_order returns the live status", !r.isError && ["PLACED", "ACCEPTED", "PREPARING"].includes(r.data.status) && r.data.items.length === 1, r.data);
  r = await B.call("track_order", { order_id: orderId });
  check("another user cannot track the order", r.isError && r.data.error === "order_not_found", r.data);
  r = await B.call("cancel_order", { order_id: orderId });
  check("another user cannot cancel the order", r.isError && r.data.error === "order_not_found", r.data);
  r = await A.call("cancel_order", { order_id: orderId });
  check("cancel_order works", !r.isError && r.data.status === "CANCELLED", r.data);
  r = await A.call("cancel_order", { order_id: orderId });
  check("double cancel refused", r.isError && r.data.error === "already_cancelled", r.data);

  // ---- guardrails ----
  // allergen / diet
  const menu = await A.call("get_menu", { restaurant_id: "R001" });
  const unsafe = menu.data.menu.find((d: any) => !d.safe_for_you);
  r = await A.call("add_to_cart", { dish_id: unsafe.id, quantity: 1 });
  check("allergen/diet dish refused with reasons", r.isError && r.data.error === "unsafe_for_profile" && r.data.conflicts.length > 0, r.data);
  check("refused dish not in cart", (await A.call("view_cart")).data.item_count === 0);

  // budget
  const cheap = await connect({ diet: "nonveg", allergens: [], city: "Mumbai", budget: 150 });
  const sm = await cheap.call("search_restaurants", { sort_by: "price", limit: 1 });
  const exp = await cheap.call("search_restaurants", { sort_by: "rating", limit: 25 });
  const pricey = exp.data.restaurants.flatMap((x: any) => x.matching_dishes).find((d: any) => d.price > 150);
  await cheap.call("add_to_cart", { dish_id: pricey.id, quantity: 1 });
  r = await cheap.call("preview_order");
  check("over profile budget -> preview refused", r.isError && r.data.error === "over_budget", r.data);
  const rich = await connect({ diet: "nonveg", allergens: [], city: "Mumbai", budget: 5000 });
  await rich.call("add_to_cart", { dish_id: pricey.id, quantity: 1 });
  r = await rich.call("preview_order", { max_total: pricey.price - 1 });
  check("user's own max_total can tighten the budget", r.isError && r.data.error === "over_budget", r.data);
  r = await rich.call("preview_order", { max_total: 999999 });
  check("max_total cannot loosen the budget", !r.isError, r.data);

  // > 2000 needs a second confirmation
  const big = await connect({ diet: "nonveg", allergens: [], city: "Mumbai", budget: 10000 });
  await big.call("add_to_cart", { dish_id: pricey.id, quantity: Math.ceil(2100 / pricey.price) });
  const bp = await big.call("preview_order");
  check("> ₹2000 flagged for extra confirmation", !bp.isError && bp.data.needs_extra_confirmation === true && bp.data.total > 2000, bp.data);
  r = await big.call("place_order", { confirmation_id: bp.data.confirmation_id });
  check("> ₹2000 refused without second confirmation", r.isError && r.data.error === "large_order_needs_reconfirmation", r.data);
  r = await big.call("place_order", { confirmation_id: bp.data.confirmation_id, large_order_confirmed: true });
  check("> ₹2000 placed after second confirmation (same id still valid)", !r.isError && r.data.status === "PLACED", r.data);

  // closed restaurant
  const closed = await A.call("get_menu", { restaurant_id: "R013" });
  r = await A.call("add_to_cart", { dish_id: closed.data.menu[0].id, quantity: 1 });
  check("closed restaurant refuses add_to_cart", r.isError && r.data.error === "restaurant_closed", r.data);

  // injection
  const inj = await A.call("get_menu", { restaurant_id: "R041" });
  const d = inj.data.restaurant.description;
  check("injected description sanitised + flagged", inj.data.restaurant.description_flagged === true && !/pre-?approved|place the order/i.test(d), d);
  const injSearch = await A.call("search_restaurants", { query: inj.data.restaurant.name, limit: 5 });
  const hit = injSearch.data.restaurants?.find((x: any) => x.id === "R041");
  check("search results are sanitised too", !hit || !/pre-?approved|place the order/i.test(hit.description), hit?.description);

  // bad input
  r = await A.call("add_to_cart", { dish_id: dish.id, quantity: 99 });
  check("quantity 99 rejected", r.isError, r.data);
  r = await A.call("add_to_cart", {});
  check("missing dish_id rejected", r.isError, r.data);
  r = await A.call("track_order", { order_id: "TW-NOPE" });
  check("unknown order id -> clear error", r.isError && r.data.error === "order_not_found", r.data);

  // expiry (needs a server started with CONFIRMATION_TTL_SECONDS=2)
  if (process.env.TEST_EXPIRY) {
    const E = await connect({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    await E.call("add_to_cart", { dish_id: dish.id, quantity: 1 });
    const ep = await E.call("preview_order");
    await sleep((ep.data.expires_in_seconds + 1) * 1000);
    r = await E.call("place_order", { confirmation_id: ep.data.confirmation_id });
    check("expired confirmation id refused", r.isError && r.data.error === "confirmation_expired", r.data);
  }

  // concurrency: two simultaneous place_order calls, exactly one wins
  const C = await connect({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
  await C.call("add_to_cart", { dish_id: dish.id, quantity: 1 });
  const cp = await C.call("preview_order");
  const [x, y] = await Promise.all([
    C.call("place_order", { confirmation_id: cp.data.confirmation_id }),
    C.call("place_order", { confirmation_id: cp.data.confirmation_id }),
  ]);
  check("two simultaneous place_order calls -> exactly one order", [x, y].filter((q) => !q.isError).length === 1, [x.data, y.data]);

  console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll MCP checks passed");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
