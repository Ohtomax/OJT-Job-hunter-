import { caseFold } from "unicode-case-folding";

export function normalizePhrase(value: string): string {
  return caseFold(value.normalize("NFKC")).replace(/[\p{P}\s]+/gu, " ").trim();
}

export function containsPhrase(normalizedText: string, normalizedPhrase: string): boolean {
  return normalizedPhrase !== "" && ` ${normalizedText} `.includes(` ${normalizedPhrase} `);
}
