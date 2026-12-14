import { createHash } from "node:crypto";
import { z } from "zod";

export const leadDigest = (input: string) => createHash("sha256").update(input).digest("hex");
const date = z.iso.datetime({ offset: true });
export const knownDate = (input: string) => date.safeParse(input.trim()).data ?? null;
const currencies = new Set(Intl.supportedValuesOf("currency"));
const bases = /\b(?:fixed(?:[- ]price)?|flat fee|project budget)\b/i;
const hourly = /(?:\bhourly\b|\bper hour\b|\/\s*(?:hr|hour)\b)/i;
const amounts = /\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?|\d{1,12}(?:\.\d{1,4})?/g;
const digits = (value: string) => value.replaceAll(",", "");

export function advertisedBudget(raw: string) {
  const codes = Array.from(raw.matchAll(/\b[A-Z]{3}\b/g), match => match[0]).filter(code => currencies.has(code));
  if (raw.includes("₱")) codes.push("PHP");
  if (raw.includes("₹")) codes.push("INR");
  if (raw.includes("€")) codes.push("EUR");
  if (raw.includes("£")) codes.push("GBP");
  const [currency, ...conflicts] = new Set(codes);
  const basis = hourly.test(raw) ? "hourly" : bases.test(raw) ? "fixed" : null;
  const source = raw.replace(/(?<=\d)\s*k\b/gi, "000");
  const bounds = Array.from(source.matchAll(amounts), match => digits(match[0]));
  if (!currency || conflicts.length || !basis || !bounds.length || bounds.length > 2
      || bounds.some(value => !/^\d{1,12}(?:\.\d{1,4})?$/.test(value))) return {};
  const [min, upper] = bounds;
  const max = upper ?? min;
  if (Number(max) < Number(min)) return {};
  return { budget_currency: currency, budget_basis: basis, budget_min: min, budget_max: max };
}

export function sealLeadItem<const T extends { identity_key: string; link: string }>(item: T) {
  return { ...item, link_digest: leadDigest(item.link), content_digest: leadDigest(JSON.stringify(item)) };
}
