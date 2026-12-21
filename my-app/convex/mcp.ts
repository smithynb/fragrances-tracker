// Backend for the MCP tools in src/app/api/[transport]/route.ts. Each function
// takes the server secret plus the hash of the caller's OAuth access token,
// resolves the user, and reuses the same core writes as the web app.
// Results are shaped for agents: ISO dates, no internal fields.
import { ConvexError, v } from "convex/values";
import { mutation, query, MutationCtx, QueryCtx } from "./_generated/server";
import { Doc, Id } from "./_generated/dataModel";
import { assertServerSecret } from "./serverSecret";
import { resolveAccessToken } from "./oauth";
import { addBottleFor, deleteBottleFor, updateBottleFor } from "./bottles";
import { addWearLogFor, deleteWearLogFor, updateWearLogFor } from "./wearLogs";

const DEFAULT_RECENT_WEARS = 10;
const MAX_RECENT_WEARS = 50;
const DEFAULT_WEAR_LIMIT = 50;
const MAX_WEAR_LIMIT = 500;

const auth = { secret: v.string(), tokenHash: v.string() };

async function userFor(
  ctx: QueryCtx | MutationCtx,
  args: { secret: string; tokenHash: string },
): Promise<Id<"users">> {
  assertServerSecret(args.secret);
  const token = await resolveAccessToken(ctx, args.tokenHash);
  if (!token)
    throw new ConvexError({ code: "unauthorized", message: "Access token is invalid or expired." });
  return token.userId;
}

function bottleIdOf(ctx: QueryCtx | MutationCtx, id: string): Id<"bottles"> {
  const normalized = ctx.db.normalizeId("bottles", id);
  if (!normalized) throw new Error("Bottle not found or access denied.");
  return normalized;
}

function wearLogIdOf(ctx: QueryCtx | MutationCtx, id: string): Id<"wearLogs"> {
  const normalized = ctx.db.normalizeId("wearLogs", id);
  if (!normalized) throw new Error("Wear log not found or access denied.");
  return normalized;
}

const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString());

type Stats = { wears: number; sprays: number; avgRating: number | null; lastWornAt: string | null };

function statsByBottle(logs: Doc<"wearLogs">[]): Map<string, Stats> {
  const acc = new Map<
    string,
    { wears: number; sprays: number; ratingSum: number; ratingCount: number; last: number }
  >();
  for (const log of logs) {
    const a = acc.get(log.bottleId) ?? {
      wears: 0,
      sprays: 0,
      ratingSum: 0,
      ratingCount: 0,
      last: 0,
    };
    a.wears += 1;
    a.sprays += log.sprays;
    if (typeof log.rating === "number") {
      a.ratingSum += log.rating;
      a.ratingCount += 1;
    }
    a.last = Math.max(a.last, log.wornAt);
    acc.set(log.bottleId, a);
  }
  const out = new Map<string, Stats>();
  for (const [id, a] of acc) {
    out.set(id, {
      wears: a.wears,
      sprays: a.sprays,
      avgRating: a.ratingCount > 0 ? Math.round((a.ratingSum / a.ratingCount) * 10) / 10 : null,
      lastWornAt: iso(a.last),
    });
  }
  return out;
}

const NO_WEARS: Stats = { wears: 0, sprays: 0, avgRating: null, lastWornAt: null };

function bottleOut(bottle: Doc<"bottles">, stats: Stats = NO_WEARS) {
  return {
    id: bottle._id,
    name: bottle.name,
    brand: bottle.brand ?? null,
    sizeMl: bottle.sizeMl ?? null,
    tags: bottle.tags ?? [],
    notes: bottle.comments ?? null,
    isFavorite: bottle.isFavorite ?? false,
    addedAt: iso(bottle.createdAt),
    ...stats,
  };
}

function wearOut(log: Doc<"wearLogs">, bottleName?: string) {
  return {
    id: log._id,
    bottleId: log.bottleId,
    ...(bottleName !== undefined ? { bottleName } : {}),
    wornAt: iso(log.wornAt),
    sprays: log.sprays,
    context: log.context ?? null,
    rating: log.rating ?? null,
    comment: log.comment ?? null,
  };
}

async function ownedBottle(ctx: QueryCtx, userId: Id<"users">, id: string) {
  const normalized = ctx.db.normalizeId("bottles", id);
  const bottle = normalized ? await ctx.db.get(normalized) : null;
  return bottle && bottle.userId === userId ? bottle : null;
}

// ── Queries ──────────────────────────────────────────────────────────────────

export const listFragrances = query({
  args: { ...auth, favoritesOnly: v.optional(v.boolean()), search: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await userFor(ctx, args);
    const [bottles, logs] = await Promise.all([
      ctx.db
        .query("bottles")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .order("desc")
        .collect(),
      ctx.db
        .query("wearLogs")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .collect(),
    ]);
    const stats = statsByBottle(logs);
    const terms = (args.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const fragrances = bottles
      .filter((b) => !args.favoritesOnly || b.isFavorite === true)
      .filter((b) => {
        if (terms.length === 0) return true;
        const haystack = [b.name, b.brand ?? "", ...(b.tags ?? [])].join(" ").toLowerCase();
        return terms.every((t) => haystack.includes(t));
      })
      .map((b) => bottleOut(b, stats.get(b._id)));
    return {
      totals: {
        bottles: bottles.length,
        wears: logs.length,
        favorites: bottles.filter((b) => b.isFavorite === true).length,
        unworn: bottles.filter((b) => !stats.has(b._id)).length,
      },
      fragrances,
    };
  },
});

export const getFragrance = query({
  args: { ...auth, bottleId: v.string(), recentWears: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const userId = await userFor(ctx, args);
    const bottle = await ownedBottle(ctx, userId, args.bottleId);
    if (!bottle) return null;
    const logs = await ctx.db
      .query("wearLogs")
      .withIndex("by_user_bottle_time", (q) => q.eq("userId", userId).eq("bottleId", bottle._id))
      .order("desc")
      .collect();
    const count = Math.min(
      Math.max(Math.trunc(args.recentWears ?? DEFAULT_RECENT_WEARS), 0),
      MAX_RECENT_WEARS,
    );
    return {
      ...bottleOut(bottle, statsByBottle(logs).get(bottle._id)),
      recentWears: logs.slice(0, count).map((l) => wearOut(l)),
    };
  },
});

export const listWears = query({
  args: {
    ...auth,
    bottleId: v.optional(v.string()),
    from: v.optional(v.number()),
    to: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await userFor(ctx, args);
    const limit = Math.min(
      Math.max(Math.trunc(args.limit ?? DEFAULT_WEAR_LIMIT), 1),
      MAX_WEAR_LIMIT,
    );
    const from = args.from ?? 0;
    const to = args.to ?? Number.MAX_SAFE_INTEGER;

    let logs: Doc<"wearLogs">[];
    if (args.bottleId !== undefined) {
      const bottle = await ownedBottle(ctx, userId, args.bottleId);
      if (!bottle) return [];
      logs = await ctx.db
        .query("wearLogs")
        .withIndex("by_user_bottle_time", (q) =>
          q.eq("userId", userId).eq("bottleId", bottle._id).gte("wornAt", from).lte("wornAt", to),
        )
        .order("desc")
        .take(limit);
    } else {
      logs = await ctx.db
        .query("wearLogs")
        .withIndex("by_user_time", (q) =>
          q.eq("userId", userId).gte("wornAt", from).lte("wornAt", to),
        )
        .order("desc")
        .take(limit);
    }

    const names = new Map<string, string>();
    for (const id of new Set(logs.map((l) => l.bottleId))) {
      const bottle = await ctx.db.get(id);
      if (bottle) names.set(id, bottle.name);
    }
    return logs.map((l) => wearOut(l, names.get(l.bottleId) ?? "Unknown"));
  },
});

// ── Mutations ─────────────────────────────────────────────────────────────────

export const addFragrance = mutation({
  args: {
    ...auth,
    name: v.string(),
    brand: v.optional(v.string()),
    sizeMl: v.optional(v.number()),
    tags: v.optional(v.array(v.string())),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, { secret, tokenHash, notes, ...fields }) => {
    const userId = await userFor(ctx, { secret, tokenHash });
    const id = await addBottleFor(ctx, userId, { ...fields, comments: notes });
    return bottleOut((await ctx.db.get(id))!);
  },
});

export const updateFragrance = mutation({
  args: {
    ...auth,
    bottleId: v.string(),
    name: v.optional(v.string()),
    brand: v.optional(v.union(v.string(), v.null())),
    sizeMl: v.optional(v.union(v.number(), v.null())),
    tags: v.optional(v.union(v.array(v.string()), v.null())),
    notes: v.optional(v.union(v.string(), v.null())),
    isFavorite: v.optional(v.boolean()),
  },
  handler: async (ctx, { secret, tokenHash, bottleId, notes, ...fields }) => {
    const userId = await userFor(ctx, { secret, tokenHash });
    const id = bottleIdOf(ctx, bottleId);
    await updateBottleFor(ctx, userId, id, { ...fields, comments: notes });
    return bottleOut((await ctx.db.get(id))!);
  },
});

export const deleteFragrance = mutation({
  args: { ...auth, bottleId: v.string() },
  handler: async (ctx, args) => {
    const userId = await userFor(ctx, args);
    await deleteBottleFor(ctx, userId, bottleIdOf(ctx, args.bottleId));
    return { deleted: true };
  },
});

export const logWear = mutation({
  args: {
    ...auth,
    bottleId: v.string(),
    wornAt: v.number(),
    sprays: v.number(),
    context: v.optional(v.string()),
    rating: v.optional(v.number()),
    comment: v.optional(v.string()),
  },
  handler: async (ctx, { secret, tokenHash, bottleId, ...fields }) => {
    const userId = await userFor(ctx, { secret, tokenHash });
    const { wearLogId, duplicate } = await addWearLogFor(
      ctx,
      userId,
      bottleIdOf(ctx, bottleId),
      fields,
    );
    return { wear: wearOut((await ctx.db.get(wearLogId))!), duplicate };
  },
});

export const updateWear = mutation({
  args: {
    ...auth,
    wearLogId: v.string(),
    wornAt: v.optional(v.number()),
    sprays: v.optional(v.number()),
    context: v.optional(v.union(v.string(), v.null())),
    rating: v.optional(v.union(v.number(), v.null())),
    comment: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, { secret, tokenHash, wearLogId, ...fields }) => {
    const userId = await userFor(ctx, { secret, tokenHash });
    const id = wearLogIdOf(ctx, wearLogId);
    await updateWearLogFor(ctx, userId, id, fields);
    return wearOut((await ctx.db.get(id))!);
  },
});

export const deleteWear = mutation({
  args: { ...auth, wearLogId: v.string() },
  handler: async (ctx, args) => {
    const userId = await userFor(ctx, args);
    await deleteWearLogFor(ctx, userId, wearLogIdOf(ctx, args.wearLogId));
    return { deleted: true };
  },
});
