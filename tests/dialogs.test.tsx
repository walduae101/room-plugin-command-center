// @vitest-environment jsdom
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as Popover from "@radix-ui/react-popover";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { ApprovalEvidenceView, resetApprovalPackageCache } from "../src/app/ApprovalEvidenceView";
import { CommandPalette } from "../src/app/CommandPalette";
import { tabStops } from "../src/app/focus";
import { InteractiveLinkBoundary } from "../src/app/InteractiveThreadChat";
import { ModalPortal } from "../src/app/ModalPortal";
import { NewProject } from "../src/app/NewProject";
import { NightButton, NightSheet } from "../src/app/NightSheet";
import { ProjectManagerModal } from "../src/app/ProjectManagerModal";
import { ProjectMergeModal } from "../src/app/ProjectMergeModal";
import { ProjectReferencesPanel } from "../src/app/ProjectReferencesPanel";
import { resetUiStateForTest } from "../src/app/store";
import { keptState } from "../src/app/ui";
import {
  emptyBoardSnapshot,
  type BoardSnapshot,
  type DecisionCard,
  type EscalationItem,
  type EvidenceItem,
  type ProjectProfile,
} from "../src/shared/ui-model";

// A busy computer needs more than the default times; a wait still ends as soon as it is over.
vi.setConfig({ testTimeout: 90_000 });
configure({ asyncUtilTimeout: 15_000 });

const NOW = 1_790_000_000_000;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetApprovalPackageCache();
  resetUiStateForTest();
  keptState.clear();
});

const active = () => document.activeElement as HTMLElement;
const button = (name: string | RegExp) => screen.getByRole("button", { name });

/** What the keyboard does: the control has the focus, then Enter clicks it. */
function press(el: HTMLElement) {
  el.focus();
  fireEvent.click(el);
}
const tab = (shiftKey = false) => fireEvent.keyDown(active(), { key: "Tab", shiftKey });
const escape = (from: Element = active()) => fireEvent.keyDown(from, { key: "Escape" });

/** The markup that every real window of the plugin has: one backdrop, one dialog, one heading. */
function Window(props: {
  title: string;
  open: boolean;
  onClose?: () => void;
  closeDisabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <ModalPortal open={props.open} onClose={props.onClose} closeDisabled={props.closeDisabled}>
      <div data-testid={`beside ${props.title}`}>
        <div role="dialog">
          <h2>{props.title}</h2>
          {props.children}
        </div>
      </div>
    </ModalPortal>
  );
}

describe("a window takes the keyboard and gives it back", () => {
  function Page({ children }: { children?: ReactNode }) {
    const [open, setOpen] = useState(false);
    return (
      <div>
        <button type="button">Before</button>
        <button type="button" onClick={() => setOpen(true)}>
          Open notes
        </button>
        <Window title="Notes" open={open} onClose={() => setOpen(false)}>
          {children ?? (
            <>
              <button type="button">First</button>
              <button type="button">Middle</button>
              <button type="button">Last</button>
            </>
          )}
        </Window>
        <button type="button">After</button>
      </div>
    );
  }

  it("starts in the window itself, so that no button is one accidental Enter away", () => {
    render(<Page />);
    press(button("Open notes"));
    expect(active()).toBe(screen.getByRole("dialog"));
  });

  it("starts at the control that the window marks, or at a field that asks for the focus", () => {
    const { unmount } = render(
      <Page>
        <button type="button">Delete</button>
        <button type="button" data-cc-autofocus="">
          Keep
        </button>
      </Page>,
    );
    press(button("Open notes"));
    expect(active()).toBe(button("Keep"));
    unmount();

    render(
      <Page>
        <input aria-label="Title" autoFocus />
      </Page>,
    );
    press(button("Open notes"));
    expect(active()).toBe(screen.getByRole("textbox", { name: "Title" }));
    escape();
    expect(active()).toBe(button("Open notes"));
  });

  it("is named by its heading and announced as a window that covers the page", () => {
    render(<Page />);
    press(button("Open notes"));
    expect(screen.getByRole("dialog", { name: "Notes" }).getAttribute("aria-modal")).toBe("true");
  });

  it("keeps Tab and Shift+Tab inside, from both ends and from the window itself", () => {
    render(<Page />);
    press(button("Open notes"));
    tab();
    expect(active()).toBe(button("First"));
    tab(true);
    expect(active()).toBe(button("Last"));
    tab();
    expect(active()).toBe(button("First"));

    screen.getByRole("dialog").focus();
    tab(true);
    expect(active()).toBe(button("Last"));
  });

  it("does not count controls that cannot be reached: locked, hidden, folded away, not chosen", () => {
    render(
      <Page>
        <button type="button" disabled>
          Locked
        </button>
        <button type="button">First</button>
        <label>
          <input type="radio" name="size" /> Small
        </label>
        <label>
          <input type="radio" name="size" defaultChecked /> Large
        </label>
        <button type="button" hidden>
          Hidden
        </button>
        <button type="button" tabIndex={-1}>
          Not a stop
        </button>
        <details>
          <summary>More</summary>
          <button type="button">Folded away</button>
        </details>
      </Page>,
    );
    press(button("Open notes"));
    tab(true);
    expect(active().textContent).toBe("More");
    tab();
    expect(active()).toBe(button("First"));
  });

  it("a window without any control still holds the focus", () => {
    render(<Page>Nothing to press</Page>);
    press(button("Open notes"));
    tab();
    expect(active()).toBe(screen.getByRole("dialog"));
    tab(true);
    expect(active()).toBe(screen.getByRole("dialog"));
  });

  it("brings the focus back when something behind the window takes it", () => {
    render(<Page />);
    press(button("Open notes"));
    button("Middle").focus();
    button("After").focus();
    expect(active()).toBe(button("Middle"));
  });

  it("leaves the focus with something that lies over the window, such as a message", () => {
    render(<Page />);
    press(button("Open notes"));
    const message = button("After");
    // jsdom has no layout; in the browser this says what the owner sees at that place.
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => message });
    try {
      message.focus();
      expect(active()).toBe(message);
      escape();
      expect(screen.queryByRole("dialog")).toBeTruthy();
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  it("gives way to another focus trap instead of fighting with it for ever", () => {
    render(<Page />);
    press(button("Open notes"));
    const other = button("After");
    const hold = vi.fn((e: FocusEvent) => {
      if (e.target !== other) other.focus();
    });
    document.addEventListener("focusin", hold);
    try {
      other.focus();
      expect(active()).toBe(other);
      expect(hold.mock.calls.length).toBeLessThan(6);
    } finally {
      document.removeEventListener("focusin", hold);
    }
  });
});

describe("Escape closes the window in front, and only that one", () => {
  it("closes also when nothing has the focus", () => {
    const onClose = vi.fn();
    render(
      <Window title="Notes" open onClose={onClose}>
        <input aria-label="Title" />
      </Window>,
    );
    active().blur();
    expect(active()).toBe(document.body);
    escape(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does nothing while an action runs, while a word is being composed, or when it was used already", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Window title="Notes" open closeDisabled onClose={onClose}>
        <input aria-label="Title" onKeyDown={(e) => e.altKey && e.preventDefault()} />
      </Window>,
    );
    const field = screen.getByRole("textbox", { name: "Title" });
    escape(field);
    fireEvent.click(screen.getByTestId("beside Notes"));
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <Window title="Notes" open onClose={onClose}>
        <input aria-label="Title" onKeyDown={(e) => e.altKey && e.preventDefault()} />
      </Window>,
    );
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    fireEvent.keyDown(field, { key: "Escape", altKey: true });
    expect(onClose).not.toHaveBeenCalled();
    escape(field);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a window opened from a window: each Escape goes one step back, with the focus", () => {
    function Page() {
      const [settings, setSettings] = useState(false);
      const [confirm, setConfirm] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setSettings(true)}>
            Settings
          </button>
          <Window title="Night settings" open={settings} onClose={() => setSettings(false)}>
            <button type="button" onClick={() => setConfirm(true)}>
              Start
            </button>
          </Window>
          <Window title="Really start?" open={confirm} onClose={() => setConfirm(false)}>
            <button type="button">Yes</button>
            <button
              type="button"
              onClick={() => {
                setConfirm(false);
                setSettings(false);
              }}
            >
              Yes, and close both
            </button>
          </Window>
        </div>
      );
    }
    render(<Page />);
    press(button("Settings"));
    press(button("Start"));
    const inFront = screen.getByRole("dialog", { name: "Really start?" });
    expect(active()).toBe(inFront);
    // The window that was opened last is drawn last, so it lies on top.
    const below = screen.getByRole("dialog", { name: "Night settings" });
    expect(below.compareDocumentPosition(inFront) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    tab(true);
    expect(active()).toBe(button("Yes, and close both"));

    escape();
    expect(screen.queryByRole("dialog", { name: "Really start?" })).toBeNull();
    expect(active()).toBe(button("Start"));
    escape();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(active()).toBe(button("Settings"));

    press(button("Settings"));
    press(button("Start"));
    press(button("Yes, and close both"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(active()).toBe(button("Settings"));
  });
});

describe("where the focus goes when the control that opened the window is gone", () => {
  function Cards({ names, answer }: { names: string[]; answer: (name: string) => void }) {
    const [open, setOpen] = useState<string | null>(null);
    return (
      <div>
        <button type="button">Header</button>
        <ul>
          {names.map((name) => (
            <li key={name}>
              <button type="button" onClick={() => setOpen(name)}>{`Answer ${name}`}</button>
            </li>
          ))}
        </ul>
        <button type="button">Footer</button>
        <Window title="Question" open={open != null} onClose={() => setOpen(null)}>
          <button
            type="button"
            onClick={() => {
              answer(open!);
              setOpen(null);
            }}
          >
            Send
          </button>
        </Window>
      </div>
    );
  }
  function List({ start }: { start: string[] }) {
    const [names, setNames] = useState(start);
    return <Cards names={names} answer={(name) => setNames((n) => n.filter((x) => x !== name))} />;
  }

  it("goes to the one that took its place, then to the one before, then out of the empty list", () => {
    render(<List start={["A", "B", "C"]} />);
    press(button("Answer B"));
    press(button("Send"));
    expect(active()).toBe(button("Answer C"));
    press(button("Answer C"));
    press(button("Send"));
    expect(active()).toBe(button("Answer A"));
    press(button("Answer A"));
    press(button("Send"));
    expect(active()).toBe(button("Footer"));
  });

  it("goes to the button of the menu when a menu item opened the window", async () => {
    function Page() {
      const [menu, setMenu] = useState(false);
      const [open, setOpen] = useState(false);
      return (
        <div>
          <Popover.Root open={menu} onOpenChange={setMenu}>
            <Popover.Trigger>More</Popover.Trigger>
            <Popover.Portal>
              <Popover.Content>
                <button
                  type="button"
                  onClick={() => {
                    setMenu(false);
                    setOpen(true);
                  }}
                >
                  Rename
                </button>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
          <Window title="New name" open={open} onClose={() => setOpen(false)}>
            <input aria-label="Name" data-cc-autofocus="" />
          </Window>
        </div>
      );
    }
    render(<Page />);
    press(button("More"));
    press(button("Rename"));
    const field = screen.getByRole("textbox", { name: "Name" });
    expect(active()).toBe(field);
    // The menu gives the focus to its own button a moment after it closed.
    await new Promise((r) => setTimeout(r, 30));
    expect(active()).toBe(field);
    escape();
    expect(active()).toBe(button("More"));
  });

  it("does not pull the focus away from a place that took it on purpose", () => {
    function Page() {
      const [open, setOpen] = useState(false);
      const [panel, setPanel] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
          {panel ? <input aria-label="Task" autoFocus /> : null}
          <Window title="Question" open={open} onClose={() => setOpen(false)}>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setPanel(true);
              }}
            >
              Open the task
            </button>
          </Window>
        </div>
      );
    }
    render(<Page />);
    press(button("Open"));
    press(button("Open the task"));
    expect(active()).toBe(screen.getByRole("textbox", { name: "Task" }));
  });
});

describe("the window changes while it is open", () => {
  it("a button that is locked while its action runs gets the focus back when it is free again", async () => {
    const view = (busy: boolean) => (
      <Window title="Start" open onClose={() => undefined} closeDisabled={busy}>
        <button type="button">Back</button>
        <button type="button" disabled={busy}>
          {busy ? "Starting" : "Yes, start"}
        </button>
      </Window>
    );
    const { rerender } = render(view(false));
    button("Yes, start").focus();
    rerender(view(true));
    await waitFor(() => expect(active()).toBe(screen.getByRole("dialog")));
    rerender(view(false));
    await waitFor(() => expect(active()).toBe(button("Yes, start")));
  });

  it("a control that disappears leaves the focus in the window, and Tab goes on from its place", async () => {
    const view = (names: string[]) => (
      <Window title="Files" open onClose={() => undefined}>
        {names.map((name) => (
          <button key={name} type="button">{`Remove ${name}`}</button>
        ))}
      </Window>
    );
    const { rerender } = render(view(["a", "b", "c", "d"]));
    button("Remove b").focus();
    rerender(view(["a", "c", "d"]));
    await waitFor(() => expect(active()).toBe(screen.getByRole("dialog")));
    tab();
    expect(active()).toBe(button("Remove c"));

    button("Remove c").focus();
    rerender(view(["a", "d"]));
    await waitFor(() => expect(active()).toBe(screen.getByRole("dialog")));
    tab(true);
    expect(active()).toBe(button("Remove a"));
  });

  it("content that arrives later is named and focused too", async () => {
    const view = (loaded: boolean) => (
      <ModalPortal open onClose={() => undefined}>
        <div>
          {loaded ? (
            <div role="dialog">
              <h3>report.md</h3>
            </div>
          ) : null}
        </div>
      </ModalPortal>
    );
    const { rerender } = render(view(false));
    rerender(view(true));
    await waitFor(() =>
      expect(active()).toBe(screen.getByRole("dialog", { name: "report.md" })),
    );
  });
});

describe("the page behind a window", () => {
  it("a click beside the window closes it, a text selection that ends there does not", () => {
    const onClose = vi.fn();
    const onCard = vi.fn();
    render(
      <div onClick={onCard}>
        <Window title="Notes" open onClose={onClose}>
          <p>Some text</p>
        </Window>
      </div>,
    );
    const beside = screen.getByTestId("beside Notes");
    const text = screen.getByText("Some text");
    fireEvent.click(text);
    fireEvent.mouseDown(text);
    fireEvent.mouseUp(beside);
    fireEvent.click(beside);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(beside);
    fireEvent.mouseUp(beside);
    fireEvent.click(beside);
    expect(onClose).toHaveBeenCalledTimes(1);
    // The window belongs to a card of the page, but a press in it is not a press on that card.
    expect(onCard).not.toHaveBeenCalled();
  });

  it("does not scroll until the last window is closed", () => {
    document.body.style.overflow = "auto";
    const view = (a: boolean, b: boolean) => (
      <>
        <Window title="A" open={a} />
        <Window title="B" open={b} />
      </>
    );
    const { rerender } = render(view(true, false));
    expect(document.body.style.overflow).toBe("hidden");
    rerender(view(true, true));
    rerender(view(false, true));
    expect(document.body.style.overflow).toBe("hidden");
    rerender(view(false, false));
    expect(document.body.style.overflow).toBe("auto");
    document.body.style.overflow = "";
  });
});

const project = (projectId: string, name: string) =>
  ({
    projectId,
    name,
    ultimateGoal: "",
    autonomyMode: "supervised",
    hidden: false,
    archived: false,
  }) as unknown as ProjectProfile;
const question = (id: string, prompt: string, patch: Partial<DecisionCard> = {}): DecisionCard => ({
  id,
  projectId: "p1",
  taskId: null,
  prompt,
  choices: ["Yes", "No"],
  recommendedChoices: [],
  recommendation: "",
  selectionMode: "single",
  allowManual: true,
  category: "requirements",
  blocking: true,
  designOptions: [],
  appliedChoice: null,
  selectedChoices: [],
  manualAnswer: null,
  status: "open",
  answer: null,
  createdAt: NOW,
  answeredAt: null,
  ...patch,
});
const board = (patch: Partial<BoardSnapshot> = {}): BoardSnapshot => ({
  ...emptyBoardSnapshot(NOW),
  updatedAt: NOW,
  projects: [project("p1", "Meridian")],
  ...patch,
});

const CONTROLS = ["button", "link", "textbox", "searchbox", "combobox", "listbox", "spinbutton", "slider"];
const CHOICES = ["checkbox", "radio", "switch", "option", "tab", "tablist", "tabpanel", "menuitem", "radiogroup"];

/** Controls that a screen reader cannot name, and fields whose only name goes away with the first letter. */
function nameless(root: HTMLElement): string[] {
  const without = [...CONTROLS, ...CHOICES].flatMap((role) =>
    within(root).queryAllByRole(role, { name: "" }),
  );
  const fields = [...root.querySelectorAll<HTMLInputElement>("input,select,textarea")].filter(
    (el) => !el.labels?.length && !el.matches("[aria-label],[aria-labelledby],[title],[hidden],[type=hidden]"),
  );
  return [...new Set<Element>([...without, ...fields])].map((el) => el.outerHTML.slice(0, 140));
}

/** What every window owes the owner, whoever wrote it. Returns with the window open. */
function openWindow(opener: HTMLElement, name: string | RegExp, role = "dialog"): HTMLElement {
  press(opener);
  return inWindow(screen.getByRole(role, { name }));
}

/** The keyboard is in this window, stays in it, and everything in it has a name. */
function inWindow(dialog: HTMLElement): HTMLElement {
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  const title = dialog.querySelector("h1,h2,h3");
  if (!dialog.hasAttribute("aria-label")) {
    expect(dialog.getAttribute("aria-labelledby")).toBe(title!.id);
  }
  expect(dialog.contains(active())).toBe(true);
  expect(nameless(dialog)).toEqual([]);
  const stops = tabStops(dialog);
  stops.at(-1)!.focus();
  tab();
  expect(active()).toBe(stops[0]);
  tab(true);
  expect(active()).toBe(stops.at(-1));
  return dialog;
}

/** Escape closes the window and the owner is back at the control that opened it. */
function closeWindow(dialog: HTMLElement, opener: HTMLElement) {
  escape();
  expect(dialog.isConnected).toBe(false);
  expect(active()).toBe(opener);
}

const show = (component: () => ReactNode, rpc: Record<string, unknown> = {}) =>
  renderSlot({ component }, {}, { pluginId: "executive-center", rpc: rpc as never });

/** Shows a component and returns what changes its props while it is open, as an update of the board does. */
function showLive<P extends object>(component: (props: P) => ReactNode, first: P) {
  let update!: (props: P) => void;
  show(function Live() {
    const [props, setProps] = useState(first);
    update = setProps;
    return component(props);
  });
  return (props: P) => act(() => update(props));
}

const picture = (name: string) => ({
  id: `att_${name}`,
  kind: "image" as const,
  label: `${name}.png`,
  path: `C:\\shots\\${name}.png`,
  url: null,
  mimeType: "image/png",
  sizeBytes: 2048,
  caption: "",
});
const evidenceOf = (...attachments: EvidenceItem["attachments"]): EvidenceItem[] => [
  {
    id: "ev_1",
    taskId: "t1",
    subtaskId: null,
    authorSeatId: null,
    kind: "report",
    summary: "Checked",
    details: "",
    attachments,
    highlights: [],
    caveats: [],
    createdAt: NOW,
  },
];

describe.each(["ar", "en"] as const)("the windows of the plugin (%s)", (locale) => {
  const ar = locale === "ar";

  it("the sheet of the night, its start and the question at its end", async () => {
    let fail!: () => void;
    const start = vi.fn(() => new Promise((_, reject) => (fail = () => reject(new Error("no connection")))));
    function Night({ mission }: { mission: BoardSnapshot["overnightMission"] }) {
      const [open, setOpen] = useState(false);
      return (
        <>
          <NightButton mission={mission} locale={locale} onOpen={() => setOpen(true)} />
          <NightSheet
            open={open}
            onClose={() => setOpen(false)}
            snapshot={board({ projects: [{ ...project("p1", "Meridian"), autonomyMode: "full_autonomous", ultimateGoal: "A room for guests" }], overnightMission: mission })}
            busyProjectIds={new Set(["p1"])}
            locale={locale}
            onOpenTask={() => undefined}
            onOpenModels={() => undefined}
            onOpenReport={() => undefined}
          />
        </>
      );
    }
    let update!: (mission: BoardSnapshot["overnightMission"]) => void;
    show(
      function Live() {
        const [mission, setMission] = useState<BoardSnapshot["overnightMission"]>(null);
        update = setMission;
        return <Night mission={mission} />;
      },
      { startOvernightMission: start, runPreflightCheck: async () => ({ needsOwner: false }) },
    );
    const name = ar ? "الليل" : "Night";
    const opener = button(name);
    closeWindow(openWindow(opener, name), opener);

    const again = openWindow(opener, name);
    fireEvent.click(within(again).getByRole("button", { name: ar ? "المشاريع (1)" : "Projects (1)" }));
    inWindow(again);
    const begin = within(again).getByRole("button", { name: ar ? "ابدأ الليل" : "Start the night" });
    press(begin);
    press(begin);
    expect(start).toHaveBeenCalledTimes(1);
    expect(active()).toBe(begin);
    // Starting failed: the owner is at the same button and can try again.
    await act(async () => fail());
    expect(active()).toBe(begin);
    press(begin);
    expect(start).toHaveBeenCalledTimes(2);
    closeWindow(again, opener);

    act(() =>
      update({
        active: true, startedAt: Date.now(), endedAt: null, wakeUpHour: 7, keepAwakeStatus: "always", autoCompactEnabled: true, quietHoursEnabled: true,
        quietStartHour: 23, quietEndHour: 7, projectIds: ["p1"], checkpoints: [], providerFailovers: 0, autoDecomposedTasks: 0, morningPushSentAt: null,
      }),
    );
    const running = openWindow(opener, name);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5_000 });
    const end = within(running).getByRole("button", { name: ar ? "أنهِ الليل الآن" : "End the night now" });
    press(end);
    const no = within(running).getByRole("button", { name: ar ? "رجوع" : "Back" });
    expect(active()).toBe(no);
    // One step back is the sheet, not the page.
    escape();
    expect(no.isConnected).toBe(false);
    expect(running.isConnected).toBe(true);
    await waitFor(() => expect(running.contains(active())).toBe(true));
    vi.useRealTimers();
    closeWindow(running, opener);
  });

  function Palette(props: { snapshot: BoardSnapshot; onOpenProject?: (id: string) => void; onShowCard?: (key: string) => void }) {
    const [open, setOpen] = useState(false);
    const nothing = () => undefined;
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Search
        </button>
        <CommandPalette
          open={open}
          onClose={() => setOpen(false)}
          snapshot={props.snapshot}
          isAtWork={() => false}
          visibleProjects={props.snapshot.projects}
          locale={locale}
          onShowCard={props.onShowCard ?? nothing}
          onOpenProject={props.onOpenProject ?? nothing}
          onOpenProjectSettings={nothing}
          onDeleteProject={nothing}
          onOpenTask={nothing}
          onOpenAllProjects={nothing}
          onOpenResults={nothing}
          onOpenChat={nothing}
          onOpenSettings={nothing}
          onOpenNight={nothing}
          onStop={nothing}
          onNewProject={nothing}
          onOpenGithubImport={nothing}
          onToggleLocale={nothing}
        />
      </>
    );
  }

  it("the search: typing at once, the arrows choose, Tab does not leave", () => {
    const onOpenProject = vi.fn();
    render(<Palette snapshot={board()} onOpenProject={onOpenProject} />);
    const dialog = openWindow(button("Search"), ar ? "بحث سريع" : "Quick search");
    closeWindow(dialog, button("Search"));

    press(button("Search"));
    const field = screen.getByRole("combobox");
    expect(active()).toBe(field);
    const chosen = () => screen.getByRole("option", { selected: true });
    expect(field.getAttribute("aria-activedescendant")).toBe(chosen().id);
    const first = chosen();
    fireEvent.keyDown(field, { key: "ArrowUp" });
    expect(chosen()).toBe(screen.getAllByRole("option").at(-1));
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(chosen()).toBe(first);

    fireEvent.change(field, { target: { value: "Meridian" } });
    expect(chosen().textContent).toContain("Meridian");
    expect(field.getAttribute("aria-activedescendant")).toBe(chosen().id);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onOpenProject).toHaveBeenCalledWith("p1");
    expect(active()).toBe(button("Search"));

    press(button("Search"));
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "nothing like this" } });
    expect(status.textContent).toBe(ar ? "لا شيء بهذا الاسم. جرّب كلمة أخرى." : "Nothing found. Try another word.");
  });

  it("the search: an obstacle that a question asks him about is found once, as the question", () => {
    const obstacle = (id: string, taskId: string, plainSummary: string) =>
      ({ id, projectId: "p1", taskId, level: "human", plainSummary, obstacleSummary: plainSummary, updatedAt: NOW }) as EscalationItem;
    const decisions = [{ ...question("d1", "May the team pay for the domain?"), taskId: "t1" }];
    const escalations = [obstacle("e1", "t1", "Nobody can pay for the domain"), obstacle("e2", "t2", "Nobody can pay the printer")];
    render(<Palette snapshot={board({ decisions, escalations })} />);
    press(button("Search"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "pay" } });
    // Among the settings is one about paying too.
    const settings = screen.getByRole("group", { name: ar ? "أشياء تفعلها" : "Things you can do" });
    const found = screen.getAllByRole("option").filter((o) => !settings.contains(o)).map((o) => o.textContent);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain("May the team pay for the domain?");
    expect(found[1]).toContain("Nobody can pay the printer");
  });

  it("the search: news on the board does not put another entry under Enter", () => {
    const onShowCard = vi.fn();
    const view = (snapshot: BoardSnapshot) => (
      <Palette snapshot={snapshot} onShowCard={onShowCard} />
    );
    const { rerender } = render(view(board({ decisions: [question("d1", "Which shop?")] })));
    press(button("Search"));
    const field = screen.getByRole("combobox");
    fireEvent.change(field, { target: { value: "shop" } });
    const entry = () => screen.getByRole("option", { selected: true }).textContent;
    expect(entry()).toContain("Which shop?");
    rerender(view(board({ projects: [project("p2", "Shop"), project("p1", "Meridian")] })));
    expect(entry()).toContain("Which shop?");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onShowCard).toHaveBeenCalledWith("decision_d1");

    // The next letter searches the newest board.
    press(button("Search"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "shop" } });
    expect(entry()).toContain("Shop");
  });

  const projectTitles = ar
    ? {
        create: "مشروع جديد",
        import_github: "اختر من حسابك في GitHub",
        edit: "تعديل المشروع",
        delete: "حذف المشروع نهائياً",
        merge: "مع أي مشروع تدمج \u2068Shop\u2069؟",
      }
    : {
        create: "New project",
        import_github: "Choose from your GitHub account",
        edit: "Edit project",
        delete: "Delete project permanently",
        merge: "Which project do you merge \u2068Shop\u2069 with?",
      };
  type ProjectWindow = keyof typeof projectTitles;
  const openProjectWindow = (mode: ProjectWindow) => openWindow(button(mode), projectTitles[mode]);

  /** A page with one button for each project window. */
  function projectWindows(rpc: Record<string, unknown> = {}) {
    const projects = [project("p1", "Meridian"), project("p2", "Shop")];
    show(
      function Page() {
        const [open, setOpen] = useState<ProjectWindow | null>(null);
        const close = () => setOpen(null);
        return (
          <>
            {(Object.keys(projectTitles) as ProjectWindow[]).map((mode) => (
              <button key={mode} type="button" onClick={() => setOpen(mode)}>
                {mode}
              </button>
            ))}
            {open === "create" ? (
              <NewProject open projects={projects} locale={locale} onClose={close} onFromAccount={close} onWhenAsked={close} onOpenProject={close} />
            ) : open === "merge" ? (
              <ProjectMergeModal
                projects={projects}
                initialSourceProjectId="p2"
                locale={locale}
                onClose={close}
                onMerged={close}
              />
            ) : open ? (
              <ProjectManagerModal
                mode={open}
                project={projects[0]!}
                projects={projects}
                locale={locale}
                onClose={close}
                onAdded={close}
                onPasteLink={close}
                onWhenAsked={close}
              />
            ) : null}
          </>
        );
      },
      rpc,
    );
  }

  it("projects: add, import, edit, delete, merge", async () => {
    const repos = ["shop", "garden", "atlas", "notes", "clinic", "game", "site"].map((name) => ({
      fullName: `me/${name}`,
      owner: "me",
      name,
      description: "",
      cloneUrl: "",
      htmlUrl: "",
      private: false,
      archived: name === "game",
      fork: false,
      isOrg: false,
      language: null,
      defaultBranch: "main",
      updatedAt: "",
      alreadyImportedProjectId: null,
    }));
    const account = { ghInstalled: true, gitInstalled: true, authenticated: true, login: "me", name: null, error: null };
    projectWindows({ scanGithubRepos: async () => ({ account, repos }) });
    for (const mode of ["create", "edit", "delete", "merge"] as const) {
      closeWindow(openProjectWindow(mode), button(mode));
    }
    const importing = openProjectWindow("import_github");
    await within(importing).findByRole("searchbox");
    expect(within(importing).getAllByRole("checkbox")).toHaveLength(7);
    press(within(importing).getByRole("button", { name: ar ? "تغيير" : "Change" }));
    expect(nameless(importing)).toEqual([]);
    expect(importing.contains(active())).toBe(true);
    closeWindow(importing, button("import_github"));
  });

  it("projects: a slip does not throw away what was typed, and nothing closes while it saves", async () => {
    let saved = () => undefined as void;
    projectWindows({
      manageCloudroomProject: () =>
        new Promise((done) => {
          saved = () => done({ snapshot: board() });
        }),
      previewMergeProjects: async () => ({
        preview: {
          targetProjectId: "p1",
          fileMode: "subfolder",
          sources: [{ destinationPath: null, activeThreadCount: 0, canBeDeleted: true }],
          warnings: [],
        },
      }),
      mergeCloudroomProjects: () => new Promise(() => undefined),
    });
    const question = () =>
      screen.queryByRole("alertdialog", { name: ar ? "إغلاق دون حفظ؟" : "Close without saving?" });
    const beside = (dialog: HTMLElement) => fireEvent.click(dialog.parentElement!);
    const inside = (dialog: HTMLElement, name: string) => within(dialog).getByRole("button", { name });
    const closeButton = ar ? "إغلاق" : "Close";

    // A new project needs no question: what he wrote is still there when he comes back.
    const idea = (dialog: HTMLElement) => within(dialog).getByRole<HTMLTextAreaElement>("textbox");
    for (const slip of [
      () => escape(),
      (dialog: HTMLElement) => beside(dialog),
      (dialog: HTMLElement) => press(inside(dialog, closeButton)),
    ]) {
      const creating = openProjectWindow("create");
      fireEvent.change(idea(creating), { target: { value: `${idea(creating).value}Atlas ` } });
      slip(creating);
      expect(question()).toBeNull();
      expect(creating.isConnected).toBe(false);
      expect(active()).toBe(button("create"));
    }
    const back = openProjectWindow("create");
    expect(idea(back).value).toBe("Atlas Atlas Atlas ");
    closeWindow(back, button("create"));

    const fill = (dialog: HTMLElement) => {
      const [name, folder] = within(dialog).getAllByRole<HTMLInputElement>("textbox");
      fireEvent.change(name!, { target: { value: "Atlas" } });
      fireEvent.change(folder!, { target: { value: "C:\\atlas" } });
      return name!;
    };
    const editing = openProjectWindow("edit");
    const name = fill(editing);
    for (const slip of [
      () => escape(),
      () => beside(editing),
      () => press(inside(editing, closeButton)),
    ]) {
      name.focus();
      slip();
      expect(active()).toBe(question());
      escape();
      expect(question()).toBeNull();
      expect(name.value).toBe("Atlas");
    }
    escape();
    press(button(ar ? "متابعة التعديل" : "Keep editing"));
    expect(name.value).toBe("Atlas");
    escape();
    press(button(ar ? "إغلاق دون حفظ" : "Close without saving"));
    expect(editing.isConnected).toBe(false);
    expect(active()).toBe(button("edit"));

    // While it saves, only the button closes the window. Its end then leaves the next window alone.
    const again = openProjectWindow("edit");
    fill(again);
    press(inside(again, ar ? "احفظ" : "Save"));
    escape();
    beside(again);
    expect(question()).toBeNull();
    expect(again.isConnected).toBe(true);
    press(inside(again, closeButton));
    expect(again.isConnected).toBe(false);
    const deleting = openProjectWindow("delete");
    await act(async () => saved());
    expect(deleting.isConnected).toBe(true);
    closeWindow(deleting, button("delete"));

    const merging = openProjectWindow("merge");
    fireEvent.click(within(merging).getByRole("button", { name: /Meridian/ }));
    await within(merging).findByText(ar ? /تنتقل محادثات/ : /The chats, the work/);
    fireEvent.click(inside(merging, ar ? "نعم، ادمجه" : "Yes, merge"));
    escape();
    beside(merging);
    expect(question()).toBeNull();
    expect(merging.isConnected).toBe(true);
  });

  const task = { id: "t1", projectId: "p1", criticVerdict: "pass" as const, criticSummary: "OK", targetOutcome: "" };

  it("evidence: the large picture stays while new evidence arrives", async () => {
    const update = showLive(
      ({ names }: { names: string[] }) => (
        <ApprovalEvidenceView
          task={task}
          evidence={evidenceOf(...names.map(picture))}
          mode="drawer"
          locale={locale}
        />
      ),
      { names: ["map before", "map after"] },
    );
    const opener = button(ar ? "تكبير صورة map before.png" : "Open map before.png");
    const dialog = openWindow(opener, "map before.png");
    const thumb = (name: string) => within(dialog).getByRole("button", { name });
    expect(thumb("map before.png").getAttribute("aria-current")).toBe("true");

    dialog.focus();
    fireEvent.keyDown(dialog, { key: ar ? "ArrowLeft" : "ArrowRight" });
    expect(screen.getByRole("dialog", { name: "map after.png" })).toBe(dialog);
    expect(within(dialog).getByText("2/2").closest("[aria-live]")!.textContent).toContain("map after.png");

    update({ names: ["newest", "map before", "map after"] });
    expect(screen.getByRole("dialog", { name: "map after.png" })).toBe(dialog);
    expect(active()).toBe(dialog);

    // In the comparison the arrow keys move its line and not the pictures.
    fireEvent.click(within(dialog).getByRole("button", { name: ar ? "قارن قبل وبعد" : "Compare before and after" }));
    const slider = within(dialog).getByRole("slider") as HTMLInputElement;
    fireEvent.keyDown(slider, { key: ar ? "ArrowLeft" : "ArrowRight" });
    expect(slider.value).toBe("55");
    expect(nameless(dialog)).toEqual([]);
    fireEvent.click(thumb("map before.png"));
    expect(within(dialog).queryByRole("slider")).toBeNull();
    expect(screen.getByRole("dialog", { name: "map before.png" })).toBe(dialog);

    closeWindow(dialog, opener);
    // The whole evidence is asked from the server first; without it the board's own list is shown.
    expect(await screen.findByRole("button", { name: ar ? "تكبير صورة newest.png" : "Open newest.png" })).toBeTruthy();
  });

  it("evidence: a report", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, text: "All good" }) })),
    );
    const report = { ...picture("notes"), kind: "report" as const, label: "notes.md", path: "C:\\notes.md" };
    show(() => (
      <ApprovalEvidenceView task={task} evidence={evidenceOf(report)} mode="drawer" locale={locale} />
    ));
    press(button(ar ? "التفاصيل التقنية" : "Technical details"));
    const opener = button(ar ? "معاينة" : "Preview");
    press(opener);
    const dialog = inWindow(await screen.findByRole("dialog", { name: "notes.md" }));
    await within(dialog).findByText("All good");
    closeWindow(dialog, opener);
  });

  it("references: the picture, and where the owner is after it was removed", async () => {
    const reference = (id: string, label: string) => ({
      id,
      projectId: "p1",
      kind: "image" as const,
      label,
      filePath: `C:\\refs\\${label}.png`,
      mimeType: "image/png",
      createdAt: NOW,
    });
    const all = [reference("r1", "Logo"), reference("r2", "Home")];
    let shown = all;
    let refresh = () => undefined as void;
    const removed: unknown[] = [];
    show(
      function Panel() {
        const [, again] = useState(0);
        refresh = () => again((n) => n + 1);
        return <ProjectReferencesPanel projectId="p1" references={shown} locale={locale} />;
      },
      {
        deleteProjectReferenceImage: async (input: unknown) => {
          removed.push(input);
          return { snapshot: board() };
        },
      },
    );
    const opener = button("Logo");
    closeWindow(openWindow(opener, "Logo"), opener);
    // Removed on another device while he looks at it.
    const dialog = openWindow(opener, "Logo");
    shown = all.slice(1);
    act(refresh);
    expect(dialog.isConnected).toBe(false);
    expect(active()).toBe(button("Home"));

    // A picture is gone for good, so he is asked first, and the way back has the keyboard.
    const words = ar ? { remove: "احذف: Home", yes: "نعم، احذف", back: "رجوع" } : { remove: "Remove: Home", yes: "Yes, remove it", back: "Back" };
    fireEvent.click(button(words.remove));
    expect(removed).toEqual([]);
    expect(active()).toBe(button(words.back));
    fireEvent.click(button(words.back));
    fireEvent.click(button(words.remove));
    fireEvent.click(button(words.yes));
    await waitFor(() => expect(removed).toEqual([expect.objectContaining({ id: "r2" })]));

    for (const add of ar ? ["أضف رابطاً", "اكتب ملاحظة"] : ["Add a link", "Write a note"]) {
      fireEvent.click(button(add));
      expect(nameless(document.body)).toEqual([]);
    }
  });

  it("chat: a file, and the menu of a link", async () => {
    const answer = {
      ok: true,
      kind: "markdown",
      resolvedPath: "/repo/docs/report.md",
      name: "report.md",
      ext: "md",
      line: null,
      text: "All checks passed.",
    };
    let known = () => undefined as void;
    renderSlot(
      { component: InteractiveLinkBoundary },
      {
        projectId: "p1",
        threadId: "thr",
        locale,
        children: (
          <p>
            <a href="docs/report.md">Report</a>
          </p>
        ),
      },
      {
        pluginId: "executive-center",
        openFilePreview: () => false,
        rpc: {
          resolveAndPreviewChatFile: (input: { inspectOnly?: boolean }) =>
            input.inspectOnly ? new Promise((done) => (known = () => done(answer))) : answer,
        } as never,
      },
    );
    const link = screen.getByRole("link", { name: "Report" });
    press(link);
    const file = await screen.findByRole("dialog", { name: ar ? "معاينة report.md" : "Preview report.md" });
    expect(active()).toBe(file);
    expect(nameless(file)).toEqual([]);
    closeWindow(file, link);

    fireEvent.contextMenu(link);
    const menu = screen.getByRole("menu", { name: ar ? "خيارات الرابط" : "Link options" });
    expect(active()).toBe(menu);
    await act(async () => known());
    const entries = within(menu).getAllByRole("menuitem");
    expect(active()).toBe(entries[0]);
    fireEvent.keyDown(active(), { key: "ArrowUp" });
    expect(active()).toBe(entries.at(-1));
    fireEvent.keyDown(active(), { key: "ArrowDown" });
    expect(active()).toBe(entries[0]);
    fireEvent.keyDown(active(), { key: "End" });
    expect(active()).toBe(entries.at(-1));
    // New messages scroll the chat. The menu stays under the finger.
    fireEvent.scroll(document.body);
    expect(menu.isConnected).toBe(true);
    escape();
    expect(menu.isConnected).toBe(false);
    expect(active()).toBe(link);

    fireEvent.contextMenu(link);
    await act(async () => known());
    expect(tab()).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(active()).toBe(link);
  });
});
