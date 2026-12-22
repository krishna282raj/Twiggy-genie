import test from "node:test";
import assert from "node:assert/strict";
import { GeminiLlm } from "../src/agent/llm";

const err = (status: number) => Object.assign(new Error("x"), { status });
type B = number | "ok" | "hang";
function make(behaviour: Record<string, B>, models = ["a", "b"]) {
  const llm = new GeminiLlm("test", models[0], models.slice(1).join(","), 50);
  const calls: string[] = [];
  (llm as any).ai = { models: { generateContentStream: async ({ model }: any) => {
    calls.push(model);
    const b = behaviour[model];
    if (b === "hang") return new Promise(() => {});
    if (b !== "ok") throw err(b);
    return (async function* () { yield { candidates: [{ content: { parts: [{ text: "hi" }] } }] }; })();
  } } };
  const run = async () => { let t = ""; for await (const e of llm.stream({ system: "", history: [], tools: [] })) if (e.type === "text") t += e.text; return t; };
  return { calls, run, behaviour };
}

test("a busy model falls back, and is not tried again on the next call", async () => {
  const { calls, run } = make({ a: 503, b: "ok" });
  assert.equal(await run(), "hi");
  assert.equal(await run(), "hi");
  assert.deepEqual(calls, ["a", "a", "b", "b"]);
});
test("a model that hangs is abandoned", async () => {
  const { calls, run } = make({ a: "hang", b: "ok" });
  assert.equal(await run(), "hi");
  assert.deepEqual(calls, ["a", "a", "b"]);
});
test("missing or out-of-quota models are skipped at once", async () => {
  for (const status of [404, 429]) {
    const { calls, run } = make({ a: status, b: "ok" });
    await run();
    assert.deepEqual(calls, ["a", "b"]);
  }
});
test("when everything fails the main model gets one last try, then the error surfaces", async () => {
  const { calls, run } = make({ a: 429, b: 429 });
  await assert.rejects(run);
  assert.deepEqual(calls, ["a", "b", "a"]);
});
test("a rejected key is not retried", async () => {
  const { calls, run } = make({ a: 403, b: "ok" });
  await assert.rejects(run);
  assert.deepEqual(calls, ["a"]);
});

test("a failure half way through an answer restarts it (status only in the message, as Gemini sends it)", async () => {
  const llm = new GeminiLlm("test", "a", "b", 50);
  let n = 0;
  (llm as any).ai = { models: { generateContentStream: async () => {
    const first = n++ === 0;
    return (async function* () {
      yield { candidates: [{ content: { parts: [{ text: first ? "Hel" : "Hello" }] } }] };
      if (first) throw new Error('got status: UNAVAILABLE. {"error":{"code":503,"message":"high demand"}}');
    })();
  } } };
  let t = "";
  for await (const e of llm.stream({ system: "", history: [], tools: [] })) { if (e.type === "text") t += e.text; if (e.type === "restart") t = ""; }
  assert.equal(t, "Hello");
});
