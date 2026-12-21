import { describe, expect, test, vi } from "vitest";
import { createMcpTokenVerifier } from "./verify-token";
import { sha256Hex } from "./token-crypto";

const req = new Request("https://example.test/api/mcp");

describe("verifyMcpToken", () => {
  test("rejects missing and wrongly prefixed tokens without a lookup", async () => {
    const check = vi.fn();
    const verify = createMcpTokenVerifier(check);
    expect(await verify(req)).toBeUndefined();
    expect(await verify(req, "fgt_old_pat")).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });

  test("looks up the hash and returns auth info for a live token", async () => {
    const check = vi.fn().mockResolvedValue({ clientId: "client-1" });
    const verify = createMcpTokenVerifier(check);
    const info = await verify(req, "fta_abc");
    expect(check).toHaveBeenCalledWith(await sha256Hex("fta_abc"));
    expect(info).toMatchObject({
      clientId: "client-1",
      extra: { tokenHash: await sha256Hex("fta_abc") },
    });
  });

  test("returns undefined when the lookup fails or finds nothing", async () => {
    expect(
      await createMcpTokenVerifier(vi.fn().mockResolvedValue(null))(req, "fta_x"),
    ).toBeUndefined();
    expect(
      await createMcpTokenVerifier(vi.fn().mockRejectedValue(new Error("down")))(req, "fta_x"),
    ).toBeUndefined();
  });
});
