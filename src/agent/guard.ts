// The "yes" gate. This is CODE, not a prompt: whatever the model says, place_order cannot run unless
//   1. a preview_order result was shown to the user, and
//   2. the user sent a LATER message that is a clear yes (two of them for orders above ₹2000), and
//   3. the cart has not changed since that preview.
// The confirmation id and the large-order flag are always filled in by this code, never trusted from the model.

const YES = new Set([
  "yes", "y", "yeah", "yep", "yup", "ok", "okay", "sure", "confirm", "confirmed", "go", "proceed", "place", "done", "correct", "right",
  "haan", "han", "haa", "ha", "ji", "hanji", "theek", "thik", "kar", "karo", "kardo", "krdo", "bilkul", "pakka", "chalo", "chalega",
]);
const YES_PHRASES = [/^go ahead$/, /^place (it|the order)$/, /^order (it|now)$/, /^looks good$/, /^sounds good$/, /^do it$/, /^that'?s? (fine|good|right)$/, /^yes please$/, /^haan kar do$/, /^ha kar do$/, /^theek hai$/, /^thik hai$/, /^kar do$/, /^order kar do$/, /^place kar do$/, /^ok kar do$/];
const FILLER = new Set(["please", "pls", "plz", "i", "am", "sure", "it", "now", "the", "order", "this", "that", "thanks", "thank", "you", "is", "fine", "good", "to", "me", "my", "do", "hai", "hain", "bhai", "bro", "sir", "and", "totally", "100"]);
const NO = /\b(no|not|dont|don't|do not|stop|cancel|wait|hold|nahi|nahin|mat|ruko|naa|nope|change|instead|but)\b/i;

export function isAffirmative(text: string): boolean {
  const t = text.toLowerCase().replace(/[!.,।✓👍]/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.split(" ").length > 8 || NO.test(t)) return false;
  if (YES_PHRASES.some((r) => r.test(t))) return true;
  const words = t.split(" ");
  // "yes" followed only by harmless filler ("yes I am sure", "ok place it now"); anything else is a new request.
  return !/\?/.test(text) && YES.has(words[0]) && words.every((w) => YES.has(w) || FILLER.has(w));
}

export interface PreviewInfo { confirmationId: string; total: number; needsExtra: boolean }

export class OrderGate {
  private preview: PreviewInfo | null = null;
  private yesCount = 0;           // yes messages received AFTER the current preview was shown
  private previewShownThisTurn = false;

  onUserMessage(text: string) {
    this.previewShownThisTurn = false;
    if (this.preview && isAffirmative(text)) this.yesCount++;
    else if (this.preview) this.yesCount = 0; // anything else resets: the user is talking about something else
  }
  onPreview(p: PreviewInfo) { this.preview = p; this.yesCount = 0; this.previewShownThisTurn = true; }
  /** Any cart edit makes the previewed cart stale. */
  onCartChanged() { this.preview = null; this.yesCount = 0; }
  reset() { this.preview = null; this.yesCount = 0; this.previewShownThisTurn = false; }
  hasPreview() { return !!this.preview; }

  checkPlace(): { ok: true; confirmationId: string; large: boolean } | { ok: false; reason: string } {
    const p = this.preview;
    if (!p) return { ok: false, reason: "No order preview has been shown. Call preview_order, show the cart and total to the user, and wait for their yes." };
    if (this.previewShownThisTurn || this.yesCount < 1) return { ok: false, reason: "The user has not said yes to this preview yet. Show it and stop; wait for their next message." };
    if (p.needsExtra && this.yesCount < 2) return { ok: false, reason: `This order is above ₹2000 (₹${p.total}). Ask the user to confirm a second time, clearly mentioning the total, then wait.` };
    return { ok: true, confirmationId: p.confirmationId, large: p.needsExtra };
  }
}
