import { OrderGate } from "./guard";
import type { Lang } from "./language";
import type { Turn } from "./llm";

export interface Session {
  history: Turn[];                                   // exactly what the model sees (parts kept verbatim)
  transcript: { role: "user" | "genie"; text: string }[]; // what the UI shows after a reload
  gate: OrderGate;
  turns: number;
  busy: boolean;
  lastUsed: number;
  orderIds: string[];
  lang: Lang;
  limit: number | null; // spending limit the user stated for the current order
}

export const newSession = (): Session => ({ history: [], transcript: [], gate: new OrderGate(), turns: 0, busy: false, lastUsed: Date.now(), orderIds: [], lang: "English", limit: null });

const TTL_MS = 3 * 60 * 60 * 1000;
const MAX_TURNS = 80;
const store = new Map<string, Session>();

export function getSession(userId: string): Session {
  const now = Date.now();
  for (const [k, s] of store) if (!s.busy && now - s.lastUsed > TTL_MS) store.delete(k);
  let s = store.get(userId);
  if (!s || s.turns >= MAX_TURNS) { s = newSession(); store.set(userId, s); }
  s.lastUsed = now;
  return s;
}
export function resetSession(userId: string) { store.set(userId, newSession()); }
