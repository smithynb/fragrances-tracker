import { mutation, query, MutationCtx } from "./_generated/server";
import { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { getOptionalUserId, getOwnedDoc, getUserId } from "./helpers";
import { rateLimiter } from "./rateLimits";
import { CONTEXT_OPTIONS, MAX_SPRAYS } from "../src/lib/constants";
import { buildPatch } from "./patch";

// ── Validation constants ──────────────────────────────────────────────────────

const MAX_COMMENT_LENGTH = 2000;
const FUTURE_WORN_AT_TOLERANCE_MS = 60_000;
// An identical log for the same bottle and wornAt, created moments after the
// first, is a double submit or an agent retry, not a second wear.
const DUPLICATE_CREATED_WINDOW_MS = 2 * 60_000;

// ── Queries ──────────────────────────────────────────────────────────────────

export const listBottleStats = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getOptionalUserId(ctx);
    if (userId === null) {
      return {};
    }

    const logs = await ctx.db
      .query("wearLogs")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    // Aggregate wear count, spray totals, and average rating per bottle
    // server-side so the collection view never needs to download the full
    // wear-log history.
    const stats = new Map<
      string,
      { wears: number; sprays: number; ratingSum: number; ratingCount: number }
    >();
    for (const log of logs) {
      const existing = stats.get(log.bottleId) ?? {
        wears: 0,
        sprays: 0,
        ratingSum: 0,
        ratingCount: 0,
      };
      existing.wears += 1;
      existing.sprays += log.sprays;
      if (typeof log.rating === "number") {
        existing.ratingSum += log.rating;
        existing.ratingCount += 1;
      }
      stats.set(log.bottleId, existing);
    }
    return Object.fromEntries(
      Array.from(stats.entries()).map(([bottleId, s]) => [
        bottleId,
        {
          wears: s.wears,
          sprays: s.sprays,
          avgRating: s.ratingCount > 0 ? s.ratingSum / s.ratingCount : null,
        },
      ]),
    );
  },
});

export const listWearLogs = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getOptionalUserId(ctx);
    if (userId === null) {
      return [];
    }

    // Uses the by_user_time index so results arrive sorted by wornAt.
    return await ctx.db
      .query("wearLogs")
      .withIndex("by_user_time", (q) => q.eq("userId", userId))
      .order("desc")
      .collect();
  },
});

export const listWearLogsByBottle = query({
  args: { bottleId: v.id("bottles") },
  handler: async (ctx, args) => {
    const userId = await getOptionalUserId(ctx);
    if (userId === null) {
      return [];
    }

    // Uses the compound by_user_bottle_time index so both the userId and
    // bottleId filters are satisfied in the index (no JS-side filtering),
    // and results arrive ordered by wornAt descending via .order("desc").
    return await ctx.db
      .query("wearLogs")
      .withIndex("by_user_bottle_time", (q) => q.eq("userId", userId).eq("bottleId", args.bottleId))
      .order("desc")
      .collect();
  },
});

export const getWearLog = query({
  args: { wearLogId: v.id("wearLogs") },
  handler: async (ctx, args) => {
    const userId = await getOptionalUserId(ctx);
    if (userId === null) {
      return null;
    }

    const log = await ctx.db.get(args.wearLogId);
    if (!log || log.userId !== userId) return null;
    return log;
  },
});

// ── Validation helpers ────────────────────────────────────────────────────────

function assertValidWornAt(wornAt: number): void {
  if (!Number.isFinite(wornAt)) {
    throw new Error("wornAt must be a finite number.");
  }
  if (wornAt <= 0) {
    throw new Error("wornAt must be a positive Unix timestamp (ms).");
  }
  if (wornAt > Date.now() + FUTURE_WORN_AT_TOLERANCE_MS) {
    throw new Error("wornAt cannot be in the future.");
  }
}

function assertValidSprays(sprays: number): void {
  if (!Number.isInteger(sprays) || sprays < 1) {
    throw new Error("sprays must be a whole number of at least 1.");
  }
  if (sprays > MAX_SPRAYS) {
    throw new Error(`sprays must be at most ${MAX_SPRAYS}.`);
  }
}

function assertValidRating(rating: number): void {
  if (!Number.isFinite(rating)) {
    throw new Error("rating must be a finite number.");
  }
  if (rating < 1 || rating > 10) {
    throw new Error("rating must be between 1 and 10 inclusive.");
  }
}

function assertValidContext(context: string): void {
  if (!(CONTEXT_OPTIONS as readonly string[]).includes(context)) {
    throw new Error(`context must be one of: ${CONTEXT_OPTIONS.join(", ")}.`);
  }
}

function assertValidComment(comment: string | null | undefined): void {
  if (comment != null && comment.length > MAX_COMMENT_LENGTH) {
    throw new Error(`Comment must be at most ${MAX_COMMENT_LENGTH} characters.`);
  }
}

// ── Core writes ──────────────────────────────────────────────────────────────
// Shared by the web mutations below and the MCP functions in convex/mcp.ts.

export type WearLogFields = {
  wornAt: number;
  sprays: number;
  context?: string;
  rating?: number;
  comment?: string;
};

export type WearLogPatch = {
  wornAt?: number;
  sprays?: number;
  context?: string | null;
  rating?: number | null;
  comment?: string | null;
};

export async function addWearLogFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  bottleId: Id<"bottles">,
  args: WearLogFields,
): Promise<{ wearLogId: Id<"wearLogs">; duplicate: boolean }> {
  assertValidWornAt(args.wornAt);
  assertValidSprays(args.sprays);
  if (args.rating !== undefined) assertValidRating(args.rating);
  if (args.context !== undefined) assertValidContext(args.context);
  assertValidComment(args.comment);

  await rateLimiter.limit(ctx, "addWearLog", { key: userId, throws: true });
  await getOwnedDoc(ctx, "bottles", bottleId, userId);

  const now = Date.now();
  const recent = await ctx.db
    .query("wearLogs")
    .withIndex("by_user_bottle_time", (q) =>
      q.eq("userId", userId).eq("bottleId", bottleId).eq("wornAt", args.wornAt),
    )
    .collect();
  const duplicate = recent.find(
    (log) =>
      now - log._creationTime < DUPLICATE_CREATED_WINDOW_MS &&
      log.sprays === args.sprays &&
      log.context === args.context &&
      log.rating === args.rating &&
      log.comment === args.comment,
  );
  if (duplicate) return { wearLogId: duplicate._id, duplicate: true };

  const wearLogId = await ctx.db.insert("wearLogs", {
    userId,
    bottleId,
    wornAt: args.wornAt,
    sprays: args.sprays,
    context: args.context,
    rating: args.rating,
    comment: args.comment,
  });
  return { wearLogId, duplicate: false };
}

export async function updateWearLogFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  wearLogId: Id<"wearLogs">,
  args: WearLogPatch,
): Promise<void> {
  if (args.wornAt !== undefined) assertValidWornAt(args.wornAt);
  if (args.sprays !== undefined) assertValidSprays(args.sprays);
  if (args.rating !== undefined && args.rating !== null) assertValidRating(args.rating);
  assertValidComment(args.comment);

  await rateLimiter.limit(ctx, "updateWearLog", { key: userId, throws: true });
  const log = await getOwnedDoc(ctx, "wearLogs", wearLogId, userId);
  // Older logs may hold a context from before the list was trimmed; keeping
  // that value is fine, setting a new one must use the current list.
  if (args.context != null && args.context !== log.context) assertValidContext(args.context);

  await ctx.db.patch(wearLogId, buildPatch(args));
}

export async function deleteWearLogFor(
  ctx: MutationCtx,
  userId: Id<"users">,
  wearLogId: Id<"wearLogs">,
): Promise<void> {
  await rateLimiter.limit(ctx, "deleteWearLog", { key: userId, throws: true });
  await getOwnedDoc(ctx, "wearLogs", wearLogId, userId);
  await ctx.db.delete(wearLogId);
}

// ── Mutations ─────────────────────────────────────────────────────────────────

export const addWearLog = mutation({
  args: {
    bottleId: v.id("bottles"),
    wornAt: v.number(),
    sprays: v.number(),
    context: v.optional(v.string()),
    rating: v.optional(v.number()),
    comment: v.optional(v.string()),
  },
  handler: async (ctx, { bottleId, ...args }) => {
    const { wearLogId } = await addWearLogFor(ctx, await getUserId(ctx), bottleId, args);
    return wearLogId;
  },
});

export const updateWearLog = mutation({
  args: {
    wearLogId: v.id("wearLogs"),
    // Required fields can be overwritten but not cleared.
    wornAt: v.optional(v.number()),
    sprays: v.optional(v.number()),
    // Optional fields accept null to explicitly clear the stored value.
    context: v.optional(v.union(v.string(), v.null())),
    rating: v.optional(v.union(v.number(), v.null())),
    comment: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, { wearLogId, ...args }) =>
    updateWearLogFor(ctx, await getUserId(ctx), wearLogId, args),
});

export const deleteWearLog = mutation({
  args: { wearLogId: v.id("wearLogs") },
  handler: async (ctx, args) => deleteWearLogFor(ctx, await getUserId(ctx), args.wearLogId),
});
