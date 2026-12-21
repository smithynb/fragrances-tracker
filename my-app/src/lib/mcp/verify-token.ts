// Bearer verification for the MCP route. Tokens are opaque; Convex holds
// their hashes, so every request does one lookup. Any failure returns
// undefined, which withMcpAuth turns into a 401 that tells the client to
// refresh or reconnect.
import { ConvexHttpClient } from "convex/browser";
import { api } from "../../../convex/_generated/api";
import { ACCESS_TOKEN_PREFIX, sha256Hex } from "./token-crypto";
import { serverSecret } from "./server-env";

export type McpExtra = { tokenHash: string };

export type McpAuthInfo = {
  token: string;
  clientId: string;
  scopes: string[];
  extra: McpExtra;
};

type Check = (tokenHash: string) => Promise<{ clientId: string } | null>;

const defaultCheck: Check = (tokenHash) =>
  new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!).query(api.oauth.checkAccessToken, {
    secret: serverSecret(),
    tokenHash,
  });

export function createMcpTokenVerifier(check: Check = defaultCheck) {
  return async function verifyMcpToken(
    _req: Request,
    bearer?: string,
  ): Promise<McpAuthInfo | undefined> {
    if (!bearer?.startsWith(ACCESS_TOKEN_PREFIX)) return undefined;
    const tokenHash = await sha256Hex(bearer);
    try {
      const result = await check(tokenHash);
      if (!result) return undefined;
      return {
        token: bearer,
        clientId: result.clientId,
        scopes: ["read", "write"],
        extra: { tokenHash },
      };
    } catch {
      return undefined;
    }
  };
}

export const verifyMcpToken = createMcpTokenVerifier();
