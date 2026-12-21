import { describe, expect, test } from "vitest";
import { z } from "zod";
import { isoDate, logWearShape, updateWearShape } from "./tool-schemas";

describe("isoDate", () => {
  test("parses ISO strings with an offset to epoch ms", () => {
    expect(isoDate.parse("2026-12-21T08:30:00-08:00")).toBe(Date.UTC(2026, 11, 21, 16, 30));
  });

  test("rejects garbage", () => {
    expect(isoDate.safeParse("next tuesday").success).toBe(false);
  });
});

describe("wear shapes", () => {
  const logWear = z.object(logWearShape);

  test("wornAt is optional on log_fragrance_wear", () => {
    expect(logWear.parse({ bottleId: "b", sprays: 2 }).wornAt).toBeUndefined();
  });

  test("context must be one of the preset occasions", () => {
    expect(logWear.safeParse({ bottleId: "b", sprays: 2, context: "Office" }).success).toBe(true);
    expect(logWear.safeParse({ bottleId: "b", sprays: 2, context: "Date Night" }).success).toBe(
      false,
    );
  });

  test("null clears optional fields on update", () => {
    const parsed = z.object(updateWearShape).parse({ wearId: "w", context: null, rating: null });
    expect(parsed).toMatchObject({ context: null, rating: null });
  });
});
