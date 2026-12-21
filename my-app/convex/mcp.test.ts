import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import { setupTest } from "./test.setup";

const SECRET = "test-server-secret";
type T = ReturnType<typeof setupTest>;

async function connectedUser(t: T, tokenHash: string) {
  await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", { name: tokenHash });
    const grantId = await ctx.db.insert("oauthGrants", {
      userId,
      clientId: "c",
      clientName: "Claude",
      scope: "read write",
      createdAt: Date.now(),
    });
    await ctx.db.insert("oauthAccessTokens", {
      tokenHash,
      grantId,
      userId,
      clientId: "c",
      expiresAt: Date.now() + 60 * 60_000,
    });
  });
  return { secret: SECRET, tokenHash };
}

describe("mcp", () => {
  let t: T;
  let auth: { secret: string; tokenHash: string };
  beforeEach(async () => {
    vi.stubEnv("MCP_SERVER_SECRET", SECRET);
    t = setupTest();
    auth = await connectedUser(t, "me");
  });
  afterEach(() => vi.unstubAllEnvs());

  test("rejects a bad secret or an unknown token", async () => {
    await expect(t.query(api.mcp.listFragrances, { ...auth, secret: "nope" })).rejects.toThrow(
      ConvexError,
    );
    await expect(t.query(api.mcp.listFragrances, { ...auth, tokenHash: "nope" })).rejects.toThrow(
      ConvexError,
    );
  });

  test("results use ISO dates and leave out internal fields", async () => {
    const added = await t.mutation(api.mcp.addFragrance, {
      ...auth,
      name: "Imagination",
      brand: "Louis Vuitton",
      tags: ["citrus"],
      notes: "pretty cool",
    });
    expect(added).toMatchObject({
      name: "Imagination",
      notes: "pretty cool",
      wears: 0,
      lastWornAt: null,
    });
    expect(added.addedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(added).not.toHaveProperty("userId");
    expect(added).not.toHaveProperty("_creationTime");

    const wornAt = Date.UTC(2026, 11, 20, 16, 0);
    await t.mutation(api.mcp.logWear, {
      ...auth,
      bottleId: added.id,
      wornAt,
      sprays: 3,
      rating: 9,
    });
    const { fragrances, totals } = await t.query(api.mcp.listFragrances, auth);
    expect(totals).toEqual({ bottles: 1, wears: 1, favorites: 0, unworn: 0 });
    expect(fragrances[0]).toMatchObject({
      wears: 1,
      sprays: 3,
      avgRating: 9,
      lastWornAt: "2026-12-20T16:00:00.000Z",
    });
  });

  test("search and favoritesOnly filter the collection", async () => {
    const a = await t.mutation(api.mcp.addFragrance, {
      ...auth,
      name: "Imagination",
      brand: "Louis Vuitton",
    });
    await t.mutation(api.mcp.addFragrance, {
      ...auth,
      name: "Stronger With You",
      brand: "Armani",
      tags: ["vanilla"],
    });
    await t.mutation(api.mcp.updateFragrance, { ...auth, bottleId: a.id, isFavorite: true });

    const byTag = await t.query(api.mcp.listFragrances, { ...auth, search: "armani vanilla" });
    expect(byTag.fragrances.map((f) => f.name)).toEqual(["Stronger With You"]);
    const favs = await t.query(api.mcp.listFragrances, { ...auth, favoritesOnly: true });
    expect(favs.fragrances.map((f) => f.name)).toEqual(["Imagination"]);
  });

  test("setting isFavorite is idempotent", async () => {
    const a = await t.mutation(api.mcp.addFragrance, { ...auth, name: "Imagination" });
    await t.mutation(api.mcp.updateFragrance, { ...auth, bottleId: a.id, isFavorite: true });
    const again = await t.mutation(api.mcp.updateFragrance, {
      ...auth,
      bottleId: a.id,
      isFavorite: true,
    });
    expect(again.isFavorite).toBe(true);
  });

  test("a retried log_fragrance_wear returns the first log instead of a copy", async () => {
    const a = await t.mutation(api.mcp.addFragrance, { ...auth, name: "Imagination" });
    const wornAt = Date.UTC(2026, 11, 20, 16, 0);
    const first = await t.mutation(api.mcp.logWear, { ...auth, bottleId: a.id, wornAt, sprays: 3 });
    const retry = await t.mutation(api.mcp.logWear, { ...auth, bottleId: a.id, wornAt, sprays: 3 });
    expect(first.duplicate).toBe(false);
    expect(retry).toEqual({ wear: first.wear, duplicate: true });
    expect(await t.query(api.mcp.listWears, auth)).toHaveLength(1);
  });

  test("list_fragrance_wears filters by date range and names the bottle", async () => {
    const a = await t.mutation(api.mcp.addFragrance, { ...auth, name: "Imagination" });
    for (const day of [1, 10, 20]) {
      await t.mutation(api.mcp.logWear, {
        ...auth,
        bottleId: a.id,
        wornAt: Date.UTC(2026, 11, day),
        sprays: 2,
      });
    }
    const wears = await t.query(api.mcp.listWears, {
      ...auth,
      from: Date.UTC(2026, 11, 5),
      to: Date.UTC(2026, 11, 25),
    });
    expect(wears.map((w) => w.wornAt)).toEqual([
      "2026-12-20T00:00:00.000Z",
      "2026-12-10T00:00:00.000Z",
    ]);
    expect(wears[0].bottleName).toBe("Imagination");
  });

  test("another user's data and malformed IDs come back as not found", async () => {
    const mine = await t.mutation(api.mcp.addFragrance, { ...auth, name: "Imagination" });
    const other = await connectedUser(t, "other");
    expect(await t.query(api.mcp.getFragrance, { ...other, bottleId: mine.id })).toBeNull();
    expect(await t.query(api.mcp.getFragrance, { ...auth, bottleId: "not-an-id" })).toBeNull();
    await expect(
      t.mutation(api.mcp.updateFragrance, { ...other, bottleId: mine.id, name: "x" }),
    ).rejects.toThrow("Bottle not found or access denied.");
    expect(await t.query(api.mcp.listWears, { ...other, bottleId: mine.id })).toEqual([]);
  });

  test("get_fragrance includes recent wears, and delete cascades", async () => {
    const a = await t.mutation(api.mcp.addFragrance, { ...auth, name: "Imagination" });
    const { wear } = await t.mutation(api.mcp.logWear, {
      ...auth,
      bottleId: a.id,
      wornAt: Date.UTC(2026, 11, 20),
      sprays: 2,
      context: "Office",
    });
    const detail = await t.query(api.mcp.getFragrance, { ...auth, bottleId: a.id });
    expect(detail?.recentWears).toEqual([wear]);

    await t.mutation(api.mcp.updateWear, { ...auth, wearLogId: wear.id, context: null, rating: 8 });
    expect((await t.query(api.mcp.listWears, auth))[0]).toMatchObject({ context: null, rating: 8 });

    await t.mutation(api.mcp.deleteFragrance, { ...auth, bottleId: a.id });
    expect(await t.query(api.mcp.listWears, auth)).toEqual([]);
  });
});
