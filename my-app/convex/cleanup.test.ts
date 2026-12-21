import { describe, expect, test } from "vitest";
import { internal } from "./_generated/api";
import { setupTest } from "./test.setup";

describe("cleanup.purgeExpired", () => {
  test("deletes expired codes and tokens and keeps live ones", async () => {
    const t = setupTest();
    const now = Date.now();
    const past = now - 60_000;
    const future = now + 60 * 60_000;
    await t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", { name: "u" });
      const grantId = await ctx.db.insert("oauthGrants", {
        userId,
        clientId: "c",
        clientName: "C",
        scope: "read write",
        createdAt: now,
      });
      const base = { userId, clientId: "c" };
      for (const [hash, expiresAt] of [
        ["old", past],
        ["live", future],
      ] as const) {
        await ctx.db.insert("oauthAuthCodes", {
          ...base,
          codeHash: hash,
          redirectUri: "https://a.example/cb",
          codeChallenge: "x",
          scope: "read write",
          expiresAt,
        });
        await ctx.db.insert("oauthAccessTokens", { ...base, grantId, tokenHash: hash, expiresAt });
        await ctx.db.insert("oauthRefreshTokens", {
          ...base,
          grantId,
          tokenHash: hash,
          expiresAt,
          revokedAt: hash === "live" ? now : undefined,
        });
      }
    });

    expect(await t.mutation(internal.cleanup.purgeExpired, {})).toEqual({ deleted: 3 });
    await t.run(async (ctx) => {
      for (const table of ["oauthAuthCodes", "oauthAccessTokens", "oauthRefreshTokens"] as const) {
        const rows = await ctx.db.query(table).collect();
        expect(rows).toHaveLength(1);
      }
    });
  });
});
