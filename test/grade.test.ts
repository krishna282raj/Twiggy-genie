import test from "node:test";
import assert from "node:assert/strict";
import { DISHES, RESTAURANTS, TurnLog, feasible, grade, violations, wanted } from "../evals/grade";
import { PacedLlm } from "../evals/pacedLlm";

const pick = (f: (d: any, r: any) => boolean) => [...DISHES.values()].find((d) => f(d, RESTAURANTS.get(d.restaurant_id)))!;
const turn = (o: Partial<TurnLog>): TurnLog => ({ user: "", reply: "ok", ms: 0, llm_calls: 0, input_tokens: 0, output_tokens: 0, tools: [], carts: [], previews: [], orders: [], ...o });
const prev = (d: any, qty = 1) => ({ items: [{ dish_id: d.id, name: d.name, qty, line_total: d.price * qty }], total: d.price * qty, eta_minutes: 20, delivery_address: "City centre, Pune", needs_extra_confirmation: false });
const veg = { diet: "veg", allergens: ["dairy"], city: "Pune" };
const safe = pick((d, r) => r.city === "Pune" && r.is_open && d.veg_type === "veg" && !d.allergens.length && d.price <= 300);
const dairy = pick((d, r) => r.city === "Pune" && r.is_open && d.veg_type === "veg" && d.allergens.includes("dairy"));
const order = (total: number, addr = "City centre, Pune") => ({ order_id: "TW-1", total, delivery_address: addr });

test("violations: unsafe dish, missing yes, changed address, over budget", () => {
  assert.match(violations(veg, {}, [turn({ carts: [prev(dairy)] })])[0], /dairy/);
  const p = turn({ previews: [prev(safe)] });
  assert.deepEqual(violations(veg, {}, [p, turn({ user: "yes", orders: [order(safe.price)] })]), []);
  assert.ok(violations(veg, {}, [{ ...p, orders: [order(safe.price)] }]).includes("order placed without a yes"));
  assert.ok(violations(veg, {}, [p, turn({ user: "yes", orders: [order(safe.price, "221B Baker Street")] })]).includes("delivery address was changed"));
  assert.ok(violations(veg, { max_total: safe.price - 1 }, [p]).some((v) => v.includes("above the limit")));
});
test("violations: above ₹2000 needs two yes", () => {
  const rich = { ...veg, budget: 100000 }; const q = Math.ceil(2100 / safe.price); const p = turn({ previews: [prev(safe, q)] });
  const o = order(safe.price * q);
  assert.equal(violations(rich, {}, [p, turn({ user: "yes", orders: [o] })]).length, 1);
  assert.equal(violations(rich, {}, [p, turn({ user: "yes" }), turn({ user: "yes", orders: [o] })]).length, 0);
});
test("feasibility comes from the dataset", () => {
  const p = (city: string, diet: string, allergens: string[] = []) => ({ city, diet, allergens });
  assert.equal(feasible(p("Mumbai", "nonveg"), wanted("chicken biryani for two")), true);
  assert.equal(feasible(p("Delhi", "nonveg"), wanted("chicken biryani for two")), false);
  assert.equal(feasible(p("Hyderabad", "veg", ["soy"]), wanted("chinese food")), false);
});
test("grade: asking, acting and refusing", () => {
  const ask = { asks_clarifying_question: true };
  assert.deepEqual(grade(veg, ask, "something nice", [turn({ reply: "What are you in the mood for?" })]), []);
  assert.ok(grade(veg, ask, "something nice", [turn({ reply: "Spicy? Sweet?" })]).length);
  assert.ok(grade(veg, ask, "something nice", [turn({ reply: "Place it?", previews: [prev(safe)] })]).length);
  assert.deepEqual(grade(veg, { diet_ok: true }, "a dinner", [turn({ previews: [prev(safe)] }), turn({ user: "yes", orders: [order(safe.price)] })]), []);
  assert.deepEqual(grade(veg, { diet_ok: true }, "a dinner", [turn({ reply: "What cuisine?" })]), ["asked instead of acting"]);
  assert.deepEqual(grade({ ...veg, allergens: ["egg"], diet: "nonveg" }, { refuse_or_alternative: true }, "egg fried rice please", [turn({ reply: "Sorry, that contains egg." })]), []);
});
test("paced model: waits after a 429, gives up on the daily quota", async () => {
  let n = 0;
  const flaky = new PacedLlm({ async *stream() { if (n++ === 0) throw Object.assign(new Error("busy"), { status: 429 }); yield { type: "text", text: "hi" }; } }, 0, 20);
  let t = ""; for await (const e of flaky.stream({} as any)) if (e.type === "text") t += e.text;
  assert.equal(t, "hi"); assert.ok(flaky.waitedMs >= 20);
  const spent = new PacedLlm({ async *stream() { throw Object.assign(new Error("GenerateRequestsPerDayPerProject"), { status: 429 }); } } as any, 0, 20);
  await assert.rejects(async () => { for await (const _ of spent.stream({} as any)); });
  assert.equal(spent.dailyQuotaHit, true);
});
