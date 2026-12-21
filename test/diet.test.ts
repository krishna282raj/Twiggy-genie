import test from "node:test";
import assert from "node:assert/strict";
import { conflictsFor, dietAllows, normaliseAllergens, normaliseDiet } from "../src/lib/diet";
import { etaMinutes, haversineKm, normaliseCity } from "../src/lib/geo";

const dish = (o: Partial<Parameters<typeof dietAllows>[1]> = {}) =>
  ({ veg_type: "veg" as const, jain_friendly: false, allergens: [] as string[], ...o });

test("diet rules", () => {
  assert.equal(dietAllows("veg", dish({ veg_type: "egg" })), false);
  assert.equal(dietAllows("veg", dish({ veg_type: "nonveg" })), false);
  assert.equal(dietAllows("eggetarian", dish({ veg_type: "egg" })), true);
  assert.equal(dietAllows("eggetarian", dish({ veg_type: "nonveg" })), false);
  assert.equal(dietAllows("jain", dish({ jain_friendly: false })), false);
  assert.equal(dietAllows("jain", dish({ jain_friendly: true })), true);
  assert.equal(dietAllows("nonveg", dish({ veg_type: "nonveg" })), true);
});

test("allergen conflicts, including egg dishes with missing allergen tag", () => {
  const u = { diet: "nonveg" as const, allergens: ["egg", "peanut"] };
  assert.equal(conflictsFor(u, dish({ allergens: ["peanut"] })).length, 1);
  assert.equal(conflictsFor(u, dish({ veg_type: "egg", allergens: [] })).length, 1);
  assert.equal(conflictsFor(u, dish()).length, 0);
});

test("normalisation", () => {
  assert.equal(normaliseDiet("Vegetarian"), "veg");
  assert.equal(normaliseDiet("non-veg"), "nonveg");
  assert.equal(normaliseDiet("keto"), null);
  assert.deepEqual(normaliseAllergens(["Peanuts", "tree nut", "xyz"]), { ok: ["peanut", "tree_nut"], unknown: ["xyz"] });
  assert.equal(normaliseCity("Bangalore"), "Bengaluru");
  assert.equal(normaliseCity("Atlantis"), null);
});

test("ETA = prep + travel", () => {
  const km = haversineKm(12.9716, 77.5946, 13.04221, 77.61355);
  assert.ok(km > 7 && km < 9);
  assert.equal(etaMinutes(10, 0), 10);
  assert.equal(etaMinutes(10, 15), 40); // 15 km at 30 km/h = 30 min travel
  assert.ok(etaMinutes(10, 10) > etaMinutes(10, 1));
});
