import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { AddBottleDialog } from "./add-bottle-dialog";
const mutate = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("convex/react", () => ({ useMutation: () => mutate }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

test("deduplicates tags within a pasted batch and against existing tags", async () => {
  render(<AddBottleDialog open onOpenChange={vi.fn()} />);
  fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "Review bottle" } });
  const tagInput = screen.getByPlaceholderText("fresh, citrus, woody...");
  fireEvent.change(tagInput, { target: { value: "Fresh" } });
  fireEvent.keyDown(tagInput, { key: "Enter" });
  fireEvent.change(tagInput, { target: { value: "fresh, Woody, woody, WOODY" } });
  fireEvent.keyDown(tagInput, { key: "Enter" });
  fireEvent.submit(tagInput.closest("form")!);
  await waitFor(() =>
    expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ tags: ["Fresh", "Woody"] })),
  );
});
