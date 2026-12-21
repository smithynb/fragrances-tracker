// OAuth 2.1 storage for the MCP connector. The Next.js routes generate every
// raw secret and hash it; these functions only store and compare SHA-256
// hashes. Functions called from the token endpoints and the MCP route take
// the server secret (see serverSecret.ts) and fail with `invalid_grant` so
// nothing is enumerable.
import { ConvexError, v } from "convex/values";
import { mutation, query, MutationCtx, QueryCtx } from "./_generated/server";
import { Doc, Id } from "./_generated/dataModel";
import { getUserId } from "./helpers";
import { rateLimiter } from "./rateLimits";
import { assertServerSecret } from "./serverSecret";
import { isValidRedirectUri, matchesRegisteredRedirect } from "../src/lib/mcp/oauth-validation";

export const AUTH_CODE_TTL_MS = 10 * 60 * 1000;
export const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
// Clients sometimes retry a refresh (network blip, two sessions refreshing at
// once). Inside this window an already-rotated refresh token still works
// instead of revoking the whole grant, which is what used to drop the tools.
export const REFRESH_REUSE_GRACE_MS = 2 * 60 * 1000;

function invalidGrant(message: string) {
  return new ConvexError({ code: "invalid_grant", message });
}

async function revokeGrantById(ctx: MutationCtx, grantId: Id<"oauthGrants">): Promise<void> {
  const now = Date.now();
  const grant = await ctx.db.get(grantId);
  if (grant && grant.revokedAt === undefined) await ctx.db.patch(grantId, { revokedAt: now });

  const refreshTokens = await ctx.db
    .query("oauthRefreshTokens")
    .withIndex("by_grant", (q) => q.eq("grantId", grantId))
    .collect();
  for (const t of refreshTokens) {
    if (t.revokedAt === undefined) await ctx.db.patch(t._id, { revokedAt: now });
  }
  const accessTokens = await ctx.db
    .query("oauthAccessTokens")
    .withIndex("by_grant", (q) => q.eq("grantId", grantId))
    .collect();
  for (const t of accessTokens) await ctx.db.delete(t._id);
}

async function findActiveGrant(
  ctx: MutationCtx,
  userId: Id<"users">,
  clientId: string,
): Promise<Doc<"oauthGrants"> | null> {
  const grants = await ctx.db
    .query("oauthGrants")
    .withIndex("by_user_client", (q) => q.eq("userId", userId).eq("clientId", clientId))
    .collect();
  return grants.find((g) => g.revokedAt === undefined) ?? null;
}

async function issueTokens(
  ctx: MutationCtx,
  grant: Doc<"oauthGrants">,
  hashes: { accessTokenHash: string; refreshTokenHash: string },
): Promise<Id<"oauthRefreshTokens">> {
  const now = Date.now();
  await ctx.db.insert("oauthAccessTokens", {
    tokenHash: hashes.accessTokenHash,
    grantId: grant._id,
    userId: grant.userId,
    clientId: grant.clientId,
    expiresAt: now + ACCESS_TOKEN_TTL_MS,
  });
  await ctx.db.patch(grant._id, { lastUsedAt: now });
  return await ctx.db.insert("oauthRefreshTokens", {
    tokenHash: hashes.refreshTokenHash,
    grantId: grant._id,
    userId: grant.userId,
    clientId: grant.clientId,
    expiresAt: now + REFRESH_TOKEN_TTL_MS,
  });
}

// ── Dynamic client registration (RFC 7591) ───────────────────────────────────

export const registerClient = mutation({
  args: {
    secret: v.string(),
    clientId: v.string(),
    clientName: v.string(),
    redirectUris: v.array(v.string()),
    ip: v.string(),
  },
  handler: async (ctx, { secret, ip, ...args }) => {
    assertServerSecret(secret);
    await rateLimiter.limit(ctx, "oauthRegister", { key: ip, throws: true });
    if (args.redirectUris.length === 0 || !args.redirectUris.every(isValidRedirectUri)) {
      throw new ConvexError({
        code: "invalid_redirect_uri",
        message: "redirect_uris must be https, or http on localhost only, without fragments.",
      });
    }
    await ctx.db.insert("oauthClients", {
      ...args,
      tokenEndpointAuthMethod: "none",
      createdAt: Date.now(),
    });
    return null;
  },
});

export const getClientPublic = query({
  args: { clientId: v.string() },
  handler: async (ctx, args) => {
    const client = await ctx.db
      .query("oauthClients")
      .withIndex("by_client_id", (q) => q.eq("clientId", args.clientId))
      .unique();
    if (!client) return null;
    return {
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUris: client.redirectUris,
    };
  },
});

// ── Authorization codes ───────────────────────────────────────────────────────

/** Called by the consent page's server action, as the signed-in user. */
export const createAuthCode = mutation({
  args: {
    clientId: v.string(),
    redirectUri: v.string(),
    codeHash: v.string(),
    codeChallenge: v.string(),
    scope: v.string(),
    resource: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getUserId(ctx);
    const client = await ctx.db
      .query("oauthClients")
      .withIndex("by_client_id", (q) => q.eq("clientId", args.clientId))
      .unique();
    if (!client || !matchesRegisteredRedirect(args.redirectUri, client.redirectUris)) {
      throw new ConvexError({
        code: "invalid_request",
        message: "Unknown client or redirect URI.",
      });
    }
    await ctx.db.insert("oauthAuthCodes", {
      ...args,
      userId,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });
    return null;
  },
});

/**
 * authorization_code grant: single use, expiry, client and redirect binding,
 * and PKCE, then issues the first token pair. Reusing a code revokes the grant.
 */
export const exchangeAuthCode = mutation({
  args: {
    secret: v.string(),
    codeHash: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    codeChallenge: v.string(),
    accessTokenHash: v.string(),
    refreshTokenHash: v.string(),
    ip: v.string(),
  },
  handler: async (ctx, args) => {
    assertServerSecret(args.secret);
    await rateLimiter.limit(ctx, "oauthTokenExchange", { key: args.ip, throws: true });
    const now = Date.now();
    const code = await ctx.db
      .query("oauthAuthCodes")
      .withIndex("by_code_hash", (q) => q.eq("codeHash", args.codeHash))
      .unique();
    if (!code) throw invalidGrant("Unknown authorization code.");
    if (code.usedAt !== undefined) {
      // Return rather than throw so the revocation commits.
      const grant = await findActiveGrant(ctx, code.userId, code.clientId);
      if (grant) await revokeGrantById(ctx, grant._id);
      return { revoked: true as const };
    }
    if (code.expiresAt < now) throw invalidGrant("Authorization code expired.");
    if (code.clientId !== args.clientId) throw invalidGrant("Client mismatch.");
    if (code.redirectUri !== args.redirectUri) throw invalidGrant("redirect_uri mismatch.");
    if (code.codeChallenge !== args.codeChallenge) throw invalidGrant("PKCE verification failed.");

    await ctx.db.patch(code._id, { usedAt: now });

    let grant = await findActiveGrant(ctx, code.userId, code.clientId);
    if (grant) {
      await ctx.db.patch(grant._id, { scope: code.scope });
    } else {
      const client = await ctx.db
        .query("oauthClients")
        .withIndex("by_client_id", (q) => q.eq("clientId", code.clientId))
        .unique();
      const grantId = await ctx.db.insert("oauthGrants", {
        userId: code.userId,
        clientId: code.clientId,
        clientName: client?.clientName ?? code.clientId,
        scope: code.scope,
        createdAt: now,
      });
      grant = (await ctx.db.get(grantId))!;
    }
    await issueTokens(ctx, grant, args);
    return { scope: code.scope };
  },
});

/**
 * refresh_token grant. Every use rotates the refresh token. A rotated token
 * presented again inside the grace window gets a fresh pair; after the window
 * it is treated as theft and the whole grant is revoked.
 */
export const rotateRefreshToken = mutation({
  args: {
    secret: v.string(),
    tokenHash: v.string(),
    clientId: v.string(),
    accessTokenHash: v.string(),
    refreshTokenHash: v.string(),
    ip: v.string(),
  },
  handler: async (ctx, args) => {
    assertServerSecret(args.secret);
    await rateLimiter.limit(ctx, "oauthTokenExchange", { key: args.ip, throws: true });
    const now = Date.now();
    const token = await ctx.db
      .query("oauthRefreshTokens")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (!token) throw invalidGrant("Unknown refresh token.");
    if (token.clientId !== args.clientId) throw invalidGrant("Client mismatch.");

    const replaced = token.replacedAt !== undefined || token.replacedBy !== undefined;
    const inGrace =
      token.replacedAt !== undefined && now - token.replacedAt < REFRESH_REUSE_GRACE_MS;
    if (token.revokedAt !== undefined || (replaced && !inGrace)) {
      await revokeGrantById(ctx, token.grantId);
      return { revoked: true as const };
    }
    if (token.expiresAt < now) throw invalidGrant("Refresh token expired.");
    const grant = await ctx.db.get(token.grantId);
    if (!grant || grant.revokedAt !== undefined) throw invalidGrant("Grant revoked.");

    const newId = await issueTokens(ctx, grant, args);
    if (!replaced) await ctx.db.patch(token._id, { replacedBy: newId, replacedAt: now });
    return { scope: grant.scope };
  },
});

// ── Access tokens ─────────────────────────────────────────────────────────────

export async function resolveAccessToken(
  ctx: QueryCtx,
  tokenHash: string,
): Promise<Doc<"oauthAccessTokens"> | null> {
  const token = await ctx.db
    .query("oauthAccessTokens")
    .withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash))
    .unique();
  if (!token || token.expiresAt < Date.now()) return null;
  return token;
}

/** Called by the MCP route on every request so a bad token gets a 401. */
export const checkAccessToken = query({
  args: { secret: v.string(), tokenHash: v.string() },
  handler: async (ctx, args) => {
    assertServerSecret(args.secret);
    const token = await resolveAccessToken(ctx, args.tokenHash);
    return token ? { userId: token.userId, clientId: token.clientId } : null;
  },
});

// ── Settings UI ───────────────────────────────────────────────────────────────

export const listGrants = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getUserId(ctx);
    const grants = await ctx.db
      .query("oauthGrants")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    return grants
      .filter((g) => g.revokedAt === undefined)
      .map((g) => ({
        _id: g._id,
        clientName: g.clientName,
        scope: g.scope,
        createdAt: g.createdAt,
        lastUsedAt: g.lastUsedAt,
      }));
  },
});

export const revokeGrant = mutation({
  args: { grantId: v.id("oauthGrants") },
  handler: async (ctx, args) => {
    const userId = await getUserId(ctx);
    const grant = await ctx.db.get(args.grantId);
    if (!grant || grant.userId !== userId) throw new Error("Grant not found or access denied.");
    await revokeGrantById(ctx, args.grantId);
    return null;
  },
});
