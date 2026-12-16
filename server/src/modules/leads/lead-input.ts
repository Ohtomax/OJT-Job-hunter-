import { normalizePhrase } from "@ojt-job-hunter/domain";
import { z } from "zod";

export const leadModules = z.enum(["freelancer", "facebook"]);
export type LeadModule = z.infer<typeof leadModules>;
export const leadStates = z.enum([
  "new", "saved", "dismissed", "do_not_contact", "bid_submitted", "contacted", "replied", "won", "lost",
]);
const phrases = z.array(z.string().trim().min(1).max(120)).max(50)
  .refine(values => values.every(value => normalizePhrase(value) && value.length <= 120)
    && new Set(values.map(normalizePhrase)).size === values.length);
const bound = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,12}(?:\.\d{1,4})?$/));
const currencies = new Set(Intl.supportedValuesOf("currency"));
const budget = z.strictObject({
  currency: z.string().refine(currency => currencies.has(currency)),
  basis: z.enum(["fixed", "hourly"]),
  min: bound.nullable().optional(), max: bound.nullable().optional(),
}).refine(value => (value.min != null || value.max != null)
  && (value.min == null || value.max == null || decimalUnits(value.min) <= decimalUnits(value.max)));

export function decimalUnits(input: string) {
  const [whole, fraction = ""] = input.split(".");
  return BigInt(whole) * 10_000n + BigInt(fraction.padEnd(4, "0"));
}

const budgetFilters = z.array(budget).max(20)
  .refine(values => new Set(values.map(value => `${value.currency}:${value.basis}`)).size === values.length);
const filterFields = { include: phrases, exclude: phrases, skills: phrases, budgets: budgetFilters,
  max_age_days: z.int().min(1).max(365).nullable() };

export const filtersSchema = z.strictObject(filterFields).refine(value => {
  const excluded = new Set(value.exclude.map(normalizePhrase));
  return ![...value.include, ...value.skills].some(term => excluded.has(normalizePhrase(term)));
});
export type LeadFilters = z.infer<typeof filtersSchema>;
export const defaultLeadFilters: LeadFilters = {
  include: ["website", "landing page", "redesign", "online store", "booking system", "web developer", "web development",
    "online shop", "web site", "wordpress site", "business site", "company site", "ecommerce site", "e-commerce site",
    "ecommerce store", "e-commerce store"],
  exclude: [], skills: [], budgets: [], max_age_days: null,
};

export const filtersPatch = z.strictObject({
  ...z.strictObject(filterFields).partial().shape, expected_version: z.int().min(1),
}).refine(body => Object.keys(body).length > 1);
export const leadPatch = z.strictObject({
  expected_version: z.int().min(1),
  state: leadStates.optional(),
  draft_text: z.string().trim().min(1).max(4000).nullable().optional(),
  follow_up_at: z.iso.datetime({ offset: true }).nullable().optional(),
}).refine(body => Object.keys(body).length > 1);
