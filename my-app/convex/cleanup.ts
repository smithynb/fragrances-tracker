// Daily purge of OAuth rows that can no longer be used (see crons.ts).
// Refresh tokens are kept until their own expiry, even after rotation or
// revocation, so reuse detection can still catch a stolen one.
import { internalMutation } from "./_generated/server";

export const purgeExpired = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    let deleted = 0;
    for (const table of ["oauthAuthCodes", "oauthAccessTokens", "oauthRefreshTokens"] as const) {
      for (const row of await ctx.db.query(table).collect()) {
        if (row.expiresAt < now) {
          await ctx.db.delete(row._id);
          deleted++;
        }
      }
    }
    return { deleted };
  },
});
