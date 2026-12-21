// The OAuth token endpoints and the MCP route run in Next.js and call Convex
// without a user session. Those Convex functions are public (Convex has no
// server-to-server auth for the HTTP client), so each one requires this
// shared secret. Without it anyone could call them directly with a made-up
// IP and skip the rate limits.
import { ConvexError } from "convex/values";

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function assertServerSecret(secret: string): void {
  const expected = process.env.MCP_SERVER_SECRET;
  if (!expected || !timingSafeEqual(secret, expected)) {
    throw new ConvexError({ code: "forbidden", message: "Forbidden." });
  }
}
