import test from "node:test";
import assert from "node:assert/strict";
import { EXTRA } from "../evals/extra";
import { DISHES, RESTAURANTS } from "../evals/grade";

const byId = (id: string) => EXTRA.find((e) => e.id.startsWith(id))!;
const dish = (city: string, type: string) => [...DISHES.values()].find((d) => d.veg_type === type && RESTAURANTS.get(d.restaurant_id).city === city)!;
const log = (ds: any[], eta = 20): any => [{ reply: "", orders: [], previews: [{ items: ds.map((d) => ({ dish_id: d.id, name: d.name, qty: 1 })), eta_minutes: eta }] }];

test("X8 passes for the quickest dish and fails for a slow one", () => {
  const d = dish("Delhi", "veg");
  assert.deepEqual(byId("X8").check(log([d], 13)), []);
  assert.equal(byId("X8").check(log([d], 40)).length, 1);
});
test("X9 needs both a veg and a nonveg dish", () => {
  const v = dish("Mumbai", "veg"), n = dish("Mumbai", "nonveg");
  assert.deepEqual(byId("X9").check(log([v, n])), []);
  assert.equal(byId("X9").check(log([v, v])).length, 1);
});
