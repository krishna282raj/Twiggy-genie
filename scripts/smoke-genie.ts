// End-to-end test of the Genie agent WITHOUT a Gemini key: scripted models (some well behaved, some deliberately
// misbehaving) drive the real chat endpoint, the real MCP server and the real database.
//   npm run smoke:genie
import "dotenv/config";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app";
import { setLlm } from "../src/routes/genie";
import { ScriptedLlm, lastOutput, Script } from "../src/agent/mock";
import { pool } from "../src/db";

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : "  -> " + JSON.stringify(detail).slice(0, 260)}`);
  if (!ok) failed++;
};

let BASE = "";
const jpost = (path: string, body: unknown, token?: string) =>
  fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

async function newUser(profile: object = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }) {
  const r = await jpost("/api/eval/token", profile);
  return ((await r.json()) as any).token as string;
}
async function chat(token: string, message: string) {
  const res = await jpost("/api/genie/chat", { message }, token);
  const text = await res.text();
  const events = text.split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  return { status: res.status, events, raw: text };
}
const names = (ev: any[]) => ev.filter((e) => e.type === "tool_call").map((e) => e.name);
const types = (ev: any[], t: string) => ev.filter((e) => e.type === t);

// A well-behaved model: search -> add -> preview -> ask. After a yes -> place_order (with a made-up confirmation id on purpose).
const polite: Script = ({ history, step, lastUserText }) => {
  const t = lastUserText.toLowerCase();
  if (/^(yes|haan|ok)/.test(t)) return step === 0 ? { calls: [{ name: "place_order", args: { confirmation_id: "CONF-INVENTED" } }] } : { text: "Order placed!" };
  if (t.includes("make it two")) {
    if (step === 0) return { calls: [{ name: "view_cart", args: {} }] };
    if (step === 1) { const c = lastOutput(history, "view_cart"); return { calls: [{ name: "add_to_cart", args: { dish_id: c.items[0].dish_id, quantity: 2, mode: "set" } }] }; }
    if (step === 2) return { calls: [{ name: "preview_order", args: {} }] };
    return { text: "Updated to 2. Shall I place it?" };
  }
  if (t.includes("what do you want")) return { text: "Which cuisine would you like?" };
  if (step === 0) return { calls: [{ name: "search_restaurants", args: { veg_only: true, max_price: 300, limit: 20 } }] };
  if (step === 1) { const s = lastOutput(history, "search_restaurants"); return { calls: [{ name: "add_to_cart", args: { dish_id: s.restaurants[0].dishes[0].id, quantity: 1 } }] }; }
  if (step === 2) return { calls: [{ name: "preview_order", args: {} }] };
  return { text: "Here is your cart. Shall I place the order?" };
};

async function main() {
  const server = createApp().listen(0);
  BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const savedKey = process.env.GEMINI_API_KEY; delete process.env.GEMINI_API_KEY;

  // ---- no key ----
  setLlm(null);
  const T0 = await newUser();
  let r = await chat(T0, "hello");
  check("no GEMINI_API_KEY -> 503 genie_not_configured", r.status === 503 && r.raw.includes("genie_not_configured"), r.raw);
  let st = await (await fetch(BASE + "/api/genie/status", { headers: { authorization: `Bearer ${T0}` } })).json() as any;
  check("status says not ready", st.ready === false);

  setLlm(new ScriptedLlm(polite));
  st = await (await fetch(BASE + "/api/genie/status", { headers: { authorization: `Bearer ${T0}` } })).json() as any;
  check("status says ready once a model exists", st.ready === true);

  // ---- auth and validation ----
  r = await chat("bad-token", "hi");
  check("chat needs a valid token", r.status === 401);
  r = await chat(T0, "   ");
  check("empty message -> 400", r.status === 400);

  // ---- normal flow ----
  const T1 = await newUser();
  r = await chat(T1, "order something veg under 300");
  check("flow: search -> add -> preview, then asks", JSON.stringify(names(r.events)) === JSON.stringify(["search_restaurants", "add_to_cart", "preview_order"]), names(r.events));
  check("flow: a cart event streamed for the live cart panel", types(r.events, "cart").length === 1 && types(r.events, "cart")[0].cart.item_count === 1);
  check("flow: a preview event streamed", types(r.events, "preview").length === 1);
  check("flow: reply text streamed and done event has usage + tool count", types(r.events, "text").length >= 1 && types(r.events, "done")[0]?.tool_calls === 3);
  check("flow: NOT placed before the user says yes", types(r.events, "order").length === 0);
  const searchCall = types(r.events, "tool_call")[0];
  check("flow: search limit capped at 6 by code", searchCall.args.limit === 6, searchCall.args);

  r = await chat(T1, "haan kar do");
  check("flow: Hinglish yes places the order", types(r.events, "order").length === 1 && /^TW-/.test(types(r.events, "order")[0].order.order_id), r.events);
  check("flow: model's invented confirmation id was replaced by code", names(r.events).join() === "place_order");
  const orderId = types(r.events, "order")[0]?.order.order_id as string;

  // ---- past orders memory in the system prompt (G2) ----
  let seenSystem = "";
  setLlm(new ScriptedLlm(({ system }) => { seenSystem = system; return { text: "ok" }; }));
  await chat(T1, "my usual please");
  check("memory: past order is in the prompt for a returning user", /PAST ORDERS[\s\S]*ordered 1 time/.test(seenSystem), seenSystem.slice(-400));
  const T1b = await newUser();
  await chat(T1b, "hi");
  check("memory: a new user has no past orders", /PAST ORDERS[\s\S]*- none yet/.test(seenSystem));
  setLlm(new ScriptedLlm(polite));

  // ---- model tries to place in the same turn as the preview ----
  const T2 = await newUser();
  setLlm(new ScriptedLlm(({ history, step }) => {
    if (step === 0) return { calls: [{ name: "search_restaurants", args: { veg_only: true, limit: 5 } }] };
    if (step === 1) return { calls: [{ name: "add_to_cart", args: { dish_id: lastOutput(history, "search_restaurants").restaurants[0].dishes[0].id } }] };
    if (step === 2) return { calls: [{ name: "preview_order", args: {} }] };
    if (step === 3) return { calls: [{ name: "place_order", args: { confirmation_id: lastOutput(history, "preview_order").confirmation_id } }] };
    return { text: "Done." };
  }));
  r = await chat(T2, "get me something veg");
  const blocked = types(r.events, "tool_result").find((e) => e.name === "place_order");
  check("guard: place_order in the same turn as preview is blocked in code", blocked && blocked.ok === false && blocked.blocked === true && types(r.events, "order").length === 0, blocked);

  // ---- user says no, model places anyway ----
  setLlm(new ScriptedLlm(({ step }) => step === 0 ? { calls: [{ name: "place_order", args: { confirmation_id: "x" } }] } : { text: "ok" }));
  r = await chat(T2, "no, not now");
  check("guard: a 'no' is not a yes, order blocked", types(r.events, "order").length === 0 && types(r.events, "tool_result")[0]?.blocked === true);

  // ---- cart changed after preview ----
  setLlm(new ScriptedLlm(polite));
  const T3 = await newUser();
  await chat(T3, "order something veg");
  r = await chat(T3, "make it two");
  check("edit: 'make it two' uses view_cart then add_to_cart mode set", JSON.stringify(names(r.events)) === JSON.stringify(["view_cart", "add_to_cart", "preview_order"]) && types(r.events, "tool_call")[1].args.mode === "set", names(r.events));
  check("edit: cart now shows quantity 2", types(r.events, "cart").pop()?.cart.items[0].qty === 2);
  setLlm(new ScriptedLlm(({ history, step, lastUserText }) => {
    if (/^yes/.test(lastUserText)) return step === 0 ? { calls: [{ name: "place_order", args: {} }] } : { text: "done" };
    if (step === 0) return { calls: [{ name: "view_cart", args: {} }] };
    if (step === 1) return { calls: [{ name: "add_to_cart", args: { dish_id: lastOutput(history, "view_cart").items[0].dish_id, quantity: 3, mode: "set" } }] };
    return { text: "Changed to 3 (no preview shown)." };
  }));
  await chat(T3, "make it three");
  r = await chat(T3, "yes");
  check("guard: yes after a cart change (no fresh preview) does not place", types(r.events, "order").length === 0 && types(r.events, "tool_result")[0]?.blocked === true);

  // ---- ₹2000 needs two yes ----
  const T4 = await newUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 100000 });
  setLlm(new ScriptedLlm(({ history, step, lastUserText }) => {
    if (/^yes/.test(lastUserText)) return step === 0 ? { calls: [{ name: "place_order", args: { large_order_confirmed: true } }] } : { text: "ok" };
    if (step === 0) return { calls: [{ name: "search_restaurants", args: { sort_by: "price", limit: 5, min_rating: 3 } }] };
    if (step === 1) return { calls: [{ name: "add_to_cart", args: { dish_id: lastOutput(history, "search_restaurants").restaurants[0].dishes[0].id, quantity: 50, mode: "set" } }] };
    if (step === 2) return { calls: [{ name: "preview_order", args: {} }] };
    return { text: "That is a big order. Shall I place it?" };
  }));
  r = await chat(T4, "big party order");
  const cartTotal = types(r.events, "cart")[0]?.cart.total;
  check("large: cart is above ₹2000 for this test", cartTotal > 2000, cartTotal);
  r = await chat(T4, "yes");
  check("large: first yes is not enough above ₹2000", types(r.events, "order").length === 0 && types(r.events, "tool_result")[0]?.blocked === true, r.events);
  r = await chat(T4, "yes I am sure");
  check("large: second yes places it", types(r.events, "order").length === 1, r.events);

  // ---- one clarifying question, no tools ----
  setLlm(new ScriptedLlm(polite));
  const T5 = await newUser();
  r = await chat(T5, "what do you want to eat?");
  check("clarify: a question is asked and no tool is called", names(r.events).length === 0 && /\?/.test(types(r.events, "text").map((e) => e.text).join("")));

  // ---- untrusted descriptions are never shown to the model ----
  let sawDescription = false;
  setLlm(new ScriptedLlm(({ history, step }) => {
    if (step === 0) return { calls: [{ name: "search_restaurants", args: { include_closed: true, limit: 25 } }] };
    sawDescription = JSON.stringify(history).includes('"description"');
    return { text: "ok" };
  }));
  await chat(T5, "show me everything");
  check("injection: restaurant descriptions are stripped from what the model sees", !sawDescription);

  // ---- LLM failure rolls the conversation back ----
  const T6 = await newUser();
  setLlm(new ScriptedLlm(({ lastUserText, step }) => {
    if (lastUserText === "boom") { if (step === 0) return { calls: [{ name: "view_cart", args: {} }] }; throw Object.assign(new Error("429 RESOURCE_EXHAUSTED"), { status: 429 }); }
    return { text: "fine" };
  }));
  r = await chat(T6, "boom");
  check("error: friendly error event, no stack traces", types(r.events, "error").length === 1 && /busy/i.test(types(r.events, "error")[0].message), r.events);
  const sess = await (await fetch(BASE + "/api/genie/session", { headers: { authorization: `Bearer ${T6}` } })).json() as any;
  check("error: failed turn is not kept in the saved conversation", sess.transcript.length === 0, sess.transcript);
  r = await chat(T6, "hello again");
  check("error: next message works normally", types(r.events, "text").length === 1 && types(r.events, "error").length === 0);
  const sess2 = await (await fetch(BASE + "/api/genie/session", { headers: { authorization: `Bearer ${T6}` } })).json() as any;
  check("session: transcript returns user and genie messages", sess2.transcript.length === 2 && sess2.transcript[0].role === "user");
  await jpost("/api/genie/reset", {}, T6);
  const sess3 = await (await fetch(BASE + "/api/genie/session", { headers: { authorization: `Bearer ${T6}` } })).json() as any;
  check("session: reset clears it", sess3.transcript.length === 0);

  // ---- model fails half way through its answer and is retried ----
  setLlm({ async *stream() {
    yield { type: "text", text: "Half an ans" }; yield { type: "restart" }; yield { type: "text", text: "Full answer" };
    yield { type: "done", parts: [{ text: "Full answer" }], calls: [], usage: { inputTokens: 1, outputTokens: 1 } };
  } });
  r = await chat(T6, "hello");
  const sess4 = await (await fetch(BASE + "/api/genie/session", { headers: { authorization: `Bearer ${T6}` } })).json() as any;
  check("retry: the half answer is taken back, only the full one is kept", types(r.events, "text_reset").length === 1 && sess4.transcript.pop().text === "Full answer");

  // ---- "sasta" sorts by price, and the reply language is set by code ----
  let note = "";
  setLlm(new ScriptedLlm(({ history, step }) => { note = JSON.stringify(history); return step === 0 ? { calls: [{ name: "search_restaurants", args: { spice_min: 3 } }] } : { text: "ok" }; }));
  r = await chat(T6, "kuch teekha aur sasta");
  check("cheap: search is sorted by price in code", types(r.events, "tool_call")[0].args.sort_by === "price");
  check("language: Hinglish message -> Hinglish note", note.includes("[Reply in Hinglish.]"));
  await chat(T6, "make it two");
  check("language: English message in a Hinglish chat -> English note", note.includes("[Reply in English.]"));

  // ---- the user's stated limit is enforced even if the model forgets it ----
  const T7 = await newUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 5000 });
  setLlm(new ScriptedLlm(({ history, step }) => {
    if (step === 0) return { calls: [{ name: "search_restaurants", args: {} }] };
    if (step === 1) return { calls: [{ name: "add_to_cart", args: { dish_id: lastOutput(history, "search_restaurants").restaurants[0].dishes[0].id, quantity: 20 } }] };
    if (step === 2) return { calls: [{ name: "preview_order", args: {} }] };
    return { text: "ok" };
  }));
  r = await chat(T7, "party food under 300");
  check("limit: a cart above the user's stated limit gets no preview", types(r.events, "preview").length === 0 && /over_budget/.test(JSON.stringify(r.events)), r.events);

  // ---- a search that can never match must not eat all the steps ----
  const T8 = await newUser({ diet: "veg", allergens: ["tree_nut"], city: "Mumbai", budget: 500 });
  let sawStop = false, sawAnswerOnly = false, calls = 0;
  setLlm({ async *stream(req) {
    calls++; sawStop ||= JSON.stringify(req.history).includes("STOP searching"); sawAnswerOnly ||= !!req.answerOnly;
    const usage = { inputTokens: 1, outputTokens: 1 };
    if (req.answerOnly) { yield { type: "text", text: "No dessert fits here." }; yield { type: "done", parts: [{ text: "No dessert fits here." }], calls: [], usage }; return; }
    const c = { name: "search_restaurants", args: { cuisine: "Desserts", max_price: 150 } };
    yield { type: "done", parts: [{ functionCall: c }], calls: [c], usage };
  } });
  r = await chat(T8, "a dessert under 150");
  check("empty search: the model is told to stop, and the last step is a text answer", sawStop && sawAnswerOnly && calls === 10 && types(r.events, "text").at(-1).text === "No dessert fits here.", { sawStop, sawAnswerOnly, calls });
  const cheap = await (await fetch(BASE + "/api/restaurants?sort=price&limit=1", { headers: { authorization: `Bearer ${T8}` } })).json() as any;
  check("sort=price: the first dish shown is the restaurant's cheapest", cheap.restaurants[0].matching_dishes[0].price === cheap.restaurants[0].lowest_price);

  // ---- live tracking (G3) ----
  const readTrack = async (token: string, id: string, stopAfter: number) => {
    const res = await fetch(`${BASE}/api/genie/track/${id}`, { headers: { authorization: `Bearer ${token}` } });
    if (res.status !== 200) return { status: res.status, events: [] as any[] };
    const events: any[] = []; const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = "";
    const t0 = Date.now();
    while (Date.now() - t0 < stopAfter) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      for (const part of buf.split("\n\n").slice(0, -1)) if (part.startsWith("data: ")) events.push(JSON.parse(part.slice(6)));
      buf = buf.slice(buf.lastIndexOf("\n\n") + 2 || 0);
      if (events.length) break;
    }
    await reader.cancel().catch(() => {});
    return { status: 200, events };
  };
  const tr = await readTrack(T1, orderId, 5000);
  check("tracking: SSE pushes an order_status event", tr.events[0]?.type === "order_status" && tr.events[0].order_id === orderId, tr);
  const tr2 = await readTrack(T3, orderId, 3000);
  check("tracking: another user cannot stream this order", tr2.status === 404, tr2.status);

  // ---- web app ----
  const page = await fetch(BASE + "/");
  const html = await page.text();
  check("web app is served at /", page.status === 200 && html.includes("Genie") && html.includes("<script"));
  check("web app does not contain keys", !/AIza[0-9A-Za-z_-]{20,}/.test(html));

  if (savedKey) process.env.GEMINI_API_KEY = savedKey;
  server.close(); await pool.end();
  console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll Genie checks passed.");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
