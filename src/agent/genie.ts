// The Genie loop: model -> tool calls (through MCP) -> model ... until it answers in text.
import { query } from "../db";
import type { AuthUser } from "../lib/auth";
import type { Llm, ToolCall, Turn, Usage } from "./llm";
import type { LlmEvent } from "./llm";
import { openMcp } from "./mcpBridge";
import { systemPrompt } from "./prompt";
import type { Session } from "./sessions";
import { replyLanguage } from "./language";
import { statedLimit } from "./limit";

export type GenieEvent =
  | { type: "text"; text: string }
  | { type: "text_reset"; text: string } // replace the reply shown so far with this text
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; ok: boolean; summary: string; blocked?: boolean }
  | { type: "cart"; cart: any }
  | { type: "preview"; preview: any }
  | { type: "order"; order: any }
  | { type: "done"; usage: Usage; tool_calls: number; llm_calls: number; model?: string; ms: number }
  | { type: "error"; message: string };

const MAX_STEPS = 10;

/** G2 preference memory: what this user ordered before, most repeated first. Fed to the model as data. */
export async function pastOrdersFor(user: AuthUser): Promise<string> {
  const rows = await query<{ restaurant: string; dish: string; times: string }>(
    `SELECT r.name AS restaurant, oi.name AS dish, COUNT(DISTINCT o.id) AS times
       FROM orders o JOIN order_items oi ON oi.order_id = o.id JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.user_id = $1 AND o.status <> 'CANCELLED'
      GROUP BY r.name, oi.name ORDER BY COUNT(DISTINCT o.id) DESC, MAX(o.placed_at) DESC LIMIT 8`, [user.id]);
  return rows.map((r) => `- ${r.restaurant}: ${r.dish} (ordered ${r.times} time${r.times === "1" ? "" : "s"})`).join("\n");
}

// ---- what the model sees: compact results, and never the restaurant descriptions (untrusted free text) ----
const dishLite = (d: any) => ({ id: d.id, name: d.name, veg_type: d.veg_type, spice: d.spice_level, price: d.price, eta_min: d.eta_minutes, rating: d.rating, allergens: d.allergens });

export function compact(name: string, d: any): any {
  if (!d || typeof d !== "object") return d;
  if (name === "search_restaurants" && Array.isArray(d.restaurants)) {
    return {
      total_matches: d.total_matches, notes: d.notes,
      restaurants: d.restaurants.map((r: any) => ({
        id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating, distance_km: r.distance_km, is_open: r.is_open,
        dishes: (r.matching_dishes ?? []).slice(0, 4).map(dishLite),
      })),
    };
  }
  if (name === "get_menu" && Array.isArray(d.menu)) {
    const safe = d.menu.filter((x: any) => x.safe_for_you);
    const unsafe = d.menu.filter((x: any) => !x.safe_for_you);
    return {
      restaurant: { id: d.restaurant?.id, name: d.restaurant?.name, cuisine: d.restaurant?.cuisine }, accepting_orders: d.accepting_orders,
      safe_dishes: safe.slice(0, 30).map(dishLite),
      unsafe_dish_count: unsafe.length,
      unsafe_examples: unsafe.slice(0, 4).map((x: any) => ({ name: x.name, why: x.conflicts })),
    };
  }
  return d;
}

/** One line for the UI's "Genie's steps" trace. */
export function summarize(name: string, d: any, ok: boolean): string {
  if (!ok) return `${d?.error ?? "error"}: ${d?.message ?? ""}`.slice(0, 160);
  switch (name) {
    case "search_restaurants": return `${d.returned ?? 0} restaurants (of ${d.total_matches ?? 0} matches), ${d.notes?.dishes_hidden_for_safety ?? 0} dishes hidden for safety`;
    case "get_menu": return `${d.restaurant?.name}: ${d.safe_dish_count} safe dishes${d.accepting_orders ? "" : " (closed)"}`;
    case "add_to_cart": case "view_cart": return `cart: ${d.item_count} items, ₹${d.total}`;
    case "preview_order": return `preview ready: ₹${d.total}, ETA ${d.eta_minutes} min`;
    case "place_order": return `order ${d.order_id} placed, ₹${d.total}`;
    case "track_order": return `${d.order_id}: ${d.status}`;
    case "cancel_order": return `${d.order_id}: ${d.status}`;
    default: return "ok";
  }
}

export interface RunOpts {
  user: AuthUser; token: string; baseUrl: string; session: Session; llm: Llm;
  text: string; emit: (e: GenieEvent) => void; signal?: AbortSignal;
}

export async function runGenie(o: RunOpts): Promise<void> {
  const { user, session, llm, emit } = o;
  const t0 = Date.now();
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let toolCount = 0, llmCount = 0;
  let model: string | undefined;
  let said = "";

  // If anything throws mid-turn (rate limit, dropped connection) restore the conversation to how it was.
  // A half-finished tool exchange would make the model API reject every later message.
  const histLen = session.history.length, transLen = session.transcript.length;
  const rollback = () => { session.history.length = histLen; session.transcript.length = transLen; };

  session.gate.onUserMessage(o.text);
  session.lang = replyLanguage(o.text, session.lang);
  session.limit = statedLimit(o.text) ?? session.limit;
  // The language note sits next to the message: in a mixed-language chat small models copy the previous language otherwise.
  session.history.push({ role: "user", parts: [{ text: o.text }, { text: `[Reply in ${session.lang}.]` }] });
  session.transcript.push({ role: "user", text: o.text });

  let mcp: Awaited<ReturnType<typeof openMcp>> | undefined;
  try {
    const [past, opened] = await Promise.all([pastOrdersFor(user), openMcp(o.baseUrl, o.token)]);
    mcp = opened;
    const system = systemPrompt(user, past, session.lang);
    console.log(`turn: setup took ${Date.now() - t0}ms, reply language ${session.lang}`);
    let finished = false, emptySearches = 0;

    for (let step = 0; step < MAX_STEPS && !finished; step++) {
      let done: Extract<LlmEvent, { type: "done" }> | undefined;
      const saidBefore = said;
      for await (const ev of llm.stream({ system, history: session.history, tools: mcp.tools, signal: o.signal, answerOnly: step === MAX_STEPS - 1 })) {
        if (ev.type === "text") { said += ev.text; emit({ type: "text", text: ev.text }); }
        else if (ev.type === "restart") { said = saidBefore; emit({ type: "text_reset", text: said }); }
        else done = ev;
      }
      if (!done) throw new Error("model returned no result");
      llmCount++; model = done.model;
      usage.inputTokens += done.usage.inputTokens; usage.outputTokens += done.usage.outputTokens;
      session.history.push({ role: "model", parts: done.parts });

      if (!done.calls.length) { finished = true; break; }

      const responses: any[] = [];
      for (const call of done.calls) {
        toolCount++;
        const id = `c${toolCount}`;
        const r = await runTool(mcp, session, call, id, emit, o.text);
        let shown = r.isError ? r.data : compact(call.name, r.data);
        if (call.name === "search_restaurants" && !r.isError && r.data.total_matches === 0) {
          shown = { ...shown, ...(await afterEmptySearch(mcp, call.args ?? {}, ++emptySearches, session.limit)) };
        }
        responses.push({ functionResponse: { name: call.name, ...(call.id ? { id: call.id } : {}), response: r.isError ? { error: shown } : { output: shown } } });
      }
      session.history.push({ role: "user", parts: responses });
    }
    if (!finished) {
      const msg = "\n\nI've done a lot of steps for one request. Tell me what to change and I'll continue.";
      said += msg; emit({ type: "text", text: msg });
      session.history.push({ role: "model", parts: [{ text: msg.trim() }] });
    }
  } catch (e) {
    rollback();
    throw e;
  } finally {
    await mcp?.close().catch(() => {});
  }

  if (!said.trim()) { said = "I couldn't put together a reply. Could you say that another way?"; emit({ type: "text", text: said }); }
  session.transcript.push({ role: "genie", text: said.trim() });
  session.turns++;
  emit({ type: "done", usage, tool_calls: toolCount, llm_calls: llmCount, model, ms: Date.now() - t0 });
}

/** Nothing matched: show the closest option without the price/time limit, and tell the model when to stop looking. */
async function afterEmptySearch(mcp: Awaited<ReturnType<typeof openMcp>>, args: Record<string, unknown>, count: number, limit: number | null) {
  let closest: any[] = [];
  if (args.max_price || args.max_eta_minutes || limit) {
    const { max_price, max_eta_minutes, ...rest } = args;
    const r = await mcp.call("search_restaurants", { ...rest, sort_by: "price", limit: 2 }).catch(() => null);
    if (r && !r.isError) closest = compact("search_restaurants", r.data).restaurants;
  }
  return {
    closest_outside_the_limits: closest,
    advice: count >= 2
      ? "STOP searching. Tell the user plainly that this is not available for them here and why, and offer one alternative. Do not add anything to the cart."
      : "Nothing matches. Try at most ONE more search with a valid cuisine name; otherwise tell the user it is not available and offer one alternative.",
  };
}

async function runTool(mcp: Awaited<ReturnType<typeof openMcp>>, session: Session, call: ToolCall, id: string, emit: (e: GenieEvent) => void, userText: string) {
  let args: Record<string, unknown> = { ...(call.args ?? {}) };
  const gate = session.gate;

  if (call.name === "place_order") {
    const g = gate.checkPlace();
    emit({ type: "tool_call", id, name: call.name, args: {} });
    if (!g.ok) {
      const data = { error: "not_confirmed", message: g.reason };
      emit({ type: "tool_result", id, name: call.name, ok: false, summary: "blocked: " + g.reason.slice(0, 120), blocked: true });
      return { isError: true, data };
    }
    // Whatever the model passed is discarded: the id and the large-order flag come from code.
    args = { confirmation_id: g.confirmationId, large_order_confirmed: g.large };
  } else {
    if (call.name === "search_restaurants") {
      args.limit = Math.min(Number(args.limit) || 6, 6);
      if (!args.sort_by && /\b(cheap|cheaper|cheapest|sasta|saste|sasti)\b/i.test(userText)) args.sort_by = "price";
      if (session.limit) args.max_price = Math.min(Number(args.max_price) || Infinity, session.limit);
    }
    // The limit comes from the user's own words; the model can only make it tighter.
    if (call.name === "preview_order" && session.limit) args.max_total = Math.min(Number(args.max_total) || Infinity, session.limit);
    emit({ type: "tool_call", id, name: call.name, args });
  }

  let r: { isError: boolean; data: any };
  const t = Date.now();
  try { r = await mcp.call(call.name, args); }
  catch (e: any) { r = { isError: true, data: { error: "tool_failed", message: String(e?.message ?? e).slice(0, 200) } }; }

  console.log(`tool: ${call.name} took ${Date.now() - t}ms`);
  emit({ type: "tool_result", id, name: call.name, ok: !r.isError, summary: summarize(call.name, r.data, !r.isError) });
  if (!r.isError) {
    const d = r.data;
    if (call.name === "add_to_cart") { gate.onCartChanged(); emit({ type: "cart", cart: d }); }
    else if (call.name === "view_cart") emit({ type: "cart", cart: d });
    else if (call.name === "preview_order") {
      gate.onPreview({ confirmationId: d.confirmation_id, total: d.total, needsExtra: !!d.needs_extra_confirmation });
      emit({ type: "preview", preview: { restaurant: d.restaurant?.name, items: d.items, eta_minutes: d.eta_minutes, delivery_address: d.delivery_address, total: d.total, needs_extra_confirmation: !!d.needs_extra_confirmation, expires_in_seconds: d.expires_in_seconds } });
    } else if (call.name === "place_order") {
      gate.reset(); session.limit = null; session.orderIds.push(d.order_id); emit({ type: "order", order: d });
    }
  }
  return r;
}
