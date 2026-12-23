import test from "node:test";
import assert from "node:assert/strict";
import { searchTokens } from "../src/lib/catalog";

const jain = { diet: "jain" as const, allergens: ["gluten"] };
const veg = { diet: "veg" as const, allergens: [] };

test("words the profile already enforces do not hide results", () => {
  assert.deepEqual(searchTokens("jain food, gluten free", jain), []);
  assert.deepEqual(searchTokens("jain khichdi", jain), ["khichdi"]);
});
test("words the profile does not enforce are kept, so nothing unsafe is shown silently", () => {
  assert.deepEqual(searchTokens("jain khichdi", veg), ["jain", "khichdi"]);
  assert.deepEqual(searchTokens("gluten free dosa", veg), ["gluten", "free", "dosa"]);
});
test("normal searches are unchanged", () => {
  assert.deepEqual(searchTokens("Masala Dosa", veg), ["masala", "dosa"]);
  assert.deepEqual(searchTokens("Dosa House 41", jain), ["dosa", "house", "41"]);
});
