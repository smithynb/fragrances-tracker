import { mutation, query, MutationCtx } from "./_generated/server";
import { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { getOptionalUserId, getOwnedDoc, getUserId } from "./helpers";
import { rateLimiter } from "./rateLimits";
import { buildPatch } from "./patch";

// ── Validation helpers ────────────────────────────────────────────────────────
// HTML min/max attributes are client-side only and trivially bypassed, so we
// enforce semantic bounds on the server where they cannot be skipped.

const MAX_NAME_LENGTH = 200;
const MAX_BRAND_LENGTH = 200;
const MAX_COMMENTS_LENGTH = 2000;
const MAX_TAG_LENGTH = 50;
const MAX_TAGS_COUNT = 20;
const MAX_SIZE_ML = 10_000; // 10 litres ought to be enough for anybody

function assertValidBottleInput(args: {
  name?: string;
  brand?: string | null;
  comments?: string | null;
  tags?: string[] | null;
  sizeMl?: number | null;
}) {
  if (args.name !== undefined) {
    if (args.name.trim().length === 0) {
      throw new Error("Name is required.");
    }
    if (args.name.length > MAX_NAME_LENGTH) {
      throw new Error(`Name must be at most ${MAX_NAME_LENGTH} characters.`);
    }
  }
  if (args.brand && args.brand.length > MAX_BRAND_LENGTH) {
    throw new Error(`Brand must be at most ${MAX_BRAND_LENGTH} characters.`);
  }
  if (args.comments && args.comments.length > MAX_COMMENTS_LENGTH) {
    throw new Error(`Comments must be at most ${MAX_COMMENTS_LENGTH} characters.`);
  }
  if (args.tags) {
    if (args.tags.length > MAX_TAGS_COUNT) {
      throw new Error(`You can add at most ${MAX_TAGS_COUNT} tags.`);
    }
    if (args.tags.some((t) => t.length > MAX_TAG_LENGTH)) {
      throw new Error(`Each tag must be at most ${MAX_TAG_LENGTH} characters.`);
    }
  }
  if (args.sizeMl !== undefined && args.sizeMl !== null) {
    if (!Number.isFinite(args.sizeMl)) {
      throw new Error("sizeMl must be a finite number.");
    }
    if (args.sizeMl <= 0) {
      throw new Error("sizeMl must be greater than 0.");
    }
    if (args.sizeMl > MAX_SIZE_ML) {
      throw new Error(`Size must be at most ${MAX_SIZE_ML} mL.`);
    }
  }
}

// ── Queries ──────────────────────────────────────────────────────────────────

export const listBottles = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getOptionalUserId(ctx);
    if (userId === null) {
      return [];
    }

    return await ctx.db
      .query("bottles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .order("desc")
      .collect();
  },
});

export const getBottle = query({
  args: { bottleId: v.id("bottles") },
  handler: async (ctx, args) => {
    const userId = await getOptionalUserId(ctx);
    if (userId === null) {
      return null;
    }

    const bottle = await ctx.db.get(args.bottleId);
    if (!bottle || bottle.userId !== userId) return null;
    return bottle;
  },
});

// ── Core writes ──────────────────────────────────────────────────────────────
// Shared by the web mutations below and the MCP functions in convex/mcp.ts, so
// both surfaces get the same validation, ownership checks, and rate limits.

export type BottleFields = {
  name: string;
  brand?: string;
  sizeMl?: number;
  tags?: string[];
  comments?: string;
};

export type BottlePatch = {
  name?: string;
  brand?: string | null;
  sizeMl?: number | null;
  tags?: string[] | null;
  comments?: string | null;
  isFavorite?: boolean;
};

export async function addBottleFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  args: BottleFields,
): Promise<Id<"bottles">> {
  assertValidBottleInput(args);
  await rateLimiter.limit(ctx, "addBottle", { key: userId, throws: true });
  return await ctx.db.insert("bottles", {
    userId,
    name: args.name,
    brand: args.brand,
    sizeMl: args.sizeMl,
    tags: args.tags,
    comments: args.comments,
    createdAt: Date.now(),
  });
}

export async function updateBottleFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  bottleId: Id<"bottles">,
  args: BottlePatch,
): Promise<void> {
  await rateLimiter.limit(ctx, "updateBottle", { key: userId, throws: true });
  await getOwnedDoc(ctx, "bottles", bottleId, userId);
  assertValidBottleInput(args);

  const { isFavorite, ...content } = args;
  const contentPatch = buildPatch(content);
  await ctx.db.patch(bottleId, {
    ...contentPatch,
    ...(isFavorite !== undefined ? { isFavorite } : {}),
    // Favoriting is metadata, not a content edit, so it leaves updatedAt alone.
    ...(Object.keys(contentPatch).length > 0 ? { updatedAt: Date.now() } : {}),
  });
}

export async function deleteBottleFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  bottleId: Id<"bottles">,
): Promise<void> {
  await rateLimiter.limit(ctx, "deleteBottle", { key: userId, throws: true });
  await getOwnedDoc(ctx, "bottles", bottleId, userId);

  // Cascade-delete the bottle's wear logs so nothing is left orphaned.
  const logs = await ctx.db
    .query("wearLogs")
    .withIndex("by_bottle", (q) => q.eq("bottleId", bottleId))
    .collect();
  await Promise.all(logs.map((log) => ctx.db.delete(log._id)));
  await ctx.db.delete(bottleId);
}

// ── Mutations ─────────────────────────────────────────────────────────────────

export const addBottle = mutation({
  args: {
    name: v.string(),
    brand: v.optional(v.string()),
    sizeMl: v.optional(v.number()),
    tags: v.optional(v.array(v.string())),
    comments: v.optional(v.string()),
  },
  handler: async (ctx, args) => addBottleFor(ctx, await getUserId(ctx), args),
});

export const updateBottle = mutation({
  args: {
    bottleId: v.id("bottles"),
    // name is required in the schema, so it cannot be cleared — only overwritten.
    name: v.optional(v.string()),
    // Optional fields accept null to explicitly clear the value.
    brand: v.optional(v.union(v.string(), v.null())),
    sizeMl: v.optional(v.union(v.number(), v.null())),
    tags: v.optional(v.union(v.array(v.string()), v.null())),
    comments: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, { bottleId, ...args }) =>
    updateBottleFor(ctx, await getUserId(ctx), bottleId, args),
});

export const deleteBottle = mutation({
  args: { bottleId: v.id("bottles") },
  handler: async (ctx, args) => deleteBottleFor(ctx, await getUserId(ctx), args.bottleId),
});

export const toggleFavorite = mutation({
  args: { bottleId: v.id("bottles") },
  handler: async (ctx, args) => {
    const userId = await getUserId(ctx);
    await rateLimiter.limit(ctx, "toggleFavorite", { key: userId, throws: true });
    const bottle = await getOwnedDoc(ctx, "bottles", args.bottleId, userId);
    // Favoriting is metadata, so it leaves updatedAt alone.
    await ctx.db.patch(args.bottleId, { isFavorite: !(bottle.isFavorite ?? false) });
  },
});
