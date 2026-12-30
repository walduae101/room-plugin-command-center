import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModalPortal } from "../src/app/ModalPortal";

afterEach(cleanup);

/** Like the real callers: the close handler is a new function on every render of the board. */
function Board({ updates, onClosed }: { updates: number; onClosed?: (atUpdate: number) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <ModalPortal
        open={open}
        onClose={() => {
          onClosed?.(updates);
          setOpen(false);
        }}
      >
        <div role="dialog" aria-label="Notes">
          <input aria-label="Note" />
          <span>{`update ${updates}`}</span>
        </div>
      </ModalPortal>
    </div>
  );
}

function openWith(updates: number, onClosed?: (atUpdate: number) => void) {
  const view = render(<Board updates={updates} onClosed={onClosed} />);
  const opener = screen.getByRole("button", { name: "Open" });
  opener.focus();
  fireEvent.click(opener);
  const field = screen.getByRole("textbox", { name: "Note" });
  field.focus();
  return { view, opener, field };
}

describe("an open window while the board updates itself", () => {
  it("keeps the focus in the field that the owner is typing in", () => {
    const { view, field } = openWith(1);
    const lost = vi.fn();
    field.addEventListener("blur", lost);

    for (let n = 2; n <= 6; n++) view.rerender(<Board updates={n} />);

    expect(screen.getByText("update 6")).toBeTruthy();
    expect(document.activeElement).toBe(field);
    expect(lost).not.toHaveBeenCalled();
  });

  it("closes with Escape through the newest handler and gives the focus back to the button", () => {
    const onClosed = vi.fn();
    const { view, opener, field } = openWith(1, onClosed);
    view.rerender(<Board updates={2} onClosed={onClosed} />);

    fireEvent.keyDown(field, { key: "Escape" });

    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledWith(2);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

describe("a window that he opened while the cursor stood in a field", () => {
  /** The chat beside the writing box: its button leaves the cursor in the box, so the box is where he comes back to. */
  function Page() {
    const [open, setOpen] = useState(false);
    return (
      <form>
        <textarea aria-label="Message" />
        <button type="button" onClick={() => setOpen(true)}>
          Chat
        </button>
        <ModalPortal open={open} onClose={() => setOpen(false)}>
          <div role="dialog" aria-label="The chat">
            <button type="button">Next</button>
          </div>
        </ModalPortal>
      </form>
    );
  }

  function comeBack(byFinger: boolean) {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: byFinger && query === "(pointer: coarse)" }));
    render(<Page />);
    const field = screen.getByRole("textbox", { name: "Message" });
    field.focus();
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    return field;
  }

  afterEach(() => vi.unstubAllGlobals());

  it("on a phone the focus comes back beside the field, because the field would open the keyboard", () => {
    const field = comeBack(true);
    expect(document.activeElement).toBe(field.closest("form"));
  });

  it("on a computer he goes on writing", () => {
    const field = comeBack(false);
    expect(document.activeElement).toBe(field);
  });
});
