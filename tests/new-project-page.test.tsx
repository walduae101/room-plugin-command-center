// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import type { HeldAction } from "../src/shared/held-action";
import { readProjectIdea } from "../src/shared/new-project";
import { emptyBoardSnapshot, type ProjectProfile } from "../src/shared/ui-model";
import { makeProject } from "./shell-fixture";

installTestPluginRuntime();
const { bringBackNewProject, NewProject } = await import("../src/app/NewProject");
const { HeldStrip } = await import("../src/app/HeldStrip");
const { applySnapshot, resetUiStateForTest } = await import("../src/app/store");
const { keptState } = await import("../src/app/ui");

/** What the browser keeps. Node has a `localStorage` of its own that keeps nothing and hides the one of the test browser. */
const storage = new Map<string, string>();
beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetUiStateForTest();
  keptState.clear();
  storage.clear();
});

const mine = [makeProject("a", "A", { sourcePath: "C:\\projects\\a" }), makeProject("b", "B", { sourcePath: "C:\\projects\\b" })];

type Pressed = { text: string; name?: string; parentFolder?: string };
/** As on the server: the same words have the same key, the name of the line is his own or his first words, and it carries what he wrote. */
const keyOf = ({ text, name, parentFolder }: Pressed) => `project_${[text, name, parentFolder].join("|")}`;
let clock = 1_000;
const lineFor = (wish: Pressed, patch: Partial<HeldAction> = {}): HeldAction => ({
  key: keyOf(wish), kind: "new_project", state: "held", projectId: null, label: wish.name || readProjectIdea(wish.text).name, error: null, createdAt: ++clock,
  text: wish.text, ...(wish.name ? { name: wish.name } : {}), ...(wish.parentFolder ? { parentFolder: wish.parentFolder } : {}), ...patch,
});

/** The window on a stand-in of the server: what he sends becomes a line of the strip. */
function sheet({ Window = NewProject, projects = mine as ProjectProfile[], acts = [] as HeldAction[], locale = "en" as "ar" | "en", rpc = {} } = {}) {
  let lines = acts;
  const sent: Pressed[] = [];
  const presses: unknown[] = [];
  const undone: string[] = [];
  const onClose = vi.fn();
  const onFromAccount = vi.fn();
  const onOpenProject = vi.fn();
  const onWhenAsked = vi.fn();
  const answer = (more: object) => ({ ...more, snapshot: { ...emptyBoardSnapshot(), locale, heldActions: lines } });
  const props = (open: boolean) => ({ open, onClose, onFromAccount, onWhenAsked, onOpenProject, projects, acts: lines, locale });
  const view = renderSlot({ component: Window } as never, props(true) as never, {
    pluginId: "executive-center",
    rpc: {
      holdOwnerAction: async ({ press, ...input }: Pressed & { press?: string }) => {
        presses.push(press);
        sent.push(input);
        const taken = lines.some((l) => l.key === keyOf(input) && l.state !== "failed");
        if (!taken) lines = [...lines.filter((l) => l.key !== keyOf(input)), lineFor(input)];
        return answer({ outcome: taken ? "taken" : "held" });
      },
      undoOwnerAction: async ({ key }: { key: string }) => {
        undone.push(key);
        lines = lines.filter((l) => l.key !== key);
        return answer({ undone: true });
      },
      ...rpc,
    } as never,
  });
  const ar = locale === "ar";
  const field = () => view.getByRole("textbox", { name: ar ? "ماذا تريد أن يبني فريقك؟" : "What should your team build?" }) as HTMLTextAreaElement;
  const write = (text: string) => fireEvent.change(field(), { target: { value: text } });
  const button = (name: string | RegExp) => view.getByRole("button", { name }) as HTMLButtonElement;
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));
  const start = async () => {
    fireEvent.click(button(ar ? "ابدأ" : "Start"));
    await settle();
  };
  const line = () => view.baseElement.querySelector(".cc-new-project-line")!.textContent;
  /** The same window, closed or open, on the board as it is by now. */
  const draw = (open: boolean, next = lines) => {
    lines = next;
    view.rerender(<Window {...props(open)} />);
  };
  return { view, field, write, button, start, settle, line, draw, sent, presses, undone, onClose, onFromAccount, onWhenAsked, onOpenProject, lines: () => lines };
}

describe("a new project out of one line", () => {
  it("one field and one press are enough", async () => {
    const s = sheet();
    expect(s.view.getAllByRole("textbox")).toHaveLength(1);
    expect(s.button("Start").disabled).toBe(true);
    s.write("  An online shop for perfume  ");
    expect(s.line()).toBe("The team chooses the nameMore options");
    await s.start();
    expect(s.sent).toEqual([{ kind: "new_project", text: "An online shop for perfume" }]);
    expect(s.onClose).toHaveBeenCalledTimes(1);
  });

  it("says before the first press what it sets off, and leads to the setting for it", () => {
    const words = {
      full_autonomous: "It runs commands and changes files on your computer without asking, and it uses your AI plans.",
      autopilot_gated: "It asks before it uses a tool and before riskier work counts.",
      supervised: "Nothing starts without your yes.",
    };
    const s = sheet({ projects: [] });
    const text = () => s.view.baseElement.textContent;
    expect(text()).not.toContain(words.full_autonomous);
    s.write("A perfume shop");
    expect(text()).toContain(words.full_autonomous);
    fireEvent.click(s.button("Change: When your team asks you"));
    expect(s.onWhenAsked).toHaveBeenCalledTimes(1);
    for (const autonomyMode of ["autopilot_gated", "supervised"] as const) {
      act(() => applySnapshot({ ...emptyBoardSnapshot(), chosenForAll: { autonomyMode } }));
      expect(text()).toContain(words[autonomyMode]);
    }
  });

  it("does not say it again once one of his projects works that way", () => {
    const s = sheet({ projects: [makeProject("a", "A", { ultimateGoal: "Sell honey", autonomyMode: "full_autonomous" })] });
    s.write("A perfume shop");
    expect(s.view.queryByRole("button", { name: /^Change/ })).toBeNull();
  });

  it("says what a folder or a link to GitHub will become", () => {
    const s = sheet();
    s.write("D:\\work\\garden\nMake it faster");
    expect(s.line()).toContain("Folder: D:\\work\\garden, Name: garden");
    s.write("https://github.com/octo/cat-shop");
    expect(s.line()).toBe("A copy of octo/cat-shopMore options");
  });

  it("a folder that he chooses on his computer is the project, and his words stay", async () => {
    const s = sheet({ rpc: { pickProjectFolder: async () => ({ path: "D:\\work\\garden", hostId: "h" }) } });
    for (const before of ["Make it faster", "https://github.com/octo/cat-shop\nMake it faster"]) {
      s.write(before);
      fireEvent.click(s.button("Choose a folder on your computer"));
      await waitFor(() => expect(s.field().value).toBe("D:\\work\\garden\nMake it faster"));
    }
    expect(s.line()).toContain("Folder: D:\\work\\garden, Name: garden");
    await s.start();
    expect(s.sent).toEqual([{ kind: "new_project", text: "D:\\work\\garden\nMake it faster" }]);
  });

  it("shows where it is saved only behind the other options", () => {
    const s = sheet();
    s.write("A perfume shop");
    expect(s.view.baseElement.textContent).not.toContain("projects");
    fireEvent.click(s.button("More options"));
    expect(s.view.getByRole("textbox", { name: "Folder to save it in" }).getAttribute("placeholder")).toBe("C:\\projects");
  });

  it("knows a place before he has any project", () => {
    const s = sheet({ projects: [], locale: "ar" });
    s.write("متجر عطور");
    expect(s.line()).toBe("الاسم يختاره الفريقخيارات أخرى");
    fireEvent.click(s.button("خيارات أخرى"));
    expect(s.view.getByRole("textbox", { name: "المجلد الذي يُحفظ فيه" }).getAttribute("placeholder")).toBe("Projects");
  });

  it("name and folder go along only when he chose them", async () => {
    const s = sheet({ rpc: { pickProjectFolder: async () => ({ path: "E:\\new", hostId: "h" }) } });
    s.write("A game about bees");
    fireEvent.click(s.button("More options"));
    // The cursor goes on where he wants to change something.
    expect(document.activeElement).toBe(s.view.getByRole("textbox", { name: "Name" }));
    fireEvent.change(s.view.getByRole("textbox", { name: "Name" }), { target: { value: "Bees" } });
    fireEvent.click(s.button("Choose a folder"));
    await waitFor(() => expect((s.view.getByRole("textbox", { name: "Folder to save it in" }) as HTMLInputElement).value).toBe("E:\\new"));
    await s.start();
    expect(s.sent).toEqual([{ kind: "new_project", text: "A game about bees", name: "Bees", parentFolder: "E:\\new" }]);
  });

  it("keeps his words when the window closes, and when the server refuses them", async () => {
    const first = sheet();
    first.write("A game about bees");
    cleanup();
    const refusal = Object.assign(new Error("This folder already belongs to a project."), { code: "handler_error" });
    const s = sheet({ rpc: { holdOwnerAction: async () => Promise.reject(refusal) } });
    expect(s.field().value).toBe("A game about bees");
    // He goes on where he stopped.
    expect(document.activeElement).toBe(s.field());
    expect([s.field().selectionStart, s.field().selectionEnd]).toEqual([17, 17]);
    await s.start();
    expect(s.view.getByRole("alert").textContent).toBe("This folder already belongs to a project.");
    expect(s.onClose).not.toHaveBeenCalled();
    expect(s.field().value).toBe("A game about bees");
    s.write("Another");
    expect(s.view.queryByRole("alert")).toBeNull();
  });

  it.each([
    [
      "the server's own words",
      Object.assign(new Error('This folder already belongs to the project "Atlas".'), { code: "handler_error" }),
      'This folder already belongs to the project "Atlas".',
    ],
    [
      "no technical text for a value that is too long",
      Object.assign(new Error("Invalid input: too_big at path"), { code: "invalid_input" }),
      "These entries were not accepted. Shorten long texts and try again.",
    ],
    ["that no answer arrived", new TypeError("Failed to fetch"), "No answer from Cloudroom. Check the connection and try again."],
  ])("shows %s when a project cannot begin, and stays open", async (_label, failure, text) => {
    const s = sheet({ rpc: { holdOwnerAction: async () => Promise.reject(failure) } });
    s.write("C:/work/nova");
    await s.start();
    expect(s.view.getByRole("alert").textContent).toBe(text);
    expect(s.onClose).not.toHaveBeenCalled();
    expect(s.field().value).toBe("C:/work/nova");
  });

  it("trying again after a lost answer is the same press for the server, and other words are a new one", async () => {
    const presses: string[] = [];
    const lost = { holdOwnerAction: async ({ press }: { press: string }) => (presses.push(press), Promise.reject(new TypeError("Failed to fetch"))) };
    const first = sheet({ rpc: lost });
    first.write("A shop for honey");
    await first.start();
    cleanup();
    // Also after the page was closed: the words are in the window, and so is their press.
    const s = sheet({ rpc: lost });
    await s.start();
    expect(presses[0]).toMatch(/^[a-z0-9]{12,60}$/);
    expect(presses[1]).toBe(presses[0]);
    s.write("A shop for honey and wax");
    await s.start();
    expect(presses[2]).toMatch(/^[a-z0-9]{12,60}$/);
    expect(presses[2]).not.toBe(presses[0]);
  });

  it("the same words are a new press once the first ones have arrived", async () => {
    const s = sheet();
    s.write("A shop for honey");
    await s.start();
    s.draw(true, []);
    s.write("A shop for honey");
    await s.start();
    expect(s.sent).toHaveLength(2);
    expect(s.presses[1]).not.toBe(s.presses[0]);
  });

  it("a refusal that comes after he closed the window is told as well", async () => {
    const said = vi.spyOn(toast, "error").mockReturnValue(1);
    let refuse = (_: Error) => {};
    const s = sheet({ rpc: { holdOwnerAction: () => new Promise((_, reject) => (refuse = reject)) } });
    s.write("D:\\garden");
    fireEvent.click(s.button("Start"));
    s.draw(false);
    refuse(Object.assign(new Error("This folder already belongs to a project."), { code: "handler_error" }));
    await s.settle();
    expect(said.mock.calls).toEqual([["This folder already belongs to a project."]]);
    s.draw(true);
    expect(s.field().value).toBe("D:\\garden");
  });

  it("a double click starts one project", async () => {
    const s = sheet();
    s.write("A game about bees");
    fireEvent.click(s.button("Start"));
    fireEvent.click(s.button("Start"));
    await s.settle();
    expect(s.sent).toHaveLength(1);
  });

  it("the button that starts stands last, also while he changes name and folder, so nothing shows below it on a phone", () => {
    const s = sheet();
    const last = () => s.view.getByRole("dialog").querySelector("form")!.lastElementChild!.textContent;
    expect(last()).toBe("Start");
    s.write("A shop");
    expect(last()).toBe("Start");
    fireEvent.click(s.button("More options"));
    expect(last()).toBe("Start");
  });

  it("leads to the list of his GitHub account", () => {
    const s = sheet();
    fireEvent.click(s.button(/github/i));
    expect(s.onFromAccount).toHaveBeenCalledTimes(1);
  });

  it("a click beside the window closes it, the end of a selection does not", () => {
    const s = sheet();
    s.write("A game about bees");
    const beside = s.view.baseElement.querySelector(".cc-modal-backdrop")!;
    fireEvent.mouseDown(s.field());
    fireEvent.mouseUp(beside);
    fireEvent.click(beside);
    expect(s.onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(beside);
    fireEvent.mouseUp(beside);
    fireEvent.click(beside);
    expect(s.onClose).toHaveBeenCalledTimes(1);
  });

  it("while a folder is chosen on the computer it says where to look, and he can start without it", async () => {
    let pick = (_: { path: string | null; hostId: string }) => {};
    const s = sheet({ rpc: { pickProjectFolder: () => new Promise((resolve) => (pick = resolve)) } });
    s.write("A game about bees");
    fireEvent.click(s.button("More options"));
    fireEvent.click(s.button("Choose a folder"));
    expect(s.view.getByRole("status").textContent).toBe("Choose the folder in the window that opened on your computer.");
    expect(s.button("Choose a folder").disabled).toBe(true);
    s.write("A game about bees and bears");
    await s.start();
    expect(s.sent).toEqual([{ kind: "new_project", text: "A game about bees and bears" }]);
    s.draw(false);
    pick({ path: "E:\\new", hostId: "h" });
    await s.settle();
    s.draw(true);
    s.write("Another");
    expect(s.line()).toContain("The team chooses the name");
  });
});

describe("what he has already", () => {
  const his = [
    makeProject("shop", "متجر العسل", { sourcePath: "C:\\projects\\Honey-Shop", gitRemoteUrl: "https://github.com/Octo/Honey-Shop.git" }),
    makeProject("old", "Garden", { sourcePath: "D:\\old\\garden", hidden: true }),
  ];

  it.each([
    ["its folder", "C:/projects/honey-shop/"],
    ["its link", "https://github.com/octo/honey-shop"],
  ])("knows by %s that it is a project of his, and opens that", async (_, text) => {
    const s = sheet({ projects: his, locale: "ar" });
    s.write(text);
    expect(s.view.getByText(/لديك هذا المشروع من قبل/).textContent).toBe("لديك هذا المشروع من قبل: متجر العسل");
    expect(s.view.queryByRole("button", { name: "ابدأ" })).toBeNull();
    fireEvent.click(s.button("افتح المشروع"));
    await s.settle();
    expect(s.sent).toEqual([]);
    expect(s.onOpenProject.mock.calls).toEqual([[his[0]]]);
    expect(s.field().value).toBe("");
    s.write("متجر آخر");
    expect(s.button("ابدأ").disabled).toBe(false);
  });

  it.each([
    ["its folder", "C:\\projects\\Honey-Shop\nأضف سلة", "ar", "أرسل إلى مديره"],
    ["its link", "github.com/octo/honey-shop.git Add a cart", "en", "Send to its manager"],
    ["the folder of a hidden one", "D:\\old\\garden\nPlant a tree", "en", "Send to its manager"],
  ] as const)("a wish that he wrote with %s goes to its manager, and he can take it back", async (_, text, locale, send) => {
    const s = sheet({ projects: his, locale });
    s.write(text);
    const button = s.button(send);
    // One button: he does not have to find out what opening the project would do with his words.
    expect([...button.parentElement!.querySelectorAll("button")]).toEqual([button]);
    fireEvent.click(button);
    await s.settle();
    expect(s.sent).toEqual([{ kind: "new_project", text }]);
    expect(s.presses[0]).toEqual(expect.any(String));
    expect(s.onOpenProject).not.toHaveBeenCalled();
    expect(s.onClose).toHaveBeenCalledTimes(1);
    expect(s.field().value).toBe("");
    act(() => bringBackNewProject(s.lines()[0]!.key));
    expect(s.field().value).toBe(text);
  });

  it("shows a hidden one again", () => {
    const s = sheet({ projects: his });
    s.write("D:\\old\\garden");
    expect(s.view.getByText(/You already have this project/).textContent).toBe("You already have this project: Garden. It is hidden.");
    fireEvent.click(s.button("Show it again"));
    expect(s.onOpenProject.mock.calls).toEqual([[his[1]]]);
  });

  it.each(["D:\\old\\garden", "https://github.com/octo/garden"])("a project that is gone from Cloudroom does not keep %s to itself", async (text) => {
    const gone = makeProject("old", "Garden", {
      sourcePath: "D:\\old\\garden", gitRemoteUrl: "https://github.com/octo/garden", hidden: true, pausedByOwner: true, pauseReason: "removed",
    });
    const s = sheet({ projects: [gone] });
    s.write(text);
    expect(s.view.queryByText(/You already have/)).toBeNull();
    await s.start();
    expect(s.sent).toEqual([{ kind: "new_project", text }]);
  });

  it("a name that he has already is no obstacle, but he hears of it", async () => {
    const s = sheet({ projects: his });
    s.write("D:\\work\\garden");
    expect(s.view.queryByText(/project with this name/)).toBeNull();
    s.write("A second shop");
    fireEvent.click(s.button("More options"));
    fireEvent.change(s.view.getByRole("textbox", { name: "Name" }), { target: { value: " متجر العسل " } });
    expect(s.view.getByText("You already have a project with this name.")).toBeTruthy();
    await s.start();
    expect(s.sent).toEqual([{ kind: "new_project", text: "A second shop", name: "متجر العسل" }]);
  });
});

describe("after the press", () => {
  /** The window and the line over the bottom of the page, as the board puts them together. */
  function Board(props: Parameters<typeof NewProject>[0]) {
    const [open, setOpen] = useState(true);
    const takenBack = (held: HeldAction) => {
      bringBackNewProject(held);
      setOpen(true);
    };
    return (
      <>
        <NewProject {...props} open={open} onClose={() => setOpen(false)} />
        <HeldStrip acts={props.acts ?? []} boardTime={clock} locale={props.locale} onTakenBack={takenBack} />
      </>
    );
  }

  it.each([
    ["ar", "مشروع جديد: Nova", "يُنشأ الآن: Nova", "تراجع"],
    ["en", "New project: Nova", "Creating: Nova", "Undo"],
  ] as const)("the line over the page says what becomes of it, until the project is there (%s)", async (locale, taken, making, undo) => {
    const s = sheet({ Window: Board, locale });
    const says = () => s.view.getByRole("status").textContent;
    const press = async () => {
      await s.start();
      s.draw(true);
    };
    s.write("Nova");
    await press();
    expect(s.view.queryByRole("dialog")).toBeNull();
    expect(says()).toBe(taken + undo);

    // Within the 8 seconds one press brings the window back as it was.
    fireEvent.click(s.button(undo));
    await s.settle();
    s.draw(true);
    expect(s.undone).toHaveLength(1);
    expect(says()).toBe("");
    expect(s.field().value).toBe("Nova");

    await press();
    s.draw(true, s.lines().map((line) => ({ ...line, state: "running" })));
    expect(says()).toBe(making);
    s.draw(true, []);
    expect(says()).toBe("");
  });
});

describe("nothing that he wrote is lost", () => {
  it("after a press the window is empty, and taking it back brings his words again", async () => {
    const s = sheet();
    s.write("A game about bees");
    await s.start();
    s.draw(false);
    s.draw(true);
    expect(s.field().value).toBe("");
    s.draw(false);
    bringBackNewProject();
    s.draw(true, []);
    expect(s.field().value).toBe("A game about bees");
  });

  it("each of two new projects comes back with its own words, name and folder", async () => {
    const s = sheet();
    s.write("A game about bees");
    fireEvent.click(s.button("More options"));
    fireEvent.change(s.view.getByRole("textbox", { name: "Name" }), { target: { value: "Bees" } });
    await s.start();
    const [bees] = s.lines();
    s.draw(false);
    s.draw(true);
    s.write("A shop for honey");
    await s.start();
    s.draw(false);
    bringBackNewProject(bees!.key);
    s.draw(true, s.lines().slice(1));
    expect(s.field().value).toBe("A game about bees");
    expect((s.view.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Bees");
  });

  it("a project that he started in another window or on his phone comes back with its words, name and folder", () => {
    const [bees, honey] = [
      lineFor({ text: "A game about bees\nwith three levels", name: "Bees", parentFolder: "E:\\games" }),
      lineFor({ text: "A shop for honey" }),
    ];
    const s = sheet({ acts: [bees, honey] });
    const value = (name: string) => (s.view.getByRole("textbox", { name }) as HTMLInputElement).value;
    s.write("A game about bears");
    act(() => bringBackNewProject(bees));
    expect(s.field().value).toBe("A game about bees\nwith three levels");
    expect([value("Name"), value("Folder to save it in")]).toEqual(["Bees", "E:\\games"]);
    // Nothing of the first one is left in the second.
    act(() => bringBackNewProject(honey));
    expect(s.field().value).toBe("A shop for honey");
    expect(s.line()).toBe("The team chooses the nameMore options");
  });

  it("what he sends to a manager comes back, also while a new project of the same name is being made", async () => {
    const running = lineFor({ text: "D:\\work\\garden" }, { state: "running" });
    const label = 'You already have "Garden". Your words go to its manager.';
    const toManager = lineFor({ text: "D:\\old\\garden\nPlant a tree" }, { projectId: "old", label });
    const s = sheet({
      projects: [makeProject("old", "Garden", { sourcePath: "D:\\old\\garden" })],
      rpc: { holdOwnerAction: async () => ({ outcome: "held", snapshot: { ...emptyBoardSnapshot(), heldActions: [running, toManager] } }) },
    });
    s.write(" D:\\old\\garden\nPlant a tree ");
    fireEvent.click(s.button("Send to its manager"));
    await s.settle();
    act(() => bringBackNewProject(toManager.key));
    expect(s.field().value).toBe(" D:\\old\\garden\nPlant a tree ");
  });

  it("the field for the name stays while he empties it", async () => {
    const s = sheet();
    s.write("A game about bees");
    fireEvent.click(s.button("More options"));
    fireEvent.change(s.view.getByRole("textbox", { name: "Name" }), { target: { value: "B" } });
    s.draw(false);
    s.draw(true);
    // The window begins at the first field, not at the name.
    expect(document.activeElement).toBe(s.field());
    fireEvent.change(s.view.getByRole("textbox", { name: "Name" }), { target: { value: "" } });
    fireEvent.change(s.view.getByRole("textbox", { name: "Name" }), { target: { value: "Bees" } });
    await s.start();
    expect(s.sent).toEqual([{ kind: "new_project", text: "A game about bees", name: "Bees" }]);
  });

  it("what he began to write in between waits until the other is sent", async () => {
    const s = sheet();
    s.write("A game about bees");
    await s.start();
    s.draw(false);
    s.draw(true);
    s.write("A shop for honey");
    // Also in a window that is open at that moment.
    act(() => bringBackNewProject(s.lines()[0]!.key));
    expect(s.field().value).toBe("A game about bees");
    s.draw(true, []);
    s.write("A game about bears");
    await s.start();
    s.draw(false);
    s.draw(true);
    expect(s.field().value).toBe("A shop for honey");
  });

  it.each([
    ["ar", "لم يُكتب شيء في هذا المجلد. اختر مجلداً آخر."],
    ["en", "Nothing could be written into this folder. Choose another one."],
  ] as const)("what did not work stands in the window again, with the reason (%s)", async (locale, reason) => {
    const s = sheet({ locale });
    s.write("متجر عسل");
    await s.start();
    s.draw(false);
    const [pressed] = s.lines();
    s.draw(false, [{ ...pressed!, state: "failed", error: reason }]);
    s.draw(true);
    expect(s.field().value).toBe("متجر عسل");
    expect(s.view.getByRole("alert").textContent).toBe(reason);
    s.write("متجر عسل طبيعي");
    expect(s.view.queryByRole("alert")).toBeNull();
  });

  it("while it is tried again the window is empty, and it stays empty when it worked", async () => {
    const s = sheet();
    s.write("A game about bees");
    await s.start();
    const [pressed] = s.lines();
    s.draw(false, [{ ...pressed!, state: "failed", error: "NOT_DONE" }]);
    s.draw(false, [{ ...pressed!, state: "running" }]);
    s.draw(true);
    expect(s.field().value).toBe("");
    s.draw(false, []);
    s.draw(true);
    expect(s.field().value).toBe("");
  });

  it("they wait for him also when he only hid the message", async () => {
    const s = sheet();
    s.write("A game about bees");
    await s.start();
    s.draw(false, [{ ...s.lines()[0]!, state: "failed", error: "NOT_DONE" }]);
    s.draw(false, []);
    s.draw(true);
    expect(s.field().value).toBe("A game about bees");
    expect(s.view.queryByRole("alert")).toBeNull();
    // Until he clears the field himself.
    s.write("");
    s.draw(false);
    s.draw(true);
    expect(s.field().value).toBe("");
  });

  it("they never come into a field that he has open, nor in the place of what he has begun", async () => {
    const s = sheet();
    s.write("A game about bees");
    await s.start();
    s.draw(false);
    s.draw(true);
    s.draw(true, [{ ...s.lines()[0]!, state: "failed", error: "NOT_DONE" }]);
    expect(s.field().value).toBe("");
    s.write("A shop");
    s.draw(false);
    s.draw(true);
    expect(s.field().value).toBe("A shop");
    s.write("");
    expect(s.field().value).toBe("");
    expect(s.view.queryByRole("alert")).toBeNull();
    s.draw(false);
    s.draw(true);
    expect(s.field().value).toBe("A game about bees");
  });

  it("what he writes while the last words are on their way stays", async () => {
    let answer = () => {};
    const s = sheet({ rpc: { holdOwnerAction: () => new Promise((resolve) => (answer = () => resolve({ outcome: "held", snapshot: emptyBoardSnapshot() }))) } });
    s.write("A game about bees");
    fireEvent.click(s.button("Start"));
    s.draw(false);
    s.draw(true);
    s.write("A shop for honey");
    answer();
    await s.settle();
    expect(s.field().value).toBe("A shop for honey");
    expect(s.onClose).not.toHaveBeenCalled();
  });

  it("words that came back come back once, also when he takes another project back in between", async () => {
    const s = sheet();
    s.write("A game about bees");
    await s.start();
    s.draw(false);
    s.draw(true);
    s.write("A shop for honey");
    await s.start();
    const [bees, honey] = s.lines();
    s.draw(false, [{ ...bees!, state: "failed", error: "NOT_DONE" }, honey!]);
    bringBackNewProject(honey!.key);
    s.draw(true, [{ ...bees!, state: "failed", error: "NOT_DONE" }]);
    expect(s.field().value).toBe("A shop for honey");
    await s.start();
    s.draw(false);
    s.draw(true);
    expect(s.field().value).toBe("A game about bees");
    s.write("A game about bears");
    await s.start();
    expect(s.undone).toEqual([bees!.key]);
    s.draw(false);
    s.draw(true);
    expect(s.field().value).toBe("");
  });

  it("words that he has changed since then outlive the second try of the old ones", async () => {
    const s = sheet();
    s.write("A game about bees");
    await s.start();
    const [pressed] = s.lines();
    s.draw(false, [{ ...pressed!, state: "failed", error: "NOT_DONE" }]);
    s.draw(true);
    s.write("A game about bears");
    s.draw(false, [{ ...pressed!, state: "running" }]);
    s.draw(true);
    expect(s.field().value).toBe("A game about bears");
  });

  it("starting the changed words also removes the old message from the strip", async () => {
    const s = sheet();
    s.write("A game about bees");
    await s.start();
    const [pressed] = s.lines();
    const failed: HeldAction = { ...pressed!, state: "failed", error: "NOT_DONE" };
    s.draw(false, [failed]);
    s.draw(true);
    // The same words once more are the same line of the strip.
    await s.start();
    expect(s.undone).toEqual([]);
    s.draw(false, [failed]);
    s.draw(true);
    s.write("A game about bears");
    await s.start();
    expect(s.undone).toEqual([failed.key]);
    expect(s.lines().map((l) => l.label)).toEqual(["Game about bears"]);
    s.draw(false);
    s.draw(true);
    expect(s.field().value).toBe("");
  });

  it("they are still there when the phone has loaded the page again", async () => {
    const first = sheet();
    first.write("A game about bees");
    await first.start();
    const [pressed] = first.lines();
    first.draw(false);
    first.draw(true);
    first.write("A shop for honey");
    cleanup();

    vi.resetModules();
    installTestPluginRuntime();
    const again = await import("../src/app/NewProject");
    const s = sheet({ Window: again.NewProject, acts: [pressed!] });
    expect(s.field().value).toBe("A shop for honey");
    act(() => again.bringBackNewProject(pressed!.key));
    expect(s.field().value).toBe("A game about bees");
  });

  it("what another version of the page left behind does no harm", async () => {
    for (const left of ["", "null", "[1", '{"draft":null}', '{"draft":{"text":"A game"}}']) {
      storage.set("cc_new_project", left);
      vi.resetModules();
      installTestPluginRuntime();
      const { NewProject: Window } = await import("../src/app/NewProject");
      const s = sheet({ Window });
      expect(s.field().value).toBe(left.includes("A game") ? "A game" : "");
      cleanup();
    }
  });
});
