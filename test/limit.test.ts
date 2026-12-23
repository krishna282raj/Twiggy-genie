import test from "node:test";
import assert from "node:assert/strict";
import { statedLimit } from "../src/agent/limit";

test("spending limits are read from the user's words", () => {
  const cases: [string, number | null][] = [
    ["order something spicy under 300 that arrives in 30 minutes", 300], ["a dessert under 150", 150], ["lunch below ₹1,200 please", 1200],
    ["200 ke andar kuch teekha", 200], ["my budget is 450", 450], ["up to rs 400 is fine", 400], ["500 rupaye tak", 500],
    ["deliver within 30 minutes", null], ["under 45 min", null], ["chicken biryani for two", null], ["order from Spice House 7", null], ["dinner for 4 people", null],
  ];
  for (const [t, n] of cases) assert.equal(statedLimit(t), n, t);
});
