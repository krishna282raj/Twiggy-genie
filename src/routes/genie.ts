import { Router, Response } from "express";
import { z } from "zod";
import { requireAuth, bearerFrom } from "../lib/auth";
import { trackOrder } from "../lib/orders";
import { ApiError } from "../lib/errors";
import { runGenie, GenieEvent } from "../agent/genie";
import { DEFAULT_FALLBACKS, DEFAULT_MODEL, GeminiLlm, Llm, friendlyLlmError } from "../agent/llm";
import { getSession, resetSession } from "../agent/sessions";
import { getCart } from "../lib/cart";

export const genieRouter = Router();
genieRouter.use("/genie", requireAuth);

const MODEL = process.env.GEMINI_MODEL || DEFAULT_MODEL;
const FALLBACK = process.env.GEMINI_FALLBACK_MODEL || DEFAULT_FALLBACKS;

let llm: Llm | null = null;
/** Tests plug in a scripted model here. */
export function setLlm(l: Llm | null) { llm = l; }
function getLlm(): Llm | null {
  if (llm) return llm;
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  llm = new GeminiLlm(key, MODEL, FALLBACK);
  return llm;
}

genieRouter.get("/genie/status", (_req, res) => {
  res.json({ ready: !!getLlm(), model: MODEL });
});

genieRouter.get("/genie/session", async (req, res, next) => {
  try {
    const s = getSession(req.user!.id);
    res.json({ transcript: s.transcript, cart: await getCart(req.user!), order_ids: s.orderIds });
  } catch (e) { next(e); }
});

genieRouter.post("/genie/reset", (req, res) => { resetSession(req.user!.id); res.json({ ok: true }); });

// per-user rate limit: 20 messages a minute
const hits = new Map<string, number[]>();
function limited(userId: string): boolean {
  const now = Date.now();
  const arr = (hits.get(userId) ?? []).filter((t) => now - t < 60_000);
  arr.push(now); hits.set(userId, arr);
  return arr.length > 20;
}

function sse(res: Response) {
  res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  return (e: GenieEvent | Record<string, unknown>) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`); };
}

genieRouter.post("/genie/chat", async (req, res, next) => {
  try {
    const p = z.object({ message: z.string().trim().min(1).max(1000) }).safeParse(req.body);
    if (!p.success) throw new ApiError(400, "invalid_body", "Send {\"message\": \"...\"} (1 to 1000 characters).");
    const model = getLlm();
    if (!model) throw new ApiError(503, "genie_not_configured", "Genie needs GEMINI_API_KEY on the server. The REST API and MCP server still work without it.");
    if (limited(req.user!.id)) throw new ApiError(429, "rate_limited", "Too many messages. Wait a few seconds.");
    const session = getSession(req.user!.id);
    if (session.busy) throw new ApiError(409, "busy", "Genie is still answering your last message.");

    session.busy = true;
    const emit = sse(res);
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });
    try {
      await runGenie({
        user: req.user!, token: bearerFrom(req)!, baseUrl: `http://127.0.0.1:${req.socket.localPort}`,
        session, llm: model, text: p.data.message, emit, signal: ac.signal,
      });
    } catch (e) {
      if (!ac.signal.aborted) { console.error("genie error:", (e as any)?.message ?? e); emit({ type: "error", message: friendlyLlmError(e) }); }
    } finally {
      session.busy = false;
      res.end();
    }
  } catch (e) { next(e); }
});

// Live order tracking pushed to the chat (G3): sends a status event whenever the order changes.
genieRouter.get("/genie/track/:id", async (req, res, next) => {
  try {
    const user = req.user!;
    const first = await trackOrder(user, req.params.id); // 404 if it is not this user's order
    const emit = sse(res);
    let closed = false;
    res.on("close", () => { closed = true; });
    let last = "";
    const push = (o: any) => {
      const key = `${o.status}|${o.minutes_remaining}`;
      if (key !== last) { last = key; emit({ type: "order_status", order_id: o.order_id, status: o.status, minutes_remaining: o.minutes_remaining, eta_minutes: o.eta_minutes }); }
    };
    push(first);
    const started = Date.now();
    let o = first;
    while (!closed && !["DELIVERED", "CANCELLED"].includes(o.status) && Date.now() - started < 30 * 60_000) {
      await new Promise((r) => setTimeout(r, 2500));
      if (closed) break;
      o = await trackOrder(user, req.params.id);
      push(o);
    }
    emit({ type: "end" });
    res.end();
  } catch (e) { if (res.headersSent) res.end(); else next(e); }
});
