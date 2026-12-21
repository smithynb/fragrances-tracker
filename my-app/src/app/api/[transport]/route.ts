// MCP server for the fragrance tracker. Each tool forwards to a Convex
// function in convex/mcp.ts with the server secret and the caller's token
// hash; Convex resolves the user and does the work.
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "../../../../convex/_generated/api";
import { verifyMcpToken, type McpExtra } from "@/lib/mcp/verify-token";
import { serverSecret } from "@/lib/mcp/server-env";
import * as shapes from "@/lib/mcp/tool-schemas";

const convex = () => new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);

function errorMessage(error: unknown): string {
  if (error instanceof ConvexError) {
    const data = error.data as { message?: string; retryAfter?: number } | string;
    if (typeof data === "string") return data;
    if (typeof data?.retryAfter === "number") {
      return `Rate limited. Retry after ${Math.ceil(data.retryAfter / 1000)}s.`;
    }
    return data?.message ?? "Request rejected.";
  }
  if (error instanceof Error) {
    // Convex wraps thrown errors with call metadata; keep the useful line.
    return error.message.match(/Uncaught Error: (.*?)(\n|$)/)?.[1] ?? error.message;
  }
  return "Unknown error.";
}

async function run(fn: () => Promise<unknown>) {
  try {
    const data = await fn();
    return { content: [{ type: "text" as const, text: JSON.stringify(data ?? { ok: true }) }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text" as const, text: errorMessage(error) }] };
  }
}

function authOf(authInfo: unknown) {
  const { tokenHash } = (authInfo as { extra: McpExtra }).extra;
  return { secret: serverSecret(), tokenHash };
}

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "list_fragrances",
      {
        description:
          "List the user's fragrance (perfume/cologne) collection with wear stats per bottle: wears, sprays, avgRating, lastWornAt. Start here for IDs and for any question about the collection.",
        inputSchema: shapes.listFragrancesShape,
      },
      async (args, { authInfo }) =>
        run(() => convex().query(api.mcp.listFragrances, { ...authOf(authInfo), ...args })),
    );
    server.registerTool(
      "get_fragrance",
      {
        description:
          "Get one fragrance with its stats and recent wears. Returns null if it isn't the user's.",
        inputSchema: shapes.getFragranceShape,
      },
      async (args, { authInfo }) =>
        run(() => convex().query(api.mcp.getFragrance, { ...authOf(authInfo), ...args })),
    );
    server.registerTool(
      "add_fragrance",
      {
        description: "Add a fragrance bottle to the user's collection.",
        inputSchema: shapes.addFragranceShape,
      },
      async (args, { authInfo }) =>
        run(() => convex().mutation(api.mcp.addFragrance, { ...authOf(authInfo), ...args })),
    );
    server.registerTool(
      "update_fragrance",
      {
        description:
          "Update a fragrance, including favorite status. Omit a field to keep it; pass null to clear it.",
        inputSchema: shapes.updateFragranceShape,
      },
      async (args, { authInfo }) =>
        run(() => convex().mutation(api.mcp.updateFragrance, { ...authOf(authInfo), ...args })),
    );
    server.registerTool(
      "delete_fragrance",
      {
        description:
          "Delete a fragrance AND all of its wear history. Can't be undone. Confirm with the user first.",
        inputSchema: shapes.deleteFragranceShape,
      },
      async (args, { authInfo }) =>
        run(() => convex().mutation(api.mcp.deleteFragrance, { ...authOf(authInfo), ...args })),
    );
    server.registerTool(
      "log_fragrance_wear",
      {
        description:
          "Log that the user wore a fragrance (SOTD, scent of the day). Safe to retry: an identical log made moments earlier is returned with duplicate: true instead of a second copy.",
        inputSchema: shapes.logWearShape,
      },
      async ({ bottleId, wornAt, ...rest }, { authInfo }) =>
        run(() =>
          convex().mutation(api.mcp.logWear, {
            ...authOf(authInfo),
            bottleId,
            // Whole minutes, like the web form, so a retried "now" matches the first try.
            wornAt: Math.floor((wornAt ?? Date.now()) / 60_000) * 60_000,
            ...rest,
          }),
        ),
    );
    server.registerTool(
      "update_fragrance_wear",
      {
        description:
          "Update a wear log. Omit a field to keep it; pass null to clear context, rating, or comment.",
        inputSchema: shapes.updateWearShape,
      },
      async ({ wearId, ...rest }, { authInfo }) =>
        run(() =>
          convex().mutation(api.mcp.updateWear, {
            ...authOf(authInfo),
            wearLogId: wearId,
            ...rest,
          }),
        ),
    );
    server.registerTool(
      "delete_fragrance_wear",
      { description: "Delete one wear log.", inputSchema: shapes.deleteWearShape },
      async ({ wearId }, { authInfo }) =>
        run(() =>
          convex().mutation(api.mcp.deleteWear, { ...authOf(authInfo), wearLogId: wearId }),
        ),
    );
    server.registerTool(
      "list_fragrance_wears",
      {
        description:
          "List the user's wear history newest first, optionally for one fragrance and/or a date range. Each wear includes the fragrance name.",
        inputSchema: shapes.listWearsShape,
      },
      async (args, { authInfo }) =>
        run(() => convex().query(api.mcp.listWears, { ...authOf(authInfo), ...args })),
    );
  },
  {
    serverInfo: { name: "fragrance-tracker", version: "2.0.0" },
    instructions:
      "Fragrance Tracker holds the user's personal fragrance (perfume/cologne) collection and wear history. " +
      "Use it whenever the user mentions fragrances, perfumes, colognes, scents, their collection, " +
      "what they wore or should wear (SOTD), or wear stats. The data exists only here. " +
      "Start with list_fragrances. All dates are ISO 8601.",
  },
  { basePath: "/api", maxDuration: 60 },
);

const authed = withMcpAuth(handler, verifyMcpToken, {
  required: true,
  resourceMetadataPath: "/.well-known/oauth-protected-resource",
});

export { authed as GET, authed as POST };
