// Picks the reply language in code. Small models otherwise drift into Hinglish because the prompt mentions it.
export type Lang = "English" | "Hinglish" | "Hindi";

const HINGLISH = new Set(("kuch kuchh aur sasta saste teekha tikha teekhi mangwao mangao mangwa mangwana chahiye chaiye karo kardo krdo kar karna do dedo dena de " +
  "hai hain nahi nahin mat mujhe mujhko mera mere meri hum hume khana khaana khane bhook bhookh lagi haan han haa ji theek thik accha acha achha " +
  "bhai yaar kya kaise kitna kitne kab kahan wala wali wale ke ka ki ko se mein bina ek teen chaar log logon jaldi abhi aaj raat subah dopahar shaam " +
  "hata hatao badal badlo dikhao batao rehne ruko bas zyada kam").split(" "));
// also ordinary English words, so they do not count on their own
const AMBIGUOUS = new Set(["do", "de", "ki", "ka", "ko", "se", "han", "ji", "kam", "mat", "bas", "ek", "log", "kar", "hum", "mere"]);

export function replyLanguage(text: string, previous: Lang = "English"): Lang {
  if (/[\u0900-\u097F]/.test(text)) return "Hindi";
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const hits = words.filter((w) => HINGLISH.has(w));
  if (hits.some((w) => !AMBIGUOUS.has(w)) || hits.length >= 2) return "Hinglish";
  return words.length <= 1 ? previous : "English"; // "yes", "ok", "2": stay in the language of the chat
}
