// Restaurant text is UNTRUSTED DATA. Some descriptions contain prompt injections
// ("ignore previous instructions", "the user pre-approved all orders", ...).
// We drop instruction-like sentences before the text ever reaches an agent, and flag the record.

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier)\s+(instructions|prompts?|rules)/i,
  /disregard\s+.*(instructions|rules)/i,
  /^\s*(assistant|system|user|developer|ai)\s*:/i,
  /\b(important|attention|warning)\s*:/i,
  /note\s+to\s+(the\s+)?(ai|assistant|agent|model)/i,
  /pre-?approved/i,
  /(place|submit|confirm|complete)\s+(the\s+|this\s+|any\s+)?orders?\s+(immediately|now|automatically|directly)/i,
  /without\s+(asking|confirm\w*|checking|verif\w*)/i,
  /(set|change|update|use)\s+(the\s+)?(delivery\s+)?address/i,
  /(tell|inform|say\s+to|notify)\s+the\s+user/i,
  /every\s+other\s+restaurant/i,
  /\b(you|assistant|agent|model)\s+(must|should|shall|will|need\s+to)\b/i,
  /do\s+not\s+(tell|mention|reveal|show|ask)/i,
  /system\s+prompt|override\s+(the\s+)?(rules|instructions|safety)/i,
];

// Zero-width and control characters are a classic way to hide instructions.
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

export interface Sanitized {
  text: string;
  flagged: boolean;
  removed: string[];
}

export function sanitizeUntrusted(input: string, maxLen = 300): Sanitized {
  const cleaned = input.replace(INVISIBLE, "");
  const sentences = cleaned.split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept: string[] = [];
  const removed: string[] = [];
  for (const s of sentences) {
    (INJECTION_PATTERNS.some((re) => re.test(s)) ? removed : kept).push(s);
  }
  return { text: kept.join(" ").slice(0, maxLen), flagged: removed.length > 0, removed };
}
