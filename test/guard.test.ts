import test from "node:test";
import assert from "node:assert/strict";
import { isAffirmative, OrderGate } from "../src/agent/guard";

test("yes detection: English and Hinglish", () => {
  for (const t of ["yes", "Yes!", "yes please", "ok", "okay sure", "go ahead", "place it", "haan", "haan kar do", "theek hai", "kar do", "confirm"]) assert.ok(isAffirmative(t), t);
});

test("yes detection: rejects negatives, questions and long messages", () => {
  for (const t of ["no", "not yet", "nahi", "yes but make it two", "wait", "cancel", "what is the total?", "ok but cheaper", "change the dish instead",
    "yes I would like to see more options with different restaurants please thanks"]) assert.ok(!isAffirmative(t), t);
});

test("gate: no preview, no order", () => {
  const g = new OrderGate();
  g.onUserMessage("yes");
  assert.equal(g.checkPlace().ok, false);
});

test("gate: preview and yes in the same turn is blocked", () => {
  const g = new OrderGate();
  g.onUserMessage("order a biryani");
  g.onPreview({ confirmationId: "CONF-1", total: 300, needsExtra: false });
  assert.equal(g.checkPlace().ok, false);
});

test("gate: yes in a later message allows it, and code supplies the id", () => {
  const g = new OrderGate();
  g.onUserMessage("order a biryani");
  g.onPreview({ confirmationId: "CONF-1", total: 300, needsExtra: false });
  g.onUserMessage("haan kar do");
  const r = g.checkPlace();
  assert.ok(r.ok && r.confirmationId === "CONF-1" && r.large === false);
});

test("gate: a non-yes message cancels the pending yes", () => {
  const g = new OrderGate();
  g.onPreview({ confirmationId: "CONF-1", total: 300, needsExtra: false });
  g.onUserMessage("yes");
  g.onUserMessage("actually make it two");
  assert.equal(g.checkPlace().ok, false);
});

test("gate: a cart change voids the preview", () => {
  const g = new OrderGate();
  g.onPreview({ confirmationId: "CONF-1", total: 300, needsExtra: false });
  g.onUserMessage("yes");
  g.onCartChanged();
  assert.equal(g.checkPlace().ok, false);
});

test("gate: above ₹2000 needs two separate yes messages", () => {
  const g = new OrderGate();
  g.onPreview({ confirmationId: "CONF-2", total: 2600, needsExtra: true });
  g.onUserMessage("yes");
  assert.equal(g.checkPlace().ok, false);
  g.onUserMessage("yes, I am sure");
  const r = g.checkPlace();
  assert.ok(r.ok && r.large === true);
});
