// Server-side env for the OAuth and MCP routes. Never import from client code.
export function serverSecret(): string {
  const secret = process.env.MCP_SERVER_SECRET;
  if (!secret) throw new Error("Missing required env var MCP_SERVER_SECRET.");
  return secret;
}

export function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}
