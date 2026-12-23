// Reads a spending limit straight from the user's words, so it holds even if the model forgets to pass it on.
const N = "(?:₹|rs\\.?|inr|rupees)?\\s*(\\d{1,3}(?:,\\d{2,3})+|\\d{2,6})\\s*(?:₹|rs\\.?|inr|rupees|rupaye|rupay|bucks|/-)?";
const NOT_MONEY = "(?!\\s*(?:\\d|min|mins|minutes|minute|hour|hours|km|people|log|cal|kcal|ghante))";
const BEFORE = new RegExp(`\\b(?:under|below|less than|within|max|maximum|upto|up to|not more than|no more than|at most|budget(?: is| of)?|limit(?: is| of)?)\\s*:?\\s*${N}\\b${NOT_MONEY}`, "i");
const AFTER = new RegExp(`${N}\\s*(?:ke andar|ke ander|ke neeche|ke niche|se kam|tak|or less|max|maximum)\\b`, "i");

/** The limit in rupees the user stated in this message, or null. */
export function statedLimit(text: string): number | null {
  const m = BEFORE.exec(text) ?? AFTER.exec(text);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}
