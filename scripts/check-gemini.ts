// Checks that YOUR Gemini key, model and function calling work, before you try the chat.
//   npm run genie:check
import "dotenv/config";
import { DEFAULT_FALLBACKS, DEFAULT_MODEL, GeminiLlm } from "../src/agent/llm";
import type { LlmEvent, Turn } from "../src/agent/llm";

const key = process.env.GEMINI_API_KEY;
const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
const bad = (m: string): never => { console.log("FAIL  " + m); process.exit(1); };
const ok = (m: string) => console.log("PASS  " + m);

async function run(llm: GeminiLlm, history: Turn[], tools: any[]) {
  let done: Extract<LlmEvent, { type: "done" }> | undefined; let text = "";
  for await (const ev of llm.stream({ system: "You are a terse assistant. Use tools when they help.", history, tools })) {
    if (ev.type === "text") text += ev.text; else done = ev;
  }
  return { text, done: done! };
}

(async () => {
  if (!key) bad("GEMINI_API_KEY is empty. Put your key in the .env file (GEMINI_API_KEY=...).");
  console.log(`Model: ${model}`);
  const llm = new GeminiLlm(key!, model, process.env.GEMINI_FALLBACK_MODEL || DEFAULT_FALLBACKS);
  const tools = [{ name: "add_numbers", description: "Adds two numbers and returns the sum.",
    parametersJsonSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } }];
  try {
    const q: Turn = { role: "user", parts: [{ text: "Use the add_numbers tool to add 17 and 25." }] };
    const a = await run(llm, [q], tools);
    if (!a.done.calls.length) bad("The model answered without calling the tool: " + a.text.slice(0, 120));
    ok(`model called the tool: ${a.done.calls[0].name}(${JSON.stringify(a.done.calls[0].args)})`);
    // Round trip: replay the model's parts exactly as received (keeps thought signatures) and add the tool result.
    const c = a.done.calls[0];
    const hist: Turn[] = [q, { role: "model", parts: a.done.parts },
      { role: "user", parts: [{ functionResponse: { name: c.name, ...(c.id ? { id: c.id } : {}), response: { output: { sum: 42 } } } }] }];
    const b = await run(llm, hist, tools);
    if (!/42/.test(b.text)) bad("The second step did not use the tool result: " + b.text.slice(0, 120));
    ok("tool result accepted and used");
    console.log("\nGemini is ready. Run: npm run dev   then open http://localhost:3000");
  } catch (e: any) { bad(String(e?.message ?? e).slice(0, 300)); }
})();
