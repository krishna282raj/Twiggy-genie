import test from "node:test";
import assert from "node:assert/strict";
import { replyLanguage } from "../src/agent/language";

test("English messages get English replies", () => {
  for (const t of ["veg lunch under 250", "make it two", "do you have dosa?", "swap the paneer for something less spicy"]) assert.equal(replyLanguage(t, "Hinglish"), "English", t);
});
test("Hinglish and Hindi are detected", () => {
  for (const t of ["kuch teekha aur sasta", "haan kar do", "mujhe dosa chahiye", "ek aur"]) assert.equal(replyLanguage(t), "Hinglish", t);
  assert.equal(replyLanguage("मुझे खाना चाहिए"), "Hindi");
});
test("one-word replies keep the language of the chat", () => {
  assert.equal(replyLanguage("yes", "Hinglish"), "Hinglish");
  assert.equal(replyLanguage("2", "Hindi"), "Hindi");
});
