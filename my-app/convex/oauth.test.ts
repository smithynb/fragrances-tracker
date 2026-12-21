import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import { REFRESH_REUSE_GRACE_MS } from "./oauth";
import { createTestUser, setupTest } from "./test.setup";

const SECRET = "test-server-secret";
const IP = "203.0.113.7";
const CLIENT = {
  clientId: "abc123abc123abc123abc123abc123ab",
  clientName: "Claude",
  redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
};
const REDIRECT = CLIENT.redirectUris[0];
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

type T = ReturnType<typeof setupTest>;
type As = Awaited<ReturnType<typeof createTestUser>>["as"];

async function mintCode(as: As, codeHash: string) {
  await as.mutation(api.oauth.createAuthCode, {
    clientId: CLIENT.clientId,
    redirectUri: REDIRECT,
    codeHash,
    codeChallenge: CHALLENGE,
    scope: "read write",
  });
}

function exchangeArgs(codeHash: string, n = 1) {
  return {
    secret: SECRET,
    ip: IP,
    codeHash,
    clientId: CLIENT.clientId,
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    accessTokenHash: `at-${n}`,
    refreshTokenHash: `rt-${n}`,
  };
}

function refreshArgs(tokenHash: string, n: number) {
  return {
    secret: SECRET,
    ip: IP,
    tokenHash,
    clientId: CLIENT.clientId,
    accessTokenHash: `at-${n}`,
    refreshTokenHash: `rt-${n}`,
  };
}

const check = (t: T, tokenHash: string) =>
  t.query(api.oauth.checkAccessToken, { secret: SECRET, tokenHash });

describe("oauth", () => {
  let t: T;
  beforeEach(async () => {
    vi.stubEnv("MCP_SERVER_SECRET", SECRET);
    t = setupTest();
    await t.mutation(api.oauth.registerClient, { ...CLIENT, secret: SECRET, ip: IP });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test("server-only functions reject a missing or wrong secret", async () => {
    await expect(
      t.mutation(api.oauth.registerClient, { ...CLIENT, clientId: "x", secret: "nope", ip: IP }),
    ).rejects.toThrow(ConvexError);
    await expect(
      t.query(api.oauth.checkAccessToken, { secret: "nope", tokenHash: "x" }),
    ).rejects.toThrow(ConvexError);
    vi.stubEnv("MCP_SERVER_SECRET", "");
    await expect(check(t, "x")).rejects.toThrow(ConvexError);
  });

  test("registerClient rejects invalid redirect URIs", async () => {
    await expect(
      t.mutation(api.oauth.registerClient, {
        ...CLIENT,
        clientId: "other",
        redirectUris: ["http://evil.com/cb"],
        secret: SECRET,
        ip: IP,
      }),
    ).rejects.toThrow(ConvexError);
  });

  test("createAuthCode requires a signed-in user", async () => {
    await expect(
      t.mutation(api.oauth.createAuthCode, {
        clientId: CLIENT.clientId,
        redirectUri: REDIRECT,
        codeHash: "c",
        codeChallenge: CHALLENGE,
        scope: "read write",
      }),
    ).rejects.toThrow();
  });

  test("exchangeAuthCode issues a working access token", async () => {
    const { userId, as } = await createTestUser(t);
    await mintCode(as, "code-1");
    expect(await t.mutation(api.oauth.exchangeAuthCode, exchangeArgs("code-1"))).toEqual({
      scope: "read write",
    });
    expect(await check(t, "at-1")).toEqual({ userId, clientId: CLIENT.clientId });
    expect(await check(t, "unknown")).toBeNull();
  });

  test("exchangeAuthCode enforces PKCE, redirect, and client binding", async () => {
    const { as } = await createTestUser(t);
    await mintCode(as, "code-1");
    for (const bad of [
      { codeChallenge: "wrong" },
      { redirectUri: "https://claude.ai/other" },
      { clientId: "someone-else" },
    ]) {
      await expect(
        t.mutation(api.oauth.exchangeAuthCode, { ...exchangeArgs("code-1"), ...bad }),
      ).rejects.toThrow(ConvexError);
    }
  });

  test("reusing a code revokes the grant and its tokens", async () => {
    const { as } = await createTestUser(t);
    await mintCode(as, "code-1");
    await t.mutation(api.oauth.exchangeAuthCode, exchangeArgs("code-1"));
    expect(await t.mutation(api.oauth.exchangeAuthCode, exchangeArgs("code-1", 2))).toEqual({
      revoked: true,
    });
    expect(await check(t, "at-1")).toBeNull();
  });

  test("access tokens expire", async () => {
    vi.useFakeTimers();
    const { as } = await createTestUser(t);
    await mintCode(as, "code-1");
    await t.mutation(api.oauth.exchangeAuthCode, exchangeArgs("code-1"));
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    expect(await check(t, "at-1")).toBeNull();
  });

  test("refresh rotates, and a retried refresh inside the grace window still works", async () => {
    vi.useFakeTimers();
    const { as } = await createTestUser(t);
    await mintCode(as, "code-1");
    await t.mutation(api.oauth.exchangeAuthCode, exchangeArgs("code-1"));

    await t.mutation(api.oauth.rotateRefreshToken, refreshArgs("rt-1", 2));
    // Same old token again, like a client retry after a dropped response.
    expect(await t.mutation(api.oauth.rotateRefreshToken, refreshArgs("rt-1", 3))).toEqual({
      scope: "read write",
    });
    expect(await check(t, "at-3")).not.toBeNull();
  });

  test("reusing a rotated refresh token after the grace window revokes the grant", async () => {
    vi.useFakeTimers();
    const { as } = await createTestUser(t);
    await mintCode(as, "code-1");
    await t.mutation(api.oauth.exchangeAuthCode, exchangeArgs("code-1"));
    await t.mutation(api.oauth.rotateRefreshToken, refreshArgs("rt-1", 2));

    vi.advanceTimersByTime(REFRESH_REUSE_GRACE_MS + 1);
    expect(await t.mutation(api.oauth.rotateRefreshToken, refreshArgs("rt-1", 3))).toEqual({
      revoked: true,
    });
    expect(await check(t, "at-2")).toBeNull();
    await expect(t.mutation(api.oauth.rotateRefreshToken, refreshArgs("rt-2", 4))).resolves.toEqual(
      {
        revoked: true,
      },
    );
  });

  test("revokeGrant cuts off access right away", async () => {
    const { as } = await createTestUser(t);
    await mintCode(as, "code-1");
    await t.mutation(api.oauth.exchangeAuthCode, exchangeArgs("code-1"));
    const [grant] = await as.query(api.oauth.listGrants);
    await as.mutation(api.oauth.revokeGrant, { grantId: grant._id });
    expect(await as.query(api.oauth.listGrants)).toEqual([]);
    expect(await check(t, "at-1")).toBeNull();
  });

  test("revokeGrant rejects another user's grant", async () => {
    const { as } = await createTestUser(t);
    const other = await createTestUser(t, "other");
    await mintCode(as, "code-1");
    await t.mutation(api.oauth.exchangeAuthCode, exchangeArgs("code-1"));
    const [grant] = await as.query(api.oauth.listGrants);
    await expect(
      other.as.mutation(api.oauth.revokeGrant, { grantId: grant._id }),
    ).rejects.toThrow();
  });
});
