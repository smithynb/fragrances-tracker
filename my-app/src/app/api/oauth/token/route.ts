// OAuth token endpoint: authorization_code and refresh_token grants. Tokens
// are opaque random strings; Convex stores only their SHA-256 hashes.
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../../../../../convex/_generated/api";
import { corsJson, corsPreflight } from "@/lib/mcp/cors";
import { clientIp, serverSecret } from "@/lib/mcp/server-env";
import { computeS256Challenge } from "@/lib/mcp/oauth-validation";
import {
  ACCESS_TOKEN_PREFIX,
  REFRESH_TOKEN_PREFIX,
  randomToken,
  sha256Hex,
} from "@/lib/mcp/token-crypto";

const ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;
const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

function tokenError(error: string, description?: string, status = 400): Response {
  return corsJson(
    { error, ...(description ? { error_description: description } : {}) },
    { status, headers: NO_STORE },
  );
}

function mapConvexError(error: unknown): Response {
  if (error instanceof ConvexError) {
    const data = error.data as { code?: string; message?: string; retryAfter?: number };
    if (data.code === "invalid_grant") return tokenError("invalid_grant", data.message);
    if (typeof data.retryAfter === "number") return tokenError("rate_limited", undefined, 429);
  }
  throw error;
}

async function newTokenPair() {
  const accessToken = ACCESS_TOKEN_PREFIX + randomToken();
  const refreshToken = REFRESH_TOKEN_PREFIX + randomToken();
  return {
    accessToken,
    refreshToken,
    hashes: {
      accessTokenHash: await sha256Hex(accessToken),
      refreshTokenHash: await sha256Hex(refreshToken),
    },
  };
}

function success(pair: { accessToken: string; refreshToken: string }, scope: string): Response {
  return corsJson(
    {
      access_token: pair.accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: pair.refreshToken,
      scope,
    },
    { headers: NO_STORE },
  );
}

export async function POST(req: Request) {
  const form = new URLSearchParams(await req.text());
  const convex = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
  const common = { secret: serverSecret(), ip: clientIp(req) };
  const clientId = form.get("client_id");
  const pair = await newTokenPair();

  try {
    switch (form.get("grant_type")) {
      case "authorization_code": {
        const code = form.get("code");
        const codeVerifier = form.get("code_verifier");
        const redirectUri = form.get("redirect_uri");
        if (!code || !codeVerifier || !clientId || !redirectUri) {
          return tokenError(
            "invalid_request",
            "code, code_verifier, client_id and redirect_uri are required.",
          );
        }
        const result = await convex.mutation(api.oauth.exchangeAuthCode, {
          ...common,
          ...pair.hashes,
          codeHash: await sha256Hex(code),
          clientId,
          redirectUri,
          codeChallenge: await computeS256Challenge(codeVerifier),
        });
        if ("revoked" in result)
          return tokenError("invalid_grant", "Authorization code already used.");
        return success(pair, result.scope);
      }
      case "refresh_token": {
        const refreshToken = form.get("refresh_token");
        if (!refreshToken || !clientId) {
          return tokenError("invalid_request", "refresh_token and client_id are required.");
        }
        const result = await convex.mutation(api.oauth.rotateRefreshToken, {
          ...common,
          ...pair.hashes,
          tokenHash: await sha256Hex(refreshToken),
          clientId,
        });
        if ("revoked" in result)
          return tokenError("invalid_grant", "Refresh token reuse detected; grant revoked.");
        return success(pair, result.scope);
      }
      default:
        return tokenError("unsupported_grant_type");
    }
  } catch (error) {
    return mapConvexError(error);
  }
}

export function OPTIONS() {
  return corsPreflight();
}
