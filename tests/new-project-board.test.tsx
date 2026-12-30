// @vitest-environment jsdom
import { cleanup, configure, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { applySnapshot, resetUiStateForTest } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { emptyBoardSnapshot, type BoardSnapshot } from "../src/shared/ui-model";
import { boardFeed, makeProject } from "./shell-fixture";

// The whole board is loaded and drawn here; a busy computer needs more than the default times.
vi.setConfig({ testTimeout: 90_000 });
configure({ asyncUtilTimeout: 15_000 });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
});

/** `others`: the way to the page of all projects. It is named after what stands there. */
const WORDS = {
  ar: {
    window: "مشروع جديد", field: "ماذا تريد أن يبني فريقك؟", start: "ابدأ", create: "مشروع جديد",
    all: "كل المشاريع", others: /^(كل المشاريع|مشاريع مخفية أو محذوفة)/, fromGithub: "اختر من حسابك في GitHub",
    open: "افتح المشروع", show: "أظهره من جديد",
  },
  en: {
    window: "New project", field: "What should your team build?", start: "Start", create: "New project",
    all: "All projects", others: /^(All projects|Hidden or deleted projects)/, fromGithub: "Choose from your GitHub account",
    open: "Open the project", show: "Show it again",
  },
} as const;
const languages = ["ar", "en"] as const;

/** The whole board on a stand-in of the server. */
async function openBoard(base: Partial<BoardSnapshot>, rpc: Record<string, (input: never) => unknown> = {}) {
  const next = boardFeed(base);
  const app = await loadPluginApp(() => import("../app"));
  applySnapshot(next(), { source: "rpc" });
  const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
    rpc: {
      getBoardSnapshot: () => ({ snapshot: next() }),
      focusGmProject: () => ({ snapshot: next() }),
      getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
      listHiddenCloudroomProjects: () => ({ projects: [] }),
      scanGithubRepos: () => ({ account: { ghInstalled: true, authenticated: false }, repos: [] }),
      holdOwnerAction: () => ({ outcome: "held", snapshot: next() }),
      ...rpc,
    } as never,
  });
  const says = WORDS[base.locale ?? "en"];
  const press = (name: string | RegExp, where: HTMLElement = view.container) => {
    const button = within(where).getByRole("button", { name });
    button.focus();
    fireEvent.click(button);
    return button;
  };
  /** What the search of the board finds first. */
  const find = (words: string) => {
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const search = view.getByRole("combobox");
    fireEvent.change(search, { target: { value: words } });
    return { found: view.getByRole("option", { selected: true }).textContent, use: () => fireEvent.keyDown(search, { key: "Enter" }) };
  };
  const window = () => view.getByRole("dialog", { name: says.window });
  const field = () => within(window()).getByRole("textbox", { name: says.field }) as HTMLTextAreaElement;
  return { view, says, press, find, window, field, held: () => view.inspection.rpcCalls.filter((c) => c.method === "holdOwnerAction").map((c) => c.input) };
}

describe("where he begins a project", () => {
  it.each(languages)("the same one field opens from the first page, the page of all projects and the search (%s)", async (locale) => {
    const { view, says, press, find, window, field } = await openBoard({ locale, projects: [] });
    const looks = async (opener: HTMLElement | null) => {
      // One field, and he can write at once.
      expect(within(window()).getAllByRole("textbox")).toEqual([field()]);
      expect(document.activeElement).toBe(field());
      fireEvent.keyDown(field(), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
      if (opener) expect(document.activeElement).toBe(opener);
    };

    await looks(press(says.create));
    press(says.others);
    await looks(press(says.create, view.getByRole("main", { name: says.all })));

    const { found, use } = find(says.create);
    expect(found).toBe(says.create);
    use();
    await looks(null);
  });

  it.each(languages)("one sentence and two presses, beside the projects he has (%s)", async (locale) => {
    const shop = makeProject("p_shop", "Shop", { ultimateGoal: "Sell shoes", sourcePath: "C:\\projects\\shop" });
    const { view, says, press, window, field, held } = await openBoard({ locale, projects: [shop] });
    const opener = press(says.create);
    fireEvent.change(field(), { target: { value: "متجر عسل بالدفع عند الاستلام" } });
    // Where it is saved is behind the other options.
    expect(window().textContent).not.toContain("C:\\projects");
    press(says.start, window());
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    expect(held()).toMatchObject([{ kind: "new_project", text: "متجر عسل بالدفع عند الاستلام" }]);
    expect(document.activeElement).toBe(opener);
  });

  it.each(languages)("the folder of a project that he has leads to that project, and shows a hidden one again (%s)", async (locale) => {
    const shop = makeProject("p_shop", "Shop", { ultimateGoal: "Sell shoes", sourcePath: "C:\\projects\\shop" });
    const garden = makeProject("p_garden", "Garden", { ultimateGoal: "Grow", sourcePath: "C:\\projects\\garden", hidden: true });
    const { view, says, press, window, field, held } = await openBoard({ locale, projects: [shop, garden] }, {
      manageCloudroomProject: () => ({ ok: true, snapshot: { ...emptyBoardSnapshot(), locale, projects: [shop, { ...garden, hidden: false }] } }),
    });
    const calls = (method: string) => view.inspection.rpcCalls.filter((c) => c.method === method).map((c) => c.input);

    press(says.create);
    fireEvent.change(field(), { target: { value: "C:\\projects\\garden" } });
    press(says.show, window());
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(calls("manageCloudroomProject")).toEqual([{ projectId: "p_garden", hidden: false }]));

    press(says.create);
    fireEvent.change(field(), { target: { value: "c:/projects/shop" } });
    press(says.open, window());
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    expect(calls("focusGmProject")).toEqual([{ projectId: "p_shop" }]);
    expect(view.getByRole("heading", { level: 1, name: "Shop" })).toBeTruthy();
    expect(held()).toEqual([]);
  });

  it("nothing stays open when he has picked what he keeps on GitHub", async () => {
    const nova = { fullName: "me/nova", owner: "me", name: "nova", description: "", cloneUrl: "https://github.com/me/nova.git", archived: false, alreadyImportedProjectId: null };
    const { view, says, press, window, held } = await openBoard({ locale: "en", projects: [] }, {
      scanGithubRepos: () => ({ account: { ghInstalled: true, gitInstalled: true, authenticated: true, login: "me", name: null, error: null }, repos: [nova] }),
    });
    press(says.create);
    press(says.fromGithub, window());
    fireEvent.click(await view.findByRole("checkbox", { name: "nova" }));
    fireEvent.click(view.getByRole("button", { name: "Add 1 project" }));
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    expect(held()).toMatchObject([{ kind: "new_project", text: "https://github.com/me/nova" }]);
  });

  it.each(languages)("leads to what he keeps on GitHub, and his words wait for him (%s)", async (locale) => {
    const { view, says, press, find, window, field } = await openBoard({ locale, projects: [] });
    const opener = press(says.create);
    fireEvent.change(field(), { target: { value: "A shop for honey" } });
    press(says.fromGithub, window());
    const list = view.getByRole("dialog", { name: says.fromGithub });
    expect(list.contains(document.activeElement)).toBe(true);
    // He looked and found nothing: one step back, and he goes on where he was.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(list.isConnected).toBe(false));
    expect(field().value).toBe("A shop for honey");
    expect(document.activeElement).toBe(within(window()).getByRole("button", { name: says.fromGithub }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
    press(says.create);

    // The search calls that list by the name that stands on it.
    fireEvent.keyDown(field(), { key: "Escape" });
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    const { found, use } = find("github");
    expect(found).toBe(says.fromGithub);
    use();
    await waitFor(() => expect(view.getByRole("dialog", { name: says.fromGithub })).toBeTruthy());
  });
});
