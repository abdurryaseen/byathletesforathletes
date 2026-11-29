// Keyword matching: case-insensitive, whole word, anywhere in the text.
// Multi-word keywords match as a phrase ("free guide" matches "the FREE   guide pls").

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** NFKC folds fancy Unicode fonts (𝐆𝐔𝐈𝐃𝐄, ｇｕｉｄｅ) to plain letters. */
export function normalizeText(s: string): string {
  return (s || "").normalize("NFKC").toLowerCase();
}

export function cleanKeywords(list: unknown): string[] {
  const arr = Array.isArray(list) ? list : typeof list === "string" ? list.split(",") : [];
  const out: string[] = [];
  for (const k of arr) {
    const v = normalizeText(String(k)).trim().replace(/\s+/g, " ");
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

const cache = new Map<string, RegExp>();
function keywordRe(keyword: string): RegExp {
  let re = cache.get(keyword);
  if (!re) {
    const body = keyword.split(" ").map(escapeRe).join("\\s+");
    re = new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, "iu");
    cache.set(keyword, re);
  }
  return re;
}

/**
 * Returns the keyword that matched, "*" when the automation has no keywords (any text matches),
 * or null when nothing matched.
 */
export function matchKeyword(text: string, keywords: string[]): string | null {
  if (!keywords.length) return "*";
  const t = normalizeText(text);
  for (const k of keywords) if (keywordRe(k).test(t)) return k;
  return null;
}
