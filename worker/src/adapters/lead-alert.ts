import { createHash } from "node:crypto";
import { decimalUnits } from "@ojt-job-hunter/server/lead-input";
import { z } from "zod";

export const leadDigest = (input: string) => createHash("sha256").update(input).digest("hex");
const date = z.iso.datetime({ offset: true });
export const knownDate = (input: string) => date.safeParse(input.trim()).data ?? null;
const currencies = new Set(Intl.supportedValuesOf("currency"));
const bases = /\b(?:fixed(?:[- ]price)?|flat fee|project budget)\b/i;
const hourly = /(?:\bhourly\b|\bper hour\b|\/\s*(?:hr|hour)\b)/i;
const amounts = /(\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?|\d{1,12}(?:\.\d{1,4})?)(?:\s*([km])\b)?/gi;

function scaledAmount(value: string, suffix: string | undefined) {
  const multiplier = suffix?.toLowerCase() === "k" ? 1_000n : suffix?.toLowerCase() === "m" ? 1_000_000n : 1n;
  const scaled = decimalUnits(value.replaceAll(",", "")) * multiplier;
  const fraction = (scaled % 10_000n).toString().padStart(4, "0").replace(/0+$/, "");
  return fraction ? `${scaled / 10_000n}.${fraction}` : (scaled / 10_000n).toString();
}

export function advertisedBudget(raw: string) {
  const codes = Array.from(raw.matchAll(/\b[A-Z]{3}\b/g), match => match[0]).filter(code => currencies.has(code));
  if (raw.includes("₱")) codes.push("PHP");
  if (raw.includes("₹")) codes.push("INR");
  if (raw.includes("€")) codes.push("EUR");
  if (raw.includes("£")) codes.push("GBP");
  const [currency, ...conflicts] = new Set(codes);
  const basis = hourly.test(raw) ? "hourly" : bases.test(raw) ? "fixed" : null;
  const bounds = Array.from(raw.matchAll(amounts), match => scaledAmount(match[1], match[2]));
  if (!currency || conflicts.length || !bounds.length || bounds.length > 2
      || bounds.some(value => !/^\d{1,12}(?:\.\d{1,4})?$/.test(value))) return {};
  const [min, upper] = bounds;
  const max = upper ?? min;
  if (decimalUnits(max) < decimalUnits(min)) return {};
  return { budget_currency: currency, budget_basis: basis, budget_min: min, budget_max: max };
}

export function sealLeadItem<const T extends { identity_key: string; link: string }>(item: T) {
  return { ...item, link_digest: leadDigest(item.link), content_digest: leadDigest(JSON.stringify(item)) };
}
