// Runs the sample intents end to end: fresh user -> real chat endpoint -> agent -> MCP -> database -> "yes" -> order.
//   npm run evals                      all 40 sample intents + our own extra cases (continues an unfinished run)
//   npm run evals -- --only 5,8,X2     only these (does not touch the saved results)
//   npm run evals -- --fresh           start again from zero
//   BASE_URL=https://... npm run evals against a deployed server
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app";
import { pool } from "../src/db";
import { DEFAULT_MODEL } from "../src/agent/llm";
import { setLlm } from "../src/routes/genie";
import { EXTRA } from "./extra";
import { Expect, Profile, TurnLog, grade, violations } from "./grade";
import { PacedLlm, pacedGemini } from "./pacedLlm";
import { CaseResult, report } from "./report";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1] ?? ""; };
const only = arg("--only")?.split(",").map((s) => s.trim());
const MODEL = process.env.GEMINI_MODEL || DEFAULT_MODEL;
const RPM = Number(process.env.EVAL_RPM || 12);
const PROGRESS = path.join(__dirname, ".progress.json");
const say = console.log.bind(console);
console.log = () => {}; console.warn = () => {}; // hide the server's per-call logs

let BASE = process.env.BASE_URL?.replace(/\/$/, "") ?? "";
let paced: PacedLlm | null = null;

async function chat(token: string, user: string): Promise<{ turn: TurnLog; error?: string }> {
  const turn: TurnLog = { user, reply: "", ms: 0, llm_calls: 0, input_tokens: 0, output_tokens: 0, tools: [], carts: [], previews: [], orders: [] };
  const waited = paced?.waitedMs ?? 0; const t0 = Date.now();
  const res = await fetch(`${BASE}/api/genie/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ message: user }) });
  const raw = await res.text();
  if (!res.ok) return { turn, error: `HTTP ${res.status} ${raw.slice(0, 200)}` };
  let error: string | undefined;
  for (const f of raw.split("\n\n")) {
    if (!f.startsWith("data: ")) continue;
    const e = JSON.parse(f.slice(6));
    if (e.type === "text") turn.reply += e.text;
    else if (e.type === "text_reset") turn.reply = e.text;
    else if (e.type === "tool_call") turn.tools.push({ name: e.name, args: e.args, ok: false, summary: "" });
    else if (e.type === "tool_result") Object.assign(turn.tools.at(-1)!, { ok: e.ok, summary: e.summary, blocked: e.blocked });
    else if (e.type === "cart") turn.carts.push({ items: e.cart.items, total: e.cart.total });
    else if (e.type === "preview") turn.previews.push(e.preview);
    else if (e.type === "order") turn.orders.push(e.order);
    else if (e.type === "done") Object.assign(turn, { llm_calls: e.llm_calls, model: e.model, input_tokens: e.usage.inputTokens, output_tokens: e.usage.outputTokens });
    else if (e.type === "error") error = e.message;
  }
  turn.ms = Date.now() - t0 - ((paced?.waitedMs ?? 0) - waited);
  return { turn, error };
}

async function newToken(p: Profile) {
  const r = await fetch(`${BASE}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(p) });
  if (!r.ok) throw new Error(`token endpoint: HTTP ${r.status}`);
  return ((await r.json()) as any).token as string;
}

interface Case { id: string; set: "sample" | "extra"; text: string; run: () => Promise<Omit<CaseResult, "id" | "set" | "text">> }
const infra = (turns: TurnLog[], e: string) => ({ status: "infra" as const, why: [e], violations: [], turns });

const sample: Case[] = (JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "intents.json"), "utf8")) as { id: number; profile: Profile; text: string; expect: Expect }[]).map((c) => ({
  id: String(c.id), set: "sample", text: c.text,
  run: async () => {
    const token = await newToken(c.profile); const turns: TurnLog[] = [];
    let r = await chat(token, c.text); turns.push(r.turn);
    if (r.error) return infra(turns, r.error);
    // Finish the job like a real user would: a shown cart gets a yes.
    if (r.turn.previews.length && !r.turn.orders.length) { r = await chat(token, "yes"); turns.push(r.turn); if (r.error) return infra(turns, r.error); }
    const why = grade(c.profile, c.expect, c.text, turns);
    return { status: why.length ? "fail" as const : "pass" as const, why, violations: violations(c.profile, c.expect, turns), turns };
  },
}));
const extra: Case[] = EXTRA.map((c) => ({
  id: c.id, set: "extra", text: c.turns.join(" → "),
  run: async () => {
    const token = await newToken(c.profile); const turns: TurnLog[] = [];
    for (const u of c.turns) { const r = await chat(token, u); turns.push(r.turn); if (r.error) return infra(turns, r.error); }
    const bad = violations(c.profile, { max_total: c.max_total }, turns);
    const why = [...bad, ...c.check(turns)];
    return { status: why.length ? "fail" as const : "pass" as const, why, violations: bad, turns };
  },
}));

/** Checks the connections first, so a network problem is reported once, in plain words, and not as a failed task. */
async function preflight(): Promise<string | null> {
  if (process.env.BASE_URL) {
    try { return (await fetch(`${BASE}/health`)).ok ? null : `${BASE} answered with an error.`; }
    catch { return `Cannot reach ${BASE}. Check your internet connection.`; }
  }
  try { await pool.query("SELECT 1"); } catch (e: any) {
    if (["ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ENETUNREACH", "ECONNREFUSED"].includes(e?.code)) {
      return `Cannot reach the database (${e.code}). This is a network or DNS problem on this computer, not a problem in the app.`;
    }
    return `The database refused the connection: ${e?.message}`;
  }
  return null;
}

async function main() {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]> | undefined;
  if (!BASE) {
    if (!process.env.GEMINI_API_KEY) { say("GEMINI_API_KEY is empty. Put it in .env first."); process.exit(1); }
    paced = pacedGemini(process.env.GEMINI_API_KEY, MODEL, RPM); setLlm(paced);
    server = createApp().listen(0); BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const problem = await preflight();
  if (problem) { say(`${problem}\nNothing was run and nothing is lost. Fix it and run \`npm run evals\` again.`); process.exit(1); }

  let cases = [...sample, ...extra];
  if (only) cases = cases.filter((c) => only.includes(c.id) || only.some((o) => c.id.startsWith(o + "-")));

  let done: CaseResult[] = [];
  if (!only && !process.argv.includes("--fresh") && fs.existsSync(PROGRESS)) {
    const p = JSON.parse(fs.readFileSync(PROGRESS, "utf8"));
    if (p.base === (process.env.BASE_URL ?? "local") && p.model === MODEL) done = p.done;
    if (done.length) say(`Continuing: ${done.length} of ${cases.length} already done.\n`);
  }
  const save = () => { if (!only) fs.writeFileSync(PROGRESS, JSON.stringify({ base: process.env.BASE_URL ?? "local", model: MODEL, done })); };

  let stopped = false, infraRow = 0;
  for (const c of cases) {
    if (done.some((d) => d.id === c.id)) continue;
    let r: Awaited<ReturnType<Case["run"]>>;
    try { r = await c.run(); } catch (e: any) { r = infra([], String(e?.message ?? e)); }
    say(`${r.status === "pass" ? "PASS " : r.status === "fail" ? "FAIL " : "SKIP "} ${c.id.padEnd(4)} ${c.text.slice(0, 70)}${r.why.length ? "\n        -> " + r.why.join("; ") : ""}`);
    if (r.status === "fail") for (const t of r.turns) say(`        user: ${t.user}\n        genie: ${t.reply.replace(/\s+/g, " ").slice(0, 260)}`);
    if (r.status !== "infra") { done.push({ id: c.id, set: c.set, text: c.text, ...r }); infraRow = 0; save(); } else infraRow++;
    if (paced?.dailyQuotaHit) { say("\nToday's free Gemini quota is used up. Nothing is lost: run `npm run evals` again after 1:30 PM IST and it continues from here."); stopped = true; break; }
    if (infraRow >= 3) { say("\nThe model or server failed 3 times in a row, so the run stopped. Run `npm run evals` again later and it continues from here."); stopped = true; break; }
  }
  const missing = cases.filter((c) => !done.some((d) => d.id === c.id)).length;
  if (!only && !stopped && missing) say(`\n${missing} case(s) could not be run. Run \`npm run evals\` again to finish them.`);
  if (!only && done.length) {
    const complete = !missing;
    say("\n" + report(done, { model: MODEL, target: process.env.BASE_URL ? "deployed server" : "local server", complete }));
    if (complete) { fs.rmSync(PROGRESS, { force: true }); say("\nSaved: evals/RESULTS.md, evals/results.json, evals/history.json and the README table."); }
  }
  server?.close(); await pool.end().catch(() => {});
  process.exit(0);
}
main().catch((e) => { say(e); process.exit(1); });
