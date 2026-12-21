// Zod input shapes for the MCP tools. They mirror the Convex bounds to give
// agents early, readable errors; the Convex checks stay authoritative.
// Dates go in and out as ISO 8601 strings, never epoch milliseconds.
import { z } from "zod";
import { CONTEXT_OPTIONS, MAX_SPRAYS } from "@/lib/constants";

/** Parses an ISO 8601 date or date-time. Rejects anything Date.parse can't read. */
export const isoDate = z
  .string()
  .refine(
    (s) => !Number.isNaN(Date.parse(s)),
    "Must be an ISO 8601 date, e.g. 2026-12-21T19:30:00-08:00.",
  )
  .transform((s) => Date.parse(s));

const bottleId = z.string().describe("Fragrance ID from list_fragrances.");
const wearId = z.string().describe("Wear ID from list_fragrance_wears or get_fragrance.");

const name = z.string().trim().min(1).max(200);
const brand = z.string().max(200);
const sizeMl = z.number().positive().max(10_000).describe("Bottle size in mL.");
const tags = z
  .array(z.string().min(1).max(50))
  .max(20)
  .describe('Scent tags, e.g. ["woody", "citrus"].');
const notes = z.string().max(2000).describe("Free-form notes. Markdown is fine.");

const wornAt = isoDate.describe(
  "When it was worn, as ISO 8601 with a UTC offset, e.g. 2026-12-21T08:30:00-08:00. Must not be in the future.",
);
const sprays = z.number().int().min(1).max(MAX_SPRAYS);
const context = z.enum(CONTEXT_OPTIONS).describe("Occasion.");
const rating = z.number().min(1).max(10).describe("1 to 10.");
const comment = z.string().max(2000).describe("How it went. Markdown is fine.");

export const listFragrancesShape = {
  favoritesOnly: z.boolean().optional().describe("Only return favorites."),
  search: z.string().max(200).optional().describe("Words to match against name, brand, and tags."),
};

export const getFragranceShape = {
  bottleId,
  recentWears: z
    .number()
    .int()
    .min(0)
    .max(50)
    .optional()
    .describe("Recent wears to include (default 10)."),
};

export const addFragranceShape = {
  name,
  brand: brand.optional(),
  sizeMl: sizeMl.optional(),
  tags: tags.optional(),
  notes: notes.optional(),
};

// Omit a field to leave it alone; pass null to clear it. Name can't be cleared.
export const updateFragranceShape = {
  bottleId,
  name: name.optional(),
  brand: brand.nullable().optional(),
  sizeMl: sizeMl.nullable().optional(),
  tags: tags.nullable().optional(),
  notes: notes.nullable().optional(),
  isFavorite: z.boolean().optional(),
};

export const deleteFragranceShape = { bottleId };

export const logWearShape = {
  bottleId,
  wornAt: wornAt.optional().describe("When it was worn, ISO 8601 with offset. Defaults to now."),
  sprays,
  context: context.optional(),
  rating: rating.optional(),
  comment: comment.optional(),
};

export const updateWearShape = {
  wearId,
  wornAt: wornAt.optional(),
  sprays: sprays.optional(),
  context: context.nullable().optional(),
  rating: rating.nullable().optional(),
  comment: comment.nullable().optional(),
};

export const deleteWearShape = { wearId };

export const listWearsShape = {
  bottleId: bottleId.optional(),
  from: isoDate.optional().describe("Earliest wornAt to include, ISO 8601."),
  to: isoDate.optional().describe("Latest wornAt to include, ISO 8601."),
  limit: z.number().int().min(1).max(500).optional().describe("Max wears to return (default 50)."),
};
