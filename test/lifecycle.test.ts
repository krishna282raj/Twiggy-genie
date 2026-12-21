import test from "node:test";
import assert from "node:assert/strict";
import { CANCELLABLE, minutesRemaining, statusAt } from "../src/lib/lifecycle";

const t0 = new Date("2026-12-21T12:00:00Z");
const at = (sec: number) => new Date(t0.getTime() + sec * 1000);

test("status follows PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED", () => {
  // 30-minute order at real speed = 1800 s
  assert.equal(statusAt(t0, at(0), 30, 1), "PLACED");
  assert.equal(statusAt(t0, at(150), 30, 1), "ACCEPTED");        // >= 8% (144 s)
  assert.equal(statusAt(t0, at(400), 30, 1), "PREPARING");       // >= 20%
  assert.equal(statusAt(t0, at(1200), 30, 1), "OUT_FOR_DELIVERY"); // >= 60%
  assert.equal(statusAt(t0, at(1800), 30, 1), "DELIVERED");
  assert.equal(statusAt(t0, at(99999), 30, 1), "DELIVERED");
});

test("simulation speed compresses time", () => {
  assert.equal(statusAt(t0, at(180), 30, 10), "DELIVERED"); // 30 min / 10 = 3 min
  assert.equal(statusAt(t0, at(5), 30, 10), "PLACED");
});

test("minutes remaining counts down to zero", () => {
  assert.equal(minutesRemaining(t0, at(0), 30, 1), 30);
  assert.equal(minutesRemaining(t0, at(900), 30, 1), 15);
  assert.equal(minutesRemaining(t0, at(5000), 30, 1), 0);
});

test("cancellation window closes when the rider picks up", () => {
  assert.deepEqual(CANCELLABLE, ["PLACED", "ACCEPTED", "PREPARING"]);
});
