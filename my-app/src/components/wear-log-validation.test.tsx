import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { AddWearLogDialog } from "./add-wear-log-dialog";
import { EditWearLogDialog } from "./edit-wear-log-dialog";
import type { Doc, Id } from "../../convex/_generated/dataModel";

const mutate = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("convex/react", () => ({ useMutation: () => mutate }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const log = {
  _id: "wear_1",
  _creationTime: 0,
  userId: "user_1",
  bottleId: "bottle_1",
  wornAt: Date.now() - 60_000,
  sprays: 3,
} as Doc<"wearLogs">;

describe.each(["add", "edit"] as const)("%s wear validation", (mode) => {
  test("rejects fractional sprays before sending a mutation", () => {
    if (mode === "add")
      render(
        <AddWearLogDialog open onOpenChange={vi.fn()} bottleId={"bottle_1" as Id<"bottles">} />,
      );
    else render(<EditWearLogDialog open onOpenChange={vi.fn()} log={log} />);
    const sprays = screen.getByRole("spinbutton", { name: /sprays/i });
    fireEvent.change(sprays, { target: { value: "1.5" } });
    fireEvent.submit(sprays.closest("form")!);
    expect(mutate).not.toHaveBeenCalled();
    expect(sprays).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/whole number/i)).toBeInTheDocument();
  });
});
